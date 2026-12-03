/* ============================================================
   DILO v3 — private chat + real WhatsApp bridge
   Express + Socket.io + JSON file storage (no native deps) + Baileys
   Features: text, images, voice notes, reply, reactions,
   delete-for-everyone, profiles/avatars, read receipts, typing,
   online/last-seen, voice & video calls, real WhatsApp pairing.
   Run: npm start   (Railway sets PORT automatically)
   ============================================================ */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const wa = require('./wa');
const persistDb = require('./persist');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e7 });

/* ---------- storage (pure JSON file, no native build) ---------- */
const DATA_DIR = process.env.DATA_DIR || (process.env.DB_PATH ? path.dirname(process.env.DB_PATH) : path.join(__dirname, 'data'));
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// store is loaded in boot() below (after optional DB restore)
let store = { nextId: 1, rooms: {}, messages: {}, reactions: {}, profiles: {}, pins: {} };

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STORE_PATH, JSON.stringify(store)); } catch (e) {}
    persistDb.scheduleBackup();
  }, 600);
}
const rMsgs = c => (store.messages[c] = store.messages[c] || []);
const rRx = c => (store.reactions[c] = store.reactions[c] || {});
const rProf = c => (store.profiles[c] = store.profiles[c] || {});

wa.init(io, DATA_DIR);

/* ---------- presence (in-memory) ---------- */
const presence = {}; // presence[code] = Map(userId -> { name, count })
function addPresence(code, userId, name) {
  presence[code] = presence[code] || new Map();
  const cur = presence[code].get(userId) || { name, count: 0 };
  cur.name = name; cur.count++;
  presence[code].set(userId, cur);
}
function removePresence(code, userId) {
  const m = presence[code]; if (!m) return;
  const cur = m.get(userId); if (!cur) return;
  cur.count = Math.max(0, cur.count - 1);
  m.set(userId, cur);
}
function roster(code) {
  const map = new Map();
  const profs = rProf(code);
  Object.keys(profs).forEach(uid =>
    map.set(uid, { userId: uid, name: profs[uid].name, avatar: profs[uid].avatar, lastSeen: profs[uid].lastSeen, online: false }));
  const online = presence[code] || new Map();
  for (const [uid, v] of online) {
    const e = map.get(uid) || { userId: uid, name: v.name, avatar: null, lastSeen: null, online: false };
    e.online = v.count > 0;
    if (!e.name) e.name = v.name;
    map.set(uid, e);
  }
  return [...map.values()];
}
function reactionList(code) {
  const out = [];
  const rx = rRx(code);
  for (const msgId in rx) for (const userId in rx[msgId]) out.push({ msgId: Number(msgId), userId, emoji: rx[msgId][userId] });
  return out;
}
function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = ''; for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)]; }
  while (store.rooms[code]);
  return code;
}

