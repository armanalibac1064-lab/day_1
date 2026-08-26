'use strict';
/**
 * BLACK PAPA WhatsApp Web — সার্ভার
 * অ্যাডমিন: BLACK PAPA (শুধু অ্যাডমিন লগইন করে WhatsApp লিংক/ব্যবহার করতে পারবে)
 */
require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const WAManager = require('./lib/wa');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'BLACK PAPA';
const ADMIN_PASS = process.env.ADMIN_PASS || 'BlackPapa@2026';
const COOKIE = 'bp_token';

/* ---------- হেল্পার ---------- */
function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) {
      try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (_) {}
    }
  });
  return out;
}

/* ---------- অ্যাপ ---------- */
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 12e6, cors: { origin: true, credentials: true } });

const manager = new WAManager(io);

/* ---------- অ্যাডমিন সেশন ---------- */
const sessions = new Map(); // token -> { user, at }
const attempts = new Map(); // ip -> { n, resetAt }

function tokenFromReq(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE] && sessions.has(cookies[COOKIE])) return cookies[COOKIE];
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && sessions.has(auth.slice(7))) return auth.slice(7);
  return null;
}

function requireAuth(req, res, next) {
  const token = tokenFromReq(req);
  if (!token) return res.status(401).json({ error: 'লগইন প্রয়োজন' });
  req.user = sessions.get(token).user;
  next();
}

app.post('/api/login', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  let a = attempts.get(ip);
  if (!a || now > a.resetAt) { a = { n: 0, resetAt: now + 60_000 }; attempts.set(ip, a); }
  if (a.n >= 8) return res.status(429).json({ error: 'অনেকবার চেষ্টা হয়েছে, ১ মিনিট পরে আবার করুন' });
  a.n++;

  const { username, password } = req.body || {};
  const userOk = String(username || '').trim().toLowerCase() === ADMIN_USER.trim().toLowerCase();
  const pwGiven = Buffer.from(String(password ?? ''), 'utf8');
  const pwReal = Buffer.from(String(ADMIN_PASS), 'utf8');
  const passOk = pwGiven.length === pwReal.length && crypto.timingSafeEqual(pwGiven, pwReal);
  if (!userOk || !passOk) {
    return res.status(401).json({ error: 'ভুল ইউজারনেম বা পাসওয়ার্ড!' });
  }
  a.n = 0;
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { user: ADMIN_USER, at: now });
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
  res.json({ ok: true, user: ADMIN_USER });
});

app.post('/api/logout', (req, res) => {
  const token = tokenFromReq(req);
  if (token) sessions.delete(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const token = tokenFromReq(req);
  if (!token) return res.status(401).json({ error: 'লগইন প্রয়োজন' });
  res.json({ user: sessions.get(token).user, admin: 'BLACK PAPA' });
});

/* ---------- WhatsApp API (অ্যাডমিন-অনলি) ---------- */
app.get('/api/status', requireAuth, (req, res) => res.json(manager.statusPayload()));
app.get('/api/chats', requireAuth, (req, res) => res.json(manager.store.serializeChats()));

app.get('/api/messages/:jid', requireAuth, (req, res) => {
  const jid = decodeURIComponent(req.params.jid);
  res.json(manager.store.messagesFor(jid));
});

app.post('/api/send', requireAuth, async (req, res) => {
  try {
    const { jid, text } = req.body || {};
    if (!jid || !text || !String(text).trim()) return res.status(400).json({ error: 'বার্তা খালি' });
    const norm = await manager.sendText(jid, String(text).trim());
    res.json({ ok: true, message: norm });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/send-image', requireAuth, async (req, res) => {
  try {
    const { jid, image, caption } = req.body || {};
    if (!jid || !image) return res.status(400).json({ error: 'ছবি নেই' });
    const norm = await manager.sendImage(jid, image, caption);
    res.json({ ok: true, message: norm });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/pair-code', requireAuth, async (req, res) => {
  try {
    const { phone } = req.body || {};
    const code = await manager.requestPairingCode(phone);
    res.json({ ok: true, code });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/wa-restart', requireAuth, async (req, res) => {
  await manager.restart();
  res.json({ ok: true });
});

app.post('/api/wa-logout', requireAuth, async (req, res) => {
  await manager.waLogout();
  res.json({ ok: true });
});

app.get('/api/media/:jid/:id', requireAuth, async (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    const media = await manager.getMedia(jid, req.params.id);
    if (!media) return res.status(404).json({ error: 'মিডিয়া পাওয়া যায়নি' });
    const buf = Buffer.from(media.b64, 'base64');
    res.setHeader('Content-Type', media.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ---------- Socket.io (অ্যাডমিন-অনলি) ---------- */
io.use((socket, next) => {
  const cookies = parseCookies(socket.handshake.headers && socket.handshake.headers.cookie);
  if (cookies[COOKIE] && sessions.has(cookies[COOKIE])) return next();
  next(new Error('unauthorized'));
});

io.on('connection', (socket) => {
  socket.emit('status', manager.statusPayload());
  socket.emit('chats', manager.store.serializeChats());

  socket.on('chat-open', ({ jid } = {}) => {
    if (!jid) return;
    manager.setActiveChat(jid);
  });
  socket.on('chat-closed', () => manager.setActiveChat(null));

  socket.on('typing', ({ jid, on } = {}) => {
    if (!jid || !manager.sock || !manager.sock.sendPresenceUpdate) return;
    manager.sock.sendPresenceUpdate(on ? 'composing' : 'paused', jid).catch(() => {});
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('════════════════════════════════════════════');
  console.log('  👑 BLACK PAPA WhatsApp Web চালু হয়েছে');
  console.log(`  → http://localhost:${PORT}`);
  console.log(`  → অ্যাডমিন ইউজার: ${ADMIN_USER}`);
  console.log('════════════════════════════════════════════');
});

process.on('SIGINT', () => { manager.store._save(); process.exit(0); });
process.on('SIGTERM', () => { manager.store._save(); process.exit(0); });
