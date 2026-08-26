'use strict';
/**
 * Store — চ্যাট, মেসেজ, কন্টাক্টের in-memory স্টোর + ডিস্কে পার্সিস্টেন্স
 */
const fs = require('fs');
const path = require('path');
const { getContentType } = require('@whiskeysockets/baileys');

const MAX_MSGS_PER_CHAT = 400;
const PERSIST_MSGS_PER_CHAT = 120;
const PERSIST_CHATS = 300;

// মেসেজের ভেতরের র‍্যাপার খুলে আসল কনটেন্ট বের করা
function unwrap(content) {
  let depth = 0;
  const wrappers = [
    'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
    'viewOnceMessageV2Extension', 'documentWithCaptionMessage', 'editedMessage'
  ];
  while (content && depth < 5) {
    const t = getContentType(content);
    if (t && wrappers.includes(t) && content[t]) {
      let inner = content[t];
      if (inner && inner.message) inner = inner.message;
      content = inner;
      depth++;
    } else break;
  }
  return content;
}

function extractText(content) {
  if (!content) return { kind: 'unknown', text: '', hasMedia: false };
  const type = getContentType(content);
  if (!type) return { kind: 'unknown', text: '', hasMedia: false };
  const c = content[type] || {};
  switch (type) {
    case 'conversation': return { kind: 'text', text: String(content.conversation || ''), hasMedia: false };
    case 'extendedTextMessage': return { kind: 'text', text: c.text || '', hasMedia: false };
    case 'imageMessage': return { kind: 'image', text: c.caption || '', hasMedia: true };
    case 'videoMessage': return { kind: 'video', text: c.caption || '', hasMedia: true };
    case 'audioMessage': return { kind: c.ptt ? 'voice' : 'audio', text: '', hasMedia: true };
    case 'stickerMessage': return { kind: 'sticker', text: '', hasMedia: true };
    case 'documentMessage': return { kind: 'document', text: c.fileName || 'ডকুমেন্ট', hasMedia: true };
    case 'contactMessage': return { kind: 'contact', text: c.displayName || 'কন্টাক্ট', hasMedia: false };
    case 'locationMessage':
    case 'liveLocationMessage': return { kind: 'location', text: '📍 লোকেশন', hasMedia: false };
    case 'reactionMessage': return { kind: 'reaction', text: c.text || '', hasMedia: false };
    case 'protocolMessage': return { kind: 'protocol', text: '', hasMedia: false };
    default: return { kind: 'unknown', text: '', hasMedia: false };
  }
}

