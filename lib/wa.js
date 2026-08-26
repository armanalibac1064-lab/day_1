'use strict';
/**
 * WAManager — Baileys দিয়ে WhatsApp Web কানেকশন
 * QR স্ক্যান বা ৮-ডিজিট পেয়ারিং কোড দিয়ে "লিংক ডিভাইস" করা যায়।
 * সব ইভেন্ট socket.io দিয়ে ফ্রন্টএন্ডে পাঠানো হয়।
 */
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');
const Store = require('./store');

const AUTH_DIR = path.join(__dirname, '..', 'auth_info');
const DATA_DIR = path.join(__dirname, '..', 'data');

const silentLogger = {
  level: 'silent',
  child() { return silentLogger; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}
};

function rmAuthDir() {
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (_) {}
}

class WAManager {
  constructor(io) {
    this.io = io;
    this.store = new Store(DATA_DIR);
    this.sock = null;
    this.state = null;
    this.phase = 'connecting'; // connecting | waiting_qr | connected | reconnecting | logged_out
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.pairingPhone = null;
    this.activeChat = null;
    this.reconnectDelay = 3;
    this.failStreak = 0;       // পরপর কতবার কানেকশন ফেল করেছে
    this.everGotQr = false;    // একবারও QR পেয়েছি কি?
    this.networkBlocked = false; // WhatsApp সার্ভারে পৌঁছানো যাচ্ছে না
    this.mediaCache = new Map(); // msgId -> {mime, b64}
    this._stopping = false;
    this._connect();
  }

  emit(evt, payload) { try { this.io.emit(evt, payload); } catch (_) {} }

  statusPayload() {
    const me = this.store.me || (this.state && this.state.creds && this.state.creds.me);
    return {
      phase: this.phase,
      qr: this.qrDataUrl,
      pairingCode: this.pairingCode,
      pairingPhone: this.pairingPhone,
      me: me ? {
        id: me.id,
        name: me.name || me.verifiedName || '',
        number: String(me.id).split('@')[0].split(':')[0]
      } : null,
      networkBlocked: this.networkBlocked,
      chats: this.store.chats.size,
      messages: [...this.store.messages.values()].reduce((a, m) => a + m.size, 0)
    };
  }

  setPhase(p) {
    if (this.phase === p) { this.emit('status', this.statusPayload()); return; }
    this.phase = p;
    console.log(`[wa] phase -> ${p}`);
    this.emit('status', this.statusPayload());
  }

  async _connect() {
    this._stopping = false;
    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      this.state = state;
      this.saveCreds = saveCreds;
      const registered = !!(state.creds && state.creds.registered);
      this.setPhase(registered ? 'connecting' : 'waiting_qr');

      let version;
      try {
        const v = await fetchLatestBaileysVersion();
        if (v && v.version) version = v.version;
      } catch (_) { /* অফলাইন হলে বিল্ট-ইন ভার্সন ব্যবহার হবে */ }

      const sock = makeWASocket({
        version,
        logger: silentLogger,
        auth: { creds: this.state.creds, keys: this.state.keys },
        browser: ['BLACK PAPA Web', 'Chrome', '1.0.0'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        getMessage: async (key) => this.store.getRaw(key.remoteJid, key.id)
      });
      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', (u) => this._onConnUpdate(u).catch(e => console.error('[wa] conn update error:', e.message)));
      sock.ev.on('messaging-history.set', (h) => {
        this.store.onHistory(h.chats, h.contacts);
        this.emit('chats', this.store.serializeChats());
      });
      sock.ev.on('messages.upsert', (u) => this._onMessages(u));
      sock.ev.on('messages.update', (updates) => this._onMsgUpdates(updates));
      sock.ev.on('message-status-update', ({ key, status }) => {
        const msg = this.store.updateStatus(key.remoteJid, key.id, status);
        if (msg) this.emit('message-update', { jid: msg.jid, id: msg.id, status: msg.status });
      });
      sock.ev.on('chats.update', (chats) => {
        for (const c of chats || []) {
          if (c.id && c.unreadCount !== undefined) this.store.setUnread(c.id, c.unreadCount || 0);
          if (c.id && (c.name || c.subject)) this.store.touchChat(c.id, { name: c.subject || c.name });
        }
        this.emit('chats', this.store.serializeChats());
      });
      sock.ev.on('chats.delete', (ids) => {
        for (const id of ids || []) { this.store.chats.delete(id); }
        this.emit('chats', this.store.serializeChats());
      });
      sock.ev.on('contacts.upsert', (cts) => {
        for (const ct of cts || []) {
          if (ct.id && (ct.name || ct.notify)) this.store.contacts.set(ct.id, ct.name || ct.notify);
        }
        this.emit('chats', this.store.serializeChats());
      });
      sock.ev.on('presence.update', ({ id, presences }) => {
        if (!id || !presences) return;
        const p = Object.values(presences)[0] || {};
        this.emit('presence', { jid: id, lastKnownPresence: p.lastKnownPresence || null, lastSeen: p.lastSeen || null });
      });
    } catch (err) {
      console.error('[wa] connect failed:', err.message);
      this.failStreak++;
      if (this.failStreak >= 3) this.networkBlocked = !this.everGotQr;
      this.setPhase('reconnecting');
      this._scheduleReconnect();
    }
  }

