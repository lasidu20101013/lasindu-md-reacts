/* ============================================================
   wa.js — real WhatsApp bridge for Dilo (Baileys)
   Pairs the user's real WhatsApp (QR or 8-digit pair code),
   streams incoming messages to the browser, and sends replies.
   Each Dilo user gets their own WhatsApp session, auth saved
   to disk so it survives restarts.
   ============================================================ */
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers,
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const persistDb = require('./persist');

let AUTH_BASE = path.join(__dirname, 'data', 'wa_auth');
let UPLOAD_DIR = path.join(__dirname, 'data', 'uploads');
const sessions = {};   // userId -> { sock, chats, opts }
const targets = {};    // userId -> socketId (where to emit)
const creating = {};   // userId -> true while a socket is being created (lock)
const attempts = {};   // userId -> reconnect attempt counter
let IO = null;

function init(io, dataDir) {
  IO = io;
  AUTH_BASE = path.join(dataDir, 'wa_auth');
  UPLOAD_DIR = path.join(dataDir, 'uploads');
  fs.mkdirSync(AUTH_BASE, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

function mediaKind(message) {
  if (!message) return null;
  if (message.imageMessage) return 'image';
  if (message.videoMessage) return 'video';
  if (message.audioMessage) return 'voice';
  if (message.stickerMessage) return 'sticker';
  if (message.documentMessage) return 'document';
  return null;
}
async function downloadAndSave(sock, msg, kind) {
  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    const ext = kind === 'image' ? 'jpg' : kind === 'video' ? 'mp4' : kind === 'voice' ? 'ogg' : kind === 'sticker' ? 'webp' : 'bin';
    const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buffer);
    return '/uploads/' + name;
  } catch (e) { return null; }
}
function emit(userId, event, data) {
  const sid = targets[userId];
  if (sid && IO) IO.to(sid).emit(event, data || {});
}
function textOf(message) {
  if (!message) return '';
  return message.conversation
    || message.extendedTextMessage?.text
    || message.imageMessage?.caption
    || message.videoMessage?.caption
    || (message.imageMessage ? '📷 Photo' : '')
    || (message.videoMessage ? '🎥 Video' : '')
    || (message.audioMessage ? '🎤 Voice message' : '')
    || (message.stickerMessage ? '🌟 Sticker' : '')
    || (message.documentMessage ? '📄 ' + (message.documentMessage.fileName || 'Document') : '')
    || '';
}