/* ---------- http: uploads + static ---------- */
app.use(express.json({ limit: '25mb' }));
app.post('/upload', (req, res) => {
  try {
    const { data } = req.body || {};
    if (!data || typeof data !== 'string') return res.status(400).json({ error: 'no data' });
    const m = data.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'bad format' });
    const mime = m[1];
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: 'too large' });
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif'
      : mime.includes('jpeg') ? 'jpg' : mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'mp4'
      : mime.includes('ogg') ? 'ogg' : mime.includes('mpeg') ? 'mp3' : 'bin';
    const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    res.json({ url: '/uploads/' + name });
  } catch (e) { res.status(500).json({ error: 'upload failed' }); }
});
app.get('/health', (_req, res) => res.send('ok'));
app.use('/uploads', express.static(UPLOAD_DIR));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- socket ---------- */
io.on('connection', (socket) => {

  socket.on('identify', ({ userId }) => { socket.data = socket.data || {}; socket.data.userId = userId; });

  /* ---------- WhatsApp bridge ---------- */
  socket.on('wa-start', async ({ userId, method, phone }) => {
    const uid = userId || (socket.data && socket.data.userId);
    if (!uid) return;
    socket.data = socket.data || {}; socket.data.userId = uid;
    try { await wa.startSession(uid, socket.id, { method: method || 'qr', phone }); }
    catch (e) { socket.emit('wa-error', { msg: 'WhatsApp connect failed' }); }
  });
  socket.on('wa-getchats', ({ userId }) => {
    const uid = userId || (socket.data && socket.data.userId); if (!uid) return;
    wa.setTarget(uid, socket.id);
    socket.emit('wa-chats', { chats: wa.listChats(uid) });
  });
  socket.on('wa-open', ({ userId, jid }) => {
    const uid = userId || (socket.data && socket.data.userId); if (!uid) return;
    socket.emit('wa-history', { jid, messages: wa.chatMessages(uid, jid) });
  });
  socket.on('wa-send', async ({ userId, jid, text }) => {
    const uid = userId || (socket.data && socket.data.userId); if (!uid || !jid || !text) return;
    try { await wa.sendMessage(uid, jid, text); }
    catch (e) { socket.emit('wa-error', { msg: 'Send failed' }); }
  });
  socket.on('wa-send-media', async ({ userId, jid, dataUrl, kind, fileName }) => {
    const uid = userId || (socket.data && socket.data.userId); if (!uid || !jid || !dataUrl) return;
    try { await wa.sendMedia(uid, jid, dataUrl, kind || 'document', fileName); }
    catch (e) { socket.emit('wa-error', { msg: 'Media send failed' }); }
  });
  socket.on('wa-logout', async ({ userId }) => {
    const uid = userId || (socket.data && socket.data.userId); if (!uid) return;
    await wa.logout(uid); socket.emit('wa-logout', {});
  });

  /* ---------- Dilo rooms ---------- */
  socket.on('create', ({ name, userId }) => {
    if (!name || !userId) return;
    const code = genCode();
    const createdAt = Date.now();
    store.rooms[code] = { createdAt };
    persist();
    socket.emit('created', { code, createdAt });
  });

  socket.on('join', ({ code, name, userId, avatar }) => {
    if (!code || !name || !userId) return;
    const room = store.rooms[code];
    if (!room) { socket.emit('errorMsg', { msg: 'No room found with that code' }); return; }

    socket.data = { code, name, userId };
    socket.join(code);
    addPresence(code, userId, name);
    const profs = rProf(code);
    profs[userId] = { name, avatar: avatar || (profs[userId] && profs[userId].avatar) || null, lastSeen: Date.now() };
    persist();

    const history = rMsgs(code).slice(-300);
    socket.emit('joined', { code, createdAt: room.createdAt, history, reactions: reactionList(code), profiles: roster(code), users: roster(code), pinnedId: store.pins[code] || null });
    io.to(code).emit('presence', { users: roster(code) });
  });

  socket.on('message', (p) => {
    const d = socket.data; if (!d || !d.code) return;
    const msg = {
      id: store.nextId++, sender: d.userId, senderName: d.name,
      type: p.type || 'text',
      text: p.text ? String(p.text).slice(0, 2000) : null,
      mediaUrl: p.mediaUrl || null, duration: p.duration || null,
      replyTo: p.replyTo || null, replyText: p.replyText ? String(p.replyText).slice(0, 140) : null,
      replySender: p.replySender || null, deleted: 0, time: Date.now(),
    };
    const arr = rMsgs(d.code);
    arr.push(msg);
    if (arr.length > 1000) store.messages[d.code] = arr.slice(-1000);
    persist();
    io.to(d.code).emit('message', msg);
  });

  socket.on('typing', ({ isTyping }) => { const d = socket.data; if (!d || !d.code) return; socket.to(d.code).emit('typing', { isTyping, userId: d.userId }); });
  socket.on('seen', ({ time }) => { const d = socket.data; if (!d || !d.code) return; socket.to(d.code).emit('seen', { userId: d.userId, time }); });

  socket.on('react', ({ msgId, emoji }) => {
    const d = socket.data; if (!d || !d.code || !msgId || !emoji) return;
    const rx = rRx(d.code); rx[msgId] = rx[msgId] || {}; rx[msgId][d.userId] = emoji; persist();
    io.to(d.code).emit('react', { msgId, userId: d.userId, emoji });
  });
  socket.on('unreact', ({ msgId }) => {
    const d = socket.data; if (!d || !d.code || !msgId) return;
    const rx = rRx(d.code); if (rx[msgId]) delete rx[msgId][d.userId]; persist();
    io.to(d.code).emit('unreact', { msgId, userId: d.userId });
  });

  socket.on('delete', ({ msgId }) => {
    const d = socket.data; if (!d || !d.code || !msgId) return;
    const arr = rMsgs(d.code);
    const msg = arr.find(x => x.id === msgId && x.sender === d.userId);
    if (msg) { msg.deleted = 1; msg.text = null; msg.mediaUrl = null; persist(); io.to(d.code).emit('deleted', { msgId }); }
  });

  socket.on('edit', ({ msgId, text }) => {
    const d = socket.data; if (!d || !d.code || !msgId || !text) return;
    const arr = rMsgs(d.code);
    const msg = arr.find(x => x.id === msgId && x.sender === d.userId && !x.deleted && x.type === 'text');
    if (msg) { msg.text = String(text).slice(0, 2000); msg.edited = 1; persist(); io.to(d.code).emit('edited', { msgId, text: msg.text }); }
  });

  socket.on('pin', ({ msgId }) => {
    const d = socket.data; if (!d || !d.code || !msgId) return;
    store.pins[d.code] = msgId; persist();
    io.to(d.code).emit('pinned', { msgId });
  });
  socket.on('unpin', () => {
    const d = socket.data; if (!d || !d.code) return;
    delete store.pins[d.code]; persist();
    io.to(d.code).emit('pinned', { msgId: null });
  });

  socket.on('profile', ({ name, avatar }) => {
    const d = socket.data; if (!d || !d.code) return;
    if (name) d.name = name;
    const profs = rProf(d.code);
    profs[d.userId] = { name: d.name, avatar: avatar || (profs[d.userId] && profs[d.userId].avatar) || null, lastSeen: Date.now() };
    persist();
    io.to(d.code).emit('presence', { users: roster(d.code) });
  });

  // WebRTC signaling relay
  ['call-offer', 'call-answer', 'call-ice', 'call-end', 'call-reject', 'call-busy'].forEach(ev => {
    socket.on(ev, (data) => { const d = socket.data; if (!d || !d.code) return; socket.to(d.code).emit(ev, { ...data, from: d.userId, fromName: d.name }); });
  });

  socket.on('disconnect', () => {
    const d = socket.data;
    if (d && d.code) {
      removePresence(d.code, d.userId);
      const profs = rProf(d.code);
      if (profs[d.userId]) profs[d.userId].lastSeen = Date.now();
      persist();
      io.to(d.code).emit('presence', { users: roster(d.code) });
    }
  });
});

const PORT = process.env.PORT || 3000;
(async function boot() {
  try { await persistDb.initPersist(DATA_DIR); } catch (e) { console.error('[persist] init failed: ' + e.message); }
  try { if (fs.existsSync(STORE_PATH)) store = Object.assign(store, JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'))); } catch (e) { console.error('store load failed, starting fresh'); }
  store.pins = store.pins || {};
  server.listen(PORT, () => console.log('Dilo Web running on port ' + PORT));
})();