  async _onConnUpdate(u) {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      this.everGotQr = true;
      this.failStreak = 0;
      this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 480 });
      if (this.phase !== 'connected') this.setPhase('waiting_qr');
      else this.emit('status', this.statusPayload());
    }
    if (connection === 'open') {
      this.qrDataUrl = null;
      this.pairingCode = null;
      this.pairingPhone = null;
      this.reconnectDelay = 3;
      this.failStreak = 0;
      this.networkBlocked = false;
      const me = this.sock.authState && this.sock.authState.creds ? this.sock.authState.creds.me : null;
      if (me) this.store.setMe(me);
      this.setPhase('connected');
      this.emit('chats', this.store.serializeChats());
      console.log('[wa] ✅ connected as', me && me.id);
    }
    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error ? lastDisconnect.error.output && lastDisconnect.error.output.statusCode : undefined;
      console.log('[wa] closed, code =', code, '| phase =', this.phase);
      this.sock = null;
      // QR না পেয়ে বারবার ফেল করলে = নেটওয়ার্ক ব্লক
      this.failStreak++;
      if (!this.everGotQr && this.failStreak >= 3 && (code === 408 || code === 400 || code === undefined)) {
        if (!this.networkBlocked) console.warn('[wa] ⚠️ WhatsApp সার্ভারে পৌঁছানো যাচ্ছে না — নেটওয়ার্ক ব্লক মনে হচ্ছে');
        this.networkBlocked = true;
      }
      if (code === DisconnectReason.loggedOut) {
        // WhatsApp থেকে লগআউট করা হয়েছে — সেশন মুছে নতুন করে শুরু
        rmAuthDir();
        this.store.me = null;
        this.qrDataUrl = null;
        this.pairingCode = null;
        this.setPhase('logged_out');
        setTimeout(() => this._connect(), 2000);
      } else if (code === DisconnectReason.restartRequired) {
        this._connect();
      } else {
        this.setPhase('reconnecting');
        this._scheduleReconnect();
      }
    }
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, this.reconnectDelay * 1000);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60);
  }

  _onMessages({ messages, type }) {
    for (const m of messages || []) {
      if (!m.key || !m.key.remoteJid) continue;
      const norm = this.store.addMessage(m);
      if (!norm) continue;
      const isNew = type === 'notify';
      const chat = this.store.chats.get(norm.jid);
      if (chat) {
        chat.ts = Math.max(chat.ts || 0, norm.ts);
        if (norm.kind === 'text') chat.lastText = norm.text;
        else { chat.lastText = ''; chat.lastKind = norm.kind; }
        if (isNew && !norm.fromMe && norm.jid !== this.activeChat) {
          chat.unread = (chat.unread || 0) + 1;
        }
      }
      if (isNew || !norm.fromMe) this.emit('message', norm);
      else this.emit('message', norm); // নিজের পাঠানো মেসেজও UI-তে দেখাও
      this.emit('chat-patch', { id: norm.jid, name: this.store.nameFor(norm.jid), ts: norm.ts, lastText: chat ? chat.lastText : '', lastKind: chat ? chat.lastKind : '', unread: chat ? chat.unread : 0 });
    }
  }

  _onMsgUpdates(updates) {
    for (const u of updates || []) {
      if (!u.key || !u.key.id) continue;
      const { remoteJid, id } = u.key;
      if (u.update && u.update.status !== undefined) {
        const msg = this.store.updateStatus(remoteJid, id, u.update.status);
        if (msg) this.emit('message-update', { jid: remoteJid, id, status: msg.status });
      }
      if (u.update && u.update.message === null) {
        const msg = this.store.markDeleted(remoteJid, id);
        if (msg) this.emit('message-update', { jid: remoteJid, id, deleted: true });
      }
    }
  }

  /* ---------------- অ্যাকশন ---------------- */

  async requestPairingCode(phone) {
    if (!this.sock) throw new Error('সংযোগ তৈরি হচ্ছে, একটু পরে চেষ্টা করুন');
    if (this.state && this.state.creds && this.state.creds.registered) throw new Error('ইতোমধ্যে একটি অ্যাকাউন্ট লিংক করা আছে');
    const clean = String(phone).replace(/[^0-9]/g, '');
    if (clean.length < 8) throw new Error('সঠিক ফোন নম্বর দিন (যেমন: 8801XXXXXXXXX)');
    try {
      const code = await this.sock.requestPairingCode(clean);
      this.pairingCode = code;
      this.pairingPhone = clean;
      console.log('[wa] pairing code generated');
      this.emit('status', this.statusPayload());
      return code;
    } catch (e) {
      console.error('[wa] pairing code failed:', e.message);
      throw new Error('পেয়ারিং কোড আনা যায়নি — QR স্ক্যান করে চেষ্টা করুন');
    }
  }

  async sendText(jid, text) {
    this._assertConnected();
    const res = await this.sock.sendMessage(jidNormalizedUser(jid), { text: String(text) });
    const norm = this.store.addMessage(res);
    if (norm) this.emit('message', norm);
    return norm;
  }

  async sendImage(jid, b64DataUrl, caption) {
    this._assertConnected();
    const m = String(b64DataUrl).match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw new Error('ভুল ইমেজ ফরম্যাট');
    const buffer = Buffer.from(m[2], 'base64');
    if (buffer.length > 8 * 1024 * 1024) throw new Error('ছবি ৮MB এর কম হতে হবে');
    const res = await this.sock.sendMessage(jidNormalizedUser(jid), {
      image: buffer,
      caption: caption || undefined,
      mimetype: m[1]
    });
    const norm = this.store.addMessage(res);
    if (norm) this.emit('message', norm);
    return norm;
  }

  _assertConnected() {
    if (!this.sock || this.phase !== 'connected') {
      const err = new Error('WhatsApp কানেক্টেড নেই — আগে ডিভাইস লিংক করুন');
      err.code = 'NOT_CONNECTED';
      throw err;
    }
  }

  setActiveChat(jid) {
    this.activeChat = jid ? jidNormalizedUser(jid) : null;
    if (this.activeChat) {
      const chat = this.store.chats.get(this.activeChat);
      if (chat && chat.unread) {
        chat.unread = 0;
        this.emit('chat-patch', { id: chat.id, unread: 0 });
      }
      // রিড রিসিট
      try {
        const msgs = this.store.messagesFor(this.activeChat, 25)
          .filter(m => !m.fromMe && m.status < 4 && m.status > 0);
        if (msgs.length && this.sock && this.sock.readMessages) {
          this.sock.readMessages(msgs.map(m => ({ id: m.id, remoteJid: m.jid })));
        }
        if (this.sock && this.sock.presenceSubscribe) {
          this.sock.presenceSubscribe(this.activeChat).catch(() => {});
        }
      } catch (_) {}
    }
  }

  async getMedia(jid, id) {
    const cached = this.mediaCache.get(id);
    if (cached) return cached;
    const raw = this.store.getRaw(jidNormalizedUser(jid), id);
    if (!raw) return null;
    const buffer = await downloadMediaMessage(raw, 'buffer', {}, silentLogger);
    const content = require('./store').unwrap(raw.message);
    const { getContentType } = require('@whiskeysockets/baileys');
    const type = content ? getContentType(content) : null;
    const mime = (type && content[type] && content[type].mimetype) || 'application/octet-stream';
    const out = { mime, b64: buffer.toString('base64') };
    if (this.mediaCache.size > 25) {
      const first = this.mediaCache.keys().next().value;
      this.mediaCache.delete(first);
    }
    this.mediaCache.set(id, out);
    return out;
  }

  async waLogout() {
    try { if (this.sock) await this.sock.logout(); } catch (_) {}
    try { if (this.sock) this.sock.end(undefined); } catch (_) {}
    this.sock = null;
    rmAuthDir();
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.store.me = null;
    this.setPhase('logged_out');
    setTimeout(() => this._connect(), 1500);
  }

  async restart() {
    try { if (this.sock) this.sock.end(undefined); } catch (_) {}
    this.sock = null;
    this.qrDataUrl = null;
    this.setPhase('connecting');
    setTimeout(() => this._connect(), 500);
  }
}

module.exports = WAManager;