async function startSession(userId, socketId, opts = {}) {
  targets[userId] = socketId;
  const existing = sessions[userId];
  if (existing && existing.sock) {
    if (existing.ready) { emit(userId, 'wa-ready', {}); return; }
    if (opts.method === 'code') {
      // A pairing code must come from a FRESH socket — reusing the QR socket makes
      // WhatsApp show "Couldn't link device". Tear the QR socket down and recreate.
      try { existing.sock.end(new Error('switch-to-pair-code')); } catch (e) {}
      delete sessions[userId];
      // fall through to create a new session in code mode below
    } else {
      return; // QR session already running — never create a duplicate (duplicates cause 440 storms)
    }
  }

  if (creating[userId]) return; // another create is already in flight
  creating[userId] = true;

  const dir = path.join(AUTH_BASE, userId.replace(/[^a-zA-Z0-9_]/g, ''));
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const usePairCode = opts.method === 'code';
  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    // Pairing code is far more reliable with a standard browser identity than a custom one
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  console.log('[wa] session created for', userId, 'method=', opts.method);
  sessions[userId] = { sock, chats: sessions[userId]?.chats || {}, ready: false, opts };
  creating[userId] = false; // socket registered — release the lock

  // pair code (phone-number login, no QR scan)
  if (opts.method === 'code' && opts.phone && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const phone = opts.phone.replace(/[^0-9]/g, '');
        console.log('[wa] requesting pairing code for +' + phone);
        const code = await sock.requestPairingCode(phone);
        console.log('[wa] pairing code issued:', code);
        emit(userId, 'wa-code', { code: code.match(/.{1,4}/g)?.join('-') || code });
      } catch (e) {
        console.error('[wa] pairing code failed:', e.message);
        emit(userId, 'wa-error', { msg: 'Could not get pair code. Check the number.' });
      }
    }, 3000);
  }

  sock.ev.on('creds.update', async () => { await saveCreds(); persistDb.scheduleBackup(); });

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (connection) console.log('[wa] connection:', connection, lastDisconnect?.error?.output?.statusCode || '');
    if (qr && opts.method !== 'code') {
      try { emit(userId, 'wa-qr', { dataURL: await qrcode.toDataURL(qr) }); } catch (e) {}
    }
    if (connection === 'open') {
      if (sessions[userId]) sessions[userId].ready = true;
      attempts[userId] = 0;
      emit(userId, 'wa-ready', {});
      emit(userId, 'wa-chats', { chats: listChats(userId) });
    }
    if (connection === 'close') {
      if (sessions[userId]) sessions[userId].ready = false;
      const code = lastDisconnect?.error?.output?.statusCode;

      // Logged out — wipe and ask the user to pair again
      if (code === DisconnectReason.loggedOut || code === 401) {
        emit(userId, 'wa-logout', {});
        delete sessions[userId]; creating[userId] = false;
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
        return;
      }
      // Connection replaced / conflict (440) — another socket owns the account now.
      // Reconnecting here is exactly what causes the infinite 440 storm, so STAND DOWN.
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        console.log('[wa] connection replaced (440) — standing down to avoid loop');
        delete sessions[userId]; creating[userId] = false;
        return;
      }
      // Transient (515 restart after pairing, 408/428/503 timeouts) — reconnect with capped backoff
      attempts[userId] = (attempts[userId] || 0) + 1;
      delete sessions[userId]; creating[userId] = false;
      if (attempts[userId] > 6) { console.log('[wa] giving up after ' + attempts[userId] + ' retries'); return; }
      const wait = Math.min(10000, 1500 * attempts[userId]);
      console.log('[wa] reconnecting in ' + wait + 'ms (attempt ' + attempts[userId] + ')');
      setTimeout(() => { if (!sessions[userId] && !creating[userId]) startSession(userId, targets[userId], { method: 'resume' }).catch(() => {}); }, wait);
    }
  });

  // history sync — seed chat list with names, timestamps + recent messages
  sock.ev.on('messaging-history.set', ({ chats, messages }) => {
    const s = sessions[userId]; if (!s) return;
    (chats || []).forEach(c => {
      if (!c.id) return;
      const cur = s.chats[c.id] || { jid: c.id, name: '', messages: [] };
      cur.name = c.name || c.subject || cur.name || (c.id.endsWith('@g.us') ? 'Group' : c.id.split('@')[0]);
      cur.convTime = (Number(c.conversationTimestamp) || 0) * 1000;
      s.chats[c.id] = cur;
    });
    (messages || []).forEach(m => storeMessage(userId, m, false));
    console.log('[wa] history chunk: chats=' + (chats || []).length + ' messages=' + (messages || []).length);
    emit(userId, 'wa-chats', { chats: listChats(userId) });
  });

  // live chat updates
  sock.ev.on('chats.upsert', (newChats) => {
    const s = sessions[userId]; if (!s) return;
    (newChats || []).forEach(c => {
      if (!c.id) return;
      const cur = s.chats[c.id] || { jid: c.id, name: '', messages: [] };
      cur.name = c.name || cur.name || (c.id.endsWith('@g.us') ? 'Group' : c.id.split('@')[0]);
      cur.convTime = (Number(c.conversationTimestamp) || 0) * 1000 || cur.convTime;
      s.chats[c.id] = cur;
    });
    emit(userId, 'wa-chats', { chats: listChats(userId) });
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    messages.forEach(m => {
      const entry = storeMessage(userId, m, true);
      if (entry) {
        emit(userId, 'wa-message', entry);
        const kind = mediaKind(m.message);
        if (kind) {
          downloadAndSave(sock, m, kind).then(url => {
            if (!url) return;
            const s = sessions[userId]; if (!s) return;
            const stored = (s.chats[entry.jid] && s.chats[entry.jid].messages.find(x => x.id === entry.id));
            if (stored) { stored.mediaUrl = url; stored.mediaType = kind; }
            emit(userId, 'wa-media', { jid: entry.jid, id: entry.id, mediaUrl: url, mediaType: kind });
          }).catch(() => {});
        }
      }
    });
    emit(userId, 'wa-chats', { chats: listChats(userId) });
  });
}

