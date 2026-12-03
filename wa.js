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
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');

let AUTH_BASE = path.join(__dirname, 'data', 'wa_auth');
const sessions = {};   // userId -> { sock, chats, opts }
const targets = {};    // userId -> socketId (where to emit)
let IO = null;

function init(io, dataDir) {
  IO = io;
  AUTH_BASE = path.join(dataDir, 'wa_auth');
  fs.mkdirSync(AUTH_BASE, { recursive: true });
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
  if (sessions[userId] && sessions[userId].sock) {
    // already running — if connected, just report ready
    if (sessions[userId].ready) emit(userId, 'wa-ready', {});
    return;
  }

  const dir = path.join(AUTH_BASE, userId.replace(/[^a-zA-Z0-9_]/g, ''));
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['Dilo', 'Chrome', '1.0.0'],
    syncFullHistory: false,
  });
  sessions[userId] = { sock, chats: sessions[userId]?.chats || {}, ready: false, opts };

  // pair code (phone-number login, no QR scan)
  if (opts.method === 'code' && opts.phone && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const phone = opts.phone.replace(/[^0-9]/g, '');
        const code = await sock.requestPairingCode(phone);
        emit(userId, 'wa-code', { code: code.match(/.{1,4}/g)?.join('-') || code });
      } catch (e) {
        emit(userId, 'wa-error', { msg: 'Could not get pair code. Check the number.' });
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr && opts.method !== 'code') {
      try { emit(userId, 'wa-qr', { dataURL: await qrcode.toDataURL(qr) }); } catch (e) {}
    }
    if (connection === 'open') {
      sessions[userId].ready = true;
      emit(userId, 'wa-ready', {});
      emit(userId, 'wa-chats', { chats: listChats(userId) });
    }
    if (connection === 'close') {
      sessions[userId].ready = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        emit(userId, 'wa-logout', {});
        delete sessions[userId];
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
      } else {
        // transient disconnect — reconnect, reusing saved creds
        delete sessions[userId];
        startSession(userId, targets[userId], { method: 'resume' }).catch(() => {});
      }
    }
  });

  // history sync — seed chat list with names + recent messages
  sock.ev.on('messaging-history.set', ({ chats, messages }) => {
    const s = sessions[userId]; if (!s) return;
    (chats || []).forEach(c => {
      if (!c.id || c.id.endsWith('@g.us') && false) {}
      s.chats[c.id] = s.chats[c.id] || { jid: c.id, name: c.name || c.id.split('@')[0], messages: [] };
      if (c.name) s.chats[c.id].name = c.name;
    });
    (messages || []).forEach(m => storeMessage(userId, m, false));
    emit(userId, 'wa-chats', { chats: listChats(userId) });
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    messages.forEach(m => {
      const entry = storeMessage(userId, m, true);
      if (entry) emit(userId, 'wa-message', entry);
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
      return { jid: c.jid, name: c.name, last: last ? last.text : '', time: last ? last.time : 0, fromMe: last ? last.fromMe : false };
    })
    .filter(c => c.time > 0)
    .sort((a, b) => b.time - a.time)
    .slice(0, 50);
}
function chatMessages(userId, jid) {
  const s = sessions[userId]; if (!s || !s.chats[jid]) return [];
  return s.chats[jid].messages;
}
async function sendMessage(userId, jid, text) {
  const s = sessions[userId]; if (!s || !s.sock) throw new Error('not connected');
  await s.sock.sendMessage(jid, { text });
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

module.exports = { init, startSession, sendMessage, logout, listChats, chatMessages, setTarget, isReady };