function tsToMs(t) {
  let ts = Number(t) || 0;
  if (ts > 0 && ts < 1e12) ts *= 1000;
  return ts;
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'store.json');
    this.chats = new Map();     // jid -> { id, name, ts, lastText, lastKind, unread }
    this.messages = new Map();  // jid -> Map(msgId -> norm)
    this.raws = new Map();      // jid -> Map(msgId -> raw WAMessage) — মিডিয়া ডাউনলোডের জন্য
    this.contacts = new Map();  // jid -> name
    this.me = null;
    this.dirty = false;
    try { fs.mkdirSync(dataDir, { recursive: true }); this._load(); } catch (e) { console.error('[store] load failed:', e.message); }
    this._timer = setInterval(() => this._save(), 30_000);
    this._timer.unref();
  }

  _load() {
    if (!fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const c of data.chats || []) this.chats.set(c.id, c);
      for (const [jid, msgs] of Object.entries(data.messages || {})) {
        const m = new Map();
        for (const msg of msgs || []) m.set(msg.id, msg);
        this.messages.set(jid, m);
      }
      for (const [jid, name] of Object.entries(data.contacts || {})) this.contacts.set(jid, name);
      this.me = data.me || null;
      console.log(`[store] loaded: ${this.chats.size} chats`);
    } catch (e) { console.error('[store] parse failed:', e.message); }
  }

  _save() {
    if (!this.dirty) return;
    try {
      const chats = [...this.chats.values()]
        .sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, PERSIST_CHATS);
      const messages = {};
      for (const [jid, map] of this.messages) {
        const arr = [...map.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0))
          .slice(-PERSIST_MSGS_PER_CHAT);
        if (arr.length) messages[jid] = arr;
      }
      const contacts = {};
      let n = 0;
      for (const [jid, name] of this.contacts) { if (n++ > 500) break; contacts[jid] = name; }
      fs.writeFileSync(this.file, JSON.stringify({ chats, messages, contacts, me: this.me }));
      this.dirty = false;
    } catch (e) { console.error('[store] save failed:', e.message); }
  }

  setMe(me) { this.me = me; this.dirty = true; }

  nameFor(jid) {
    if (!jid) return '';
    const chat = this.chats.get(jid);
    const contact = this.contacts.get(jid);
    if (jid.endsWith('@g.us')) return (chat && chat.name) || contact || 'গ্রুপ চ্যাট';
    return (chat && chat.name) || contact || '+' + String(jid).split('@')[0];
  }

  isRelevant(jid) {
    if (!jid) return false;
    return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@g.us');
  }

  touchChat(jid, patch = {}) {
    let chat = this.chats.get(jid);
    if (!chat) {
      chat = { id: jid, name: this.nameFor(jid), ts: 0, lastText: '', lastKind: '', unread: 0 };
      this.chats.set(jid, chat);
    }
    Object.assign(chat, patch);
    this.dirty = true;
    return chat;
  }

  onHistory(chats, contacts) {
    for (const c of chats || []) {
      if (!this.isRelevant(c.id)) continue;
      const ts = tsToMs(c.conversationTimestamp || (c.lastMessage && c.lastMessage.messageTimestamp)) || 0;
      const existing = this.chats.get(c.id) || {};
      this.chats.set(c.id, {
        id: c.id,
        name: c.subject || c.name || existing.name || this.nameFor(c.id),
        ts: Math.max(existing.ts || 0, ts),
        lastText: existing.lastText || '',
        lastKind: existing.lastKind || '',
        unread: existing.unread || 0
      });
    }
    for (const ct of contacts || []) {
      if (ct.id && (ct.name || ct.notify || ct.verifiedName)) {
        this.contacts.set(ct.id, ct.name || ct.notify || ct.verifiedName);
      }
    }
    this.dirty = true;
  }

  addMessage(m) {
    if (!m || !m.key || !m.key.remoteJid) return null;
    const jid = m.key.remoteJid;
    if (!this.isRelevant(jid)) return null;
    const content = unwrap(m.message);
    const info = extractText(content);
    if (info.kind === 'protocol') return null;
    let ts = tsToMs(m.messageTimestamp);
    const sender = m.key.participant || (m.key.fromMe ? (this.me && this.me.id) : jid);
    const norm = {
      id: m.key.id,
      jid,
      fromMe: !!m.key.fromMe,
      sender,
      senderName: m.pushName || '',
      kind: info.kind,
      text: info.text,
      hasMedia: info.hasMedia,
      ts: ts || Date.now(),
      status: Number(m.status) || 0
    };
    let map = this.messages.get(jid);
    if (!map) { map = new Map(); this.messages.set(jid, map); }
    const existing = map.get(norm.id);
    if (existing) {
      // একই মেসেজ আবার এলে শুধু স্ট্যাটাস আপডেট
      existing.status = Math.max(existing.status, norm.status);
      if (!existing.text && norm.text) existing.text = norm.text;
    } else {
      map.set(norm.id, norm);
      if (map.size > MAX_MSGS_PER_CHAT) {
        const sorted = [...map.values()].sort((a, b) => a.ts - b.ts);
        for (let i = 0; i < sorted.length - MAX_MSGS_PER_CHAT; i++) map.delete(sorted[i].id);
      }
    }
    // raw রাখা (মিডিয়ার জন্য)
    if (m.message) {
      let rawMap = this.raws.get(jid);
      if (!rawMap) { rawMap = new Map(); this.raws.set(jid, rawMap); }
      rawMap.set(m.key.id, m);
      if (rawMap.size > 150) {
        const firstKey = rawMap.keys().next().value;
        rawMap.delete(firstKey);
      }
    }
    this.touchChat(jid, {
      ts: Math.max(this.chats.get(jid).ts || 0, norm.ts),
      lastText: info.kind === 'text' ? info.text : null,
      lastKind: info.kind,
      ...(existing ? {} : {})
    });
    if (info.kind !== 'text') this.touchChat(jid, { lastText: '' });
    return existing ? existing : norm;
  }

  setUnread(jid, count) {
    const chat = this.chats.get(jid);
    if (chat) { chat.unread = count; this.dirty = true; return chat; }
    return null;
  }

  getRaw(jid, id) {
    const rawMap = this.raws.get(jid);
    return rawMap ? rawMap.get(id) : null;
  }

  updateStatus(jid, id, status) {
    const map = this.messages.get(jid);
    if (!map) return null;
    const msg = map.get(id);
    if (!msg) return null;
    msg.status = Math.max(msg.status, Number(status) || 0);
    this.dirty = true;
    return msg;
  }

  markDeleted(jid, id) {
    const map = this.messages.get(jid);
    if (!map) return null;
    const msg = map.get(id);
    if (!msg) return null;
    msg.kind = 'deleted';
    msg.text = '';
    msg.hasMedia = false;
    this.dirty = true;
    return msg;
  }

  messagesFor(jid, limit = 200) {
    const map = this.messages.get(jid);
    if (!map) return [];
    return [...map.values()].sort((a, b) => a.ts - b.ts).slice(-limit);
  }

  serializeChats(limit = 200) {
    return [...this.chats.values()]
      .filter(c => this.isRelevant(c.id))
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, limit)
      .map(c => ({ id: c.id, name: this.nameFor(c.id), ts: c.ts, lastText: c.lastText || '', lastKind: c.lastKind || '', unread: c.unread || 0 }));
  }
}

module.exports = Store;
module.exports.unwrap = unwrap;
module.exports.extractText = extractText;