function storeMessage(userId, m, live) {
  const s = sessions[userId]; if (!s || !m.message) return null;
  const jid = m.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return null;
  const text = textOf(m.message);
  if (!text) return null;
  const name = m.pushName || (jid.endsWith('@g.us') ? 'Group' : jid.split('@')[0]);
  const entry = {
    jid, fromMe: !!m.key.fromMe, text, name,
    time: (Number(m.messageTimestamp) || Date.now() / 1000) * 1000,
    id: m.key.id,
    mediaType: mediaKind(m.message) || null, mediaUrl: null,
    isGroup: jid.endsWith('@g.us'),
    author: jid.endsWith('@g.us') ? (m.pushName || (m.key.participant || '').split('@')[0]) : null,
  };
  s.chats[jid] = s.chats[jid] || { jid, name, messages: [] };
  if (!m.key.fromMe && name) s.chats[jid].name = s.chats[jid].name || name;
  if (!s.chats[jid].messages.find(x => x.id === entry.id)) {
    s.chats[jid].messages.push(entry);
    s.chats[jid].messages.sort((a, b) => a.time - b.time);
    if (s.chats[jid].messages.length > 60) s.chats[jid].messages = s.chats[jid].messages.slice(-60);
  }
  return entry;
}

function listChats(userId) {
  const s = sessions[userId]; if (!s) return [];
  return Object.values(s.chats)
    .map(c => {
      const last = c.messages[c.messages.length - 1];
      const time = last ? last.time : (c.convTime || 0);
      return { jid: c.jid, name: c.name || c.jid.split('@')[0], last: last ? last.text : '', time, fromMe: last ? last.fromMe : false };
    })
    .filter(c => c.time > 0)
    .sort((a, b) => b.time - a.time)
    .slice(0, 80);
}
function chatMessages(userId, jid) {
  const s = sessions[userId]; if (!s || !s.chats[jid]) return [];
  return s.chats[jid].messages;
}
async function sendMessage(userId, jid, text) {
  const s = sessions[userId]; if (!s || !s.sock) throw new Error('not connected');
  await s.sock.sendMessage(jid, { text });
}
async function sendMedia(userId, jid, dataUrl, kind, fileName) {
  const s = sessions[userId]; if (!s || !s.sock) throw new Error('not connected');
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('bad media');
  const buffer = Buffer.from(m[2], 'base64');
  const mimetype = m[1];
  let content;
  if (kind === 'image') content = { image: buffer };
  else if (kind === 'video') content = { video: buffer };
  else if (kind === 'voice') content = { audio: buffer, mimetype: 'audio/mp4', ptt: true };
  else content = { document: buffer, mimetype, fileName: fileName || 'file' };
  await s.sock.sendMessage(jid, content);
}
async function logout(userId) {
  const s = sessions[userId];
  if (s && s.sock) { try { await s.sock.logout(); } catch (e) {} }
  delete sessions[userId];
  const dir = path.join(AUTH_BASE, userId.replace(/[^a-zA-Z0-9_]/g, ''));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}
function setTarget(userId, socketId) { targets[userId] = socketId; }
function isReady(userId) { return !!(sessions[userId] && sessions[userId].ready); }

module.exports = { init, startSession, sendMessage, sendMedia, logout, listChats, chatMessages, setTarget, isReady };
