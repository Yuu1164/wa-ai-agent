// Memuat file .env jika dijalankan di komputer lokal atau Oracle Cloud VPS
import 'dotenv/config';

import dns from 'dns';
import net from 'net';
import https from 'https';
import http from 'http';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';

import { pool, testDbConnection } from './db.js';
import { useTiDBAuthState } from './tidbAuthState.js';
import { getRecentMessages, saveMessage, clearChatMemory } from './memory.js';
import {
  ensureNotesTable,
  listUserNotes,
  createUserNote,
  updateUserNote,
  deleteUserNote,
  clearUserNotes,
  formatNotesList,
} from './notes.js';
import {
  ensureReplyIndexTable,
  recordMessage,
  getMessage,
  resolveReplyChain,
} from './replyChain.js';
import { askGemini, generateWaitingReply, sanitizeNaturalWhatsAppText } from './gemini.js';
import {
  ConversionError,
  MIME_MAP,
  normalizeExt,
  extractExtFromFileName,
  stripSingleExtension,
  buildRenamedFileName,
  getSupportedFormatsSummary,
} from './fileUtils.js';

// Lazy-loader modul berat (sharp, pdf-lib, ffmpeg, unpdf, xlsx, sql.js) agar startup RAM container tetap rendah
let stickerModPromise = null;
let converterModPromise = null;
let compressorModPromise = null;
let upscalerModPromise = null;
let imageSearchModPromise = null;

const loadStickerModule = () => (stickerModPromise ??= import('./sticker.js'));
const loadConverterModule = () => (converterModPromise ??= import('./converter.js'));
const loadCompressorModule = () => (compressorModPromise ??= import('./compressor.js'));
const loadUpscalerModule = () => (upscalerModPromise ??= import('./upscaler.js'));
const loadImageSearchModule = () => (imageSearchModPromise ??= import('./imageSearch.js'));

const MAX_RECENT_SEARCH_CHATS = 50;
const RECENT_SEARCH_TTL_MS = 15 * 60 * 1000;
const recentImageSearchCache = new Map();

function getRecentImageSearch(chatJid) {
  const entry = recentImageSearchCache.get(chatJid);
  if (!entry) return null;
  if (Date.now() - entry.updatedAt > RECENT_SEARCH_TTL_MS) {
    recentImageSearchCache.delete(chatJid);
    return null;
  }
  return entry;
}

function setRecentImageSearch(chatJid, entry) {
  recentImageSearchCache.delete(chatJid);
  recentImageSearchCache.set(chatJid, { ...entry, updatedAt: Date.now() });
  if (recentImageSearchCache.size > MAX_RECENT_SEARCH_CHATS) {
    const oldestKey = recentImageSearchCache.keys().next().value;
    if (oldestKey) recentImageSearchCache.delete(oldestKey);
  }
}

// --- Fix Jaringan Node.js 22 di Container Cloud (Paksa IPv4) ---
// Mencegah error ENETUNREACH IPv6 & ETIMEDOUT saat mengunduh gambar/GIF dari mmg.whatsapp.net
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}
const ipv4HttpsAgent = new https.Agent({ family: 4, keepAlive: true });

/**
 * Mengonversi nomor HP ke format digit internasional Indonesia (08xxx -> 628xxx).
 */
function normalizePhoneNumber(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
}

// --- Konfigurasi Dasar ---
const PORT = Number(process.env.PORT || 7860);
const SESSION_ID = process.env.SESSION_ID || 'bot_utama';
const BOT_PHONE_NUMBER = (process.env.BOT_PHONE_NUMBER || '').replace(/[^0-9]/g, '');
const OWNER_PHONE_NUMBERS = (process.env.OWNER_PHONE_NUMBER || '')
  .split(',')
  .map((num) => normalizePhoneNumber(num))
  .filter(Boolean);
const OWNER_LIDS = (process.env.OWNER_LID || '')
  .split(',')
  .map((id) => String(id || '').replace(/[^0-9]/g, ''))
  .filter(Boolean);

// Batas aman media input agar RAM container tetap stabil
const MAX_INPUT_VIDEO_SECONDS = 60;
const MAX_INPUT_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_CONVERT_INPUT_BYTES = 20 * 1024 * 1024;
const ARCHIVE_INPUT_EXTS = new Set(['zip', 'tar', 'gz', 'tar.gz', 'tgz', '7z', 'rar', 'bz2', 'iso']);

// Logger silent untuk Baileys agar log server tetap bersih
const baileysLogger = pino({ level: 'silent' });

// Status global untuk ditampilkan di halaman health-check HTTP
const botStatus = {
  whatsapp: 'starting',
  startedAt: new Date().toISOString(),
  lastConnectedAt: null,
};

let healthServer = null;
let activeSock = null;
let isShuttingDown = false;
let reconnectTimer = null;
const botStartTimestampSec = Math.floor(Date.now() / 1000);

/**
 * Menjadwalkan koneksi ulang Baileys secara tunggal agar timer tidak bertumpuk.
 */
function scheduleReconnect(delayMs = 5000) {
  if (isShuttingDown) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (isShuttingDown) return;
    startWhatsAppBot().catch((err) => {
      console.error('[WA] Gagal menyambungkan ulang:', err);
      scheduleReconnect(5000);
    });
  }, delayMs);
}

/**
 * 1. Menjalankan Server HTTP Mini (untuk Health-Check & UptimeRobot)
 */
function startHealthServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'wa-ai-agent',
          whatsapp: botStatus.whatsapp,
          startedAt: botStatus.startedAt,
          lastConnectedAt: botStatus.lastConnectedAt,
          uptimeSeconds: Math.floor(process.uptime()),
          memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  healthServer = server;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[HTTP] Server health-check aktif di http://0.0.0.0:${PORT}`);
  });
}

/**
 * 2. Membuka semua lapisan pembungkus pesan WhatsApp (ephemeral, viewOnce, documentWithCaption, dll.)
 */
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 5; i++) {
    if (!current) break;
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else {
      break;
    }
  }
  return current || {};
}

/**
 * 3. Mengekstrak teks atau caption dari pesan yang sudah di-unwrap
 */
function extractMessageText(unwrapped) {
  return (
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    unwrapped.documentMessage?.caption ||
    ''
  ).trim();
}

/**
 * 4. Mengekstrak contextInfo (berisi daftar mention & pesan yang di-reply)
 */
function extractContextInfo(unwrapped) {
  return (
    unwrapped.extendedTextMessage?.contextInfo ||
    unwrapped.imageMessage?.contextInfo ||
    unwrapped.videoMessage?.contextInfo ||
    unwrapped.documentMessage?.contextInfo ||
    unwrapped.audioMessage?.contextInfo ||
    unwrapped.stickerMessage?.contextInfo ||
    {}
  );
}

/**
 * 4b. Merangkum pesan (teks atau media) untuk disimpan di indeks rantai reply.
 */
function summarizeMessageForReplyIndex(unwrapped) {
  if (!unwrapped || typeof unwrapped !== 'object') return '';
  const text = extractMessageText(unwrapped);

  if (unwrapped.imageMessage) {
    return text ? `[Gambar] ${text}` : '[Gambar]';
  }
  if (unwrapped.videoMessage) {
    const isGif = Boolean(unwrapped.videoMessage.gifPlayback);
    const sec = Number(unwrapped.videoMessage.seconds || 0);
    const tag = isGif ? '[GIF]' : sec > 0 ? `[Video ${sec}s]` : '[Video]';
    return text ? `${tag} ${text}` : tag;
  }
  if (unwrapped.documentMessage) {
    const name = unwrapped.documentMessage.fileName || 'file';
    return text ? `[Dokumen: ${name}] ${text}` : `[Dokumen: ${name}]`;
  }
  if (unwrapped.audioMessage) {
    return unwrapped.audioMessage.ptt ? '[Voice Note]' : '[Audio]';
  }
  if (unwrapped.stickerMessage) {
    return '[Stiker]';
  }
  return text;
}

/**
 * 5. Mengambil angka ID bersih dari JID WhatsApp (format 628xxx:12@s.whatsapp.net maupun 12345:12@lid)
 */
function normalizeJidUser(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].trim();
}

/**
 * Menentukan nama pengirim fallback ('AI Bot' atau 'Pengguna') untuk pesan lama yang belum terindeks.
 */
function formatSenderFallbackName(jid, sock) {
  const user = normalizeJidUser(jid);
  if (!user) return 'Pengguna';
  return getBotIdentifiers(sock).includes(user) ? 'AI Bot' : 'Pengguna';
}

/**
 * 6. Mengumpulkan semua identitas bot (Nomor HP & LID WhatsApp Business) untuk mencocokkan mention grup
 */
function getBotIdentifiers(sock) {
  const candidates = [
    BOT_PHONE_NUMBER,
    normalizeJidUser(sock.user?.id),
    normalizeJidUser(sock.user?.lid),
    normalizeJidUser(sock.authState?.creds?.me?.id),
    normalizeJidUser(sock.authState?.creds?.me?.lid),
  ].filter(Boolean);

  return Array.from(new Set(candidates));
}

/**
 * Mengecek apakah pengirim DM pribadi adalah Owner yang terdaftar di OWNER_PHONE_NUMBER / OWNER_LID.
 */
async function isOwnerDm(sock, msg, chatJid) {
  if (OWNER_PHONE_NUMBERS.length === 0 && OWNER_LIDS.length === 0) {
    console.warn(
      '[DM-BLOCK] OWNER_PHONE_NUMBER belum diatur di Environment Variables; semua DM diabaikan.'
    );
    return false;
  }

  const candidateJids = [
    chatJid,
    msg.key.remoteJidAlt,
    msg.key.participant,
    msg.key.participantAlt,
  ].filter(Boolean);

  // 1. Cek langsung nomor HP / LID dari JID dan alt-JID pesan
  for (const jid of candidateJids) {
    const user = normalizeJidUser(jid);
    if (!user) continue;

    if (jid.endsWith('@lid')) {
      if (OWNER_LIDS.includes(user)) return true;
    } else {
      if (OWNER_PHONE_NUMBERS.includes(normalizePhoneNumber(user))) return true;
    }
  }

  // 2. Jika chatJid memakai format @lid tanpa remoteJidAlt, resolusi lewat lidMapping Baileys v7
  if (chatJid.endsWith('@lid')) {
    const resolvedPn = await sock.signalRepository?.lidMapping
      ?.getPNForLID?.(chatJid)
      .catch(() => null);
    if (resolvedPn && OWNER_PHONE_NUMBERS.includes(normalizePhoneNumber(normalizeJidUser(resolvedPn)))) {
      return true;
    }

    const targetLidUser = normalizeJidUser(chatJid);
    for (const ownerPn of OWNER_PHONE_NUMBERS) {
      const resolvedLid = await sock.signalRepository?.lidMapping
        ?.getLIDForPN?.(`${ownerPn}@s.whatsapp.net`, { useUSync: false })
        .catch(() => null);
      if (resolvedLid && normalizeJidUser(resolvedLid) === targetLidUser) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Menentukan ID pengguna kanonik (pn:<digits> atau lid:<id>) untuk mengisolasi catatan pribadi antar pengguna.
 */
async function resolveSenderUserId(sock, msg, chatJid, isGroup) {
  const rawCandidates = isGroup
    ? [msg.key.participant, msg.key.participantAlt]
    : [chatJid, msg.key.remoteJidAlt, msg.key.participant, msg.key.participantAlt];
  const candidates = rawCandidates.filter(Boolean);

  for (const jid of candidates) {
    if (!jid.endsWith('@lid')) {
      const digits = normalizePhoneNumber(normalizeJidUser(jid));
      if (digits) return `pn:${digits}`;
    }
  }

  for (const jid of candidates) {
    if (jid.endsWith('@lid')) {
      const resolvedPn = await sock.signalRepository?.lidMapping
        ?.getPNForLID?.(jid)
        .catch(() => null);
      if (resolvedPn) {
        const digits = normalizePhoneNumber(normalizeJidUser(resolvedPn));
        if (digits) return `pn:${digits}`;
      }
    }
  }

  for (const jid of candidates) {
    const user = normalizeJidUser(jid);
    if (user) {
      return jid.endsWith('@lid') ? `lid:${user}` : `pn:${normalizePhoneNumber(user)}`;
    }
  }

  return `raw:${chatJid}`;
}

/**
 * Mengonversi nilai ukuran file protobuf (number atau Long) menjadi angka byte.
 */
function toByteLength(value) {
  if (!value) return 0;
  if (typeof value === 'object' && typeof value.toNumber === 'function') {
    return value.toNumber();
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * 7. Mendeteksi media/file apa pun dari pesan (gambar, GIF, video, audio, stiker, maupun dokumen).
 */
function detectAnyMedia(unwrapped) {
  if (unwrapped.imageMessage) {
    const mime = unwrapped.imageMessage.mimetype || 'image/jpeg';
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
    return {
      isAnimated: false,
      inputExt: ext,
      ext,
      fileName: `image.${ext}`,
      mimetype: mime,
      seconds: 0,
      fileLength: toByteLength(unwrapped.imageMessage.fileLength),
      kind: 'image',
      canHaveSound: false,
      canMakeSticker: true,
      canUpscale: true,
      isArchive: false,
    };
  }

  if (unwrapped.videoMessage) {
    const isGif = Boolean(unwrapped.videoMessage.gifPlayback);
    return {
      isAnimated: true,
      inputExt: 'mp4',
      ext: 'mp4',
      fileName: isGif ? 'animation.mp4' : 'video.mp4',
      mimetype: unwrapped.videoMessage.mimetype || 'video/mp4',
      seconds: Number(unwrapped.videoMessage.seconds || 0),
      fileLength: toByteLength(unwrapped.videoMessage.fileLength),
      kind: isGif ? 'gif' : 'video',
      canHaveSound: !isGif,
      canMakeSticker: true,
      canUpscale: false,
      isArchive: false,
    };
  }

  if (unwrapped.audioMessage) {
    const mime = unwrapped.audioMessage.mimetype || 'audio/ogg';
    const ext =
      extractExtFromFileName('', mime) ||
      (mime.includes('mpeg') ? 'mp3' : mime.includes('mp4') || mime.includes('aac') ? 'm4a' : 'ogg');
    return {
      isAnimated: false,
      inputExt: ext,
      ext,
      fileName: `audio.${ext}`,
      mimetype: mime,
      seconds: Number(unwrapped.audioMessage.seconds || 0),
      fileLength: toByteLength(unwrapped.audioMessage.fileLength),
      kind: 'audio',
      canHaveSound: false,
      canMakeSticker: false,
      canUpscale: false,
      isArchive: false,
    };
  }

  if (unwrapped.stickerMessage) {
    return {
      isAnimated: Boolean(unwrapped.stickerMessage.isAnimated),
      inputExt: 'webp',
      ext: 'webp',
      fileName: 'sticker.webp',
      mimetype: unwrapped.stickerMessage.mimetype || 'image/webp',
      seconds: 0,
      fileLength: toByteLength(unwrapped.stickerMessage.fileLength),
      kind: 'sticker',
      canHaveSound: false,
      canMakeSticker: true,
      canUpscale: true,
      isArchive: false,
    };
  }

  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const fileName = doc.fileName || 'file';
    const mime = (doc.mimetype || '').toLowerCase();
    const ext = extractExtFromFileName(fileName, mime);
    const fileLength = toByteLength(doc.fileLength);
    const isGif = mime.startsWith('image/gif') || ext === 'gif';
    const isImage =
      !isGif &&
      (mime.startsWith('image/') ||
        ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'ico'].includes(ext));
    const isVideo = mime.startsWith('video/') || ['mp4', 'mkv', 'mov', 'webm', 'avi'].includes(ext);

    return {
      isAnimated: isGif || isVideo,
      inputExt: isGif ? 'gif' : isImage ? ext || 'png' : isVideo ? ext || 'mp4' : ext,
      ext,
      fileName,
      mimetype: mime,
      seconds: 0,
      fileLength,
      kind: isGif ? 'gif' : isImage ? 'image' : isVideo ? 'video' : 'document',
      canHaveSound: isVideo,
      canMakeSticker: isImage || isGif || isVideo,
      canUpscale: isImage,
      isArchive: ARCHIVE_INPUT_EXTS.has(ext),
    };
  }

  return null;
}

/**
 * Mencari media/file target dari pesan langsung atau pesan yang di-reply.
 */
function resolveMediaTarget(msg, unwrapped, contextInfo, chatJid) {
  const directMedia = detectAnyMedia(unwrapped);
  if (directMedia) {
    return {
      mediaInfo: directMedia,
      targetDownloadMsg: msg,
      isQuoted: false,
    };
  }

  if (contextInfo.quotedMessage) {
    const unwrappedQuoted = unwrapMessage(contextInfo.quotedMessage);
    const quotedMedia = detectAnyMedia(unwrappedQuoted);
    if (quotedMedia) {
      return {
        mediaInfo: quotedMedia,
        targetDownloadMsg: {
          key: {
            remoteJid: chatJid,
            id: contextInfo.stanzaId || msg.key.id,
            participant: contextInfo.participant,
          },
          message: contextInfo.quotedMessage,
        },
        isQuoted: true,
      };
    }
  }

  return null;
}

/**
 * Mem-parsing perintah konversi file (/convert <fmt> [nama], /konversi <fmt>, /ubah <fmt>, /formats).
 */
function parseConvertCommand(text) {
  const trimmed = (text || '').trim();
  if (/^\/formats?(\s|$)/i.test(trimmed)) {
    return { isCommand: false, isFormatsHelp: true, targetFormat: '', outputName: '' };
  }

  const match = trimmed.match(/^\/(?:convert|konversi|ubah)(?:\s+(.+))?$/i);
  if (!match) {
    return { isCommand: false, isFormatsHelp: false, targetFormat: '', outputName: '' };
  }

  let arg = (match[1] || '').trim();
  arg = arg.replace(/^(?:ke|to|jadi|menjadi)\s+/i, '').trim();
  const tokens = arg.split(/\s+/).filter(Boolean);
  const targetFormat = (tokens[0] || '').toLowerCase().replace(/^\.+/, '');
  const outputName = tokens.length > 1 ? tokens.slice(1).join(' ').trim() : '';

  return { isCommand: true, isFormatsHelp: false, targetFormat, outputName };
}

/**
 * Mem-parsing perintah ganti nama file (/rename <nama baru>, /gantinama <nama>, /ubahnama <nama>).
 */
function parseRenameCommand(text) {
  const trimmed = (text || '').trim();
  const match = trimmed.match(/^\/(?:rename|gantinama|ubahnama)(?:\s+(.+))?$/i);
  if (!match) {
    return { isCommand: false, newName: '' };
  }

  let newName = (match[1] || '').trim();
  newName = newName.replace(/^(?:jadi|menjadi|ke|to)\s+/i, '').trim();
  return { isCommand: true, newName };
}

/**
 * Mem-parsing perintah ekstraksi arsip (/extract, /ekstrak, /unzip).
 */
function parseExtractCommand(text) {
  const trimmed = (text || '').trim();
  return /^\/(?:extract|ekstrak|unzip)(?:\s|$)/i.test(trimmed);
}

/**
 * Mem-parsing perintah kompresi ukuran file (/compress [level] [target], /kompres ...).
 */
function parseCompressCommand(text) {
  const trimmed = (text || '').trim();
  const match = trimmed.match(/^\/(?:compress|kompres|perkecil)(?:\s+(.*))?$/i);
  if (!match) {
    return { isCommand: false, level: 'medium', targetSizeKb: null };
  }

  const tokens = (match[1] || '').trim().split(/\s+/).filter(Boolean);
  let level = 'medium';
  let targetSizeKb = null;

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (['ringan', 'light', 'rendah', 'low', 'halus'].includes(low)) {
      level = 'light';
    } else if (['sedang', 'medium', 'normal'].includes(low)) {
      level = 'medium';
    } else if (['ekstrem', 'extreme', 'kuat', 'maksimal', 'max', 'strong', 'high', 'berat'].includes(low)) {
      level = 'strong';
    } else {
      const sizeMatch = low.match(/^(\d+(?:[.,]\d+)?)(kb|k|mb|m)$/);
      if (sizeMatch) {
        const val = Number(sizeMatch[1].replace(',', '.'));
        if (Number.isFinite(val) && val > 0) {
          const isMb = sizeMatch[2].startsWith('m');
          targetSizeKb = Math.round(isMb ? val * 1024 : val);
        }
      }
    }
  }

  return { isCommand: true, level, targetSizeKb };
}

/**
 * Mem-parsing perintah enhance / upscale gambar (/upscale [2x|3x|4x] [mode], /enhance, /hd).
 */
function parseUpscaleCommand(text) {
  const trimmed = (text || '').trim();
  const match = trimmed.match(/^\/(?:upscale|enhance|hd|jernihkan)(?:\s+(.*))?$/i);
  if (!match) {
    return { isCommand: false, scale: 2, mode: 'auto' };
  }

  const tokens = (match[1] || '').trim().split(/\s+/).filter(Boolean);
  let scale = 2;
  let mode = 'auto';

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    const scaleMatch = low.match(/^([234])x?$/);
    if (scaleMatch) {
      scale = Number(scaleMatch[1]);
    } else if (['foto', 'photo', 'portrait', 'natural'].includes(low)) {
      mode = 'photo';
    } else if (['anime', 'ilustrasi', 'illustration', 'kartun', 'cartoon', 'art'].includes(low)) {
      mode = 'anime';
    } else if (['tajam', 'sharp', 'dokumen', 'document', 'teks', 'text'].includes(low)) {
      mode = 'sharp';
    }
  }

  return { isCommand: true, scale, mode };
}

/**
 * Mem-parsing perintah catatan pribadi (/catatan, /catat, /note, /hapuscatatan, atau kata kunci di DM).
 */
function parseNoteCommand(text, { allowPlainKeywords = false } = {}) {
  const trimmed = (text || '').trim();

  if (allowPlainKeywords) {
    if (/^(?:catatan|lihat\s+catatan|catatan\s+saya)$/i.test(trimmed)) {
      return { isCommand: true, action: 'list', query: '' };
    }
    const plainAdd = trimmed.match(/^mau\s+(?:buat|bikin|tulis)\s+catatan\s*[:\-]\s*(.+)$/is);
    if (plainAdd && plainAdd[1].trim()) {
      return { isCommand: true, action: 'add', title: '', content: plainAdd[1].trim() };
    }
  }

  const quickAdd = trimmed.match(/^\/(?:catat|note)(?:\s+(.+))?$/is);
  if (quickAdd) {
    const rawBody = (quickAdd[1] || '').trim();
    if (!rawBody) {
      return { isCommand: true, action: 'add_or_list', query: '' };
    }
    return { isCommand: true, action: 'add', title: '', content: rawBody };
  }

  const quickDel = trimmed.match(/^\/hapuscatatan(?:\s+(\d+))?$/i);
  if (quickDel) {
    return { isCommand: true, action: 'delete', noteNumber: Number(quickDel[1] || 0) };
  }

  const mainMatch = trimmed.match(/^\/(?:catatan|notes)(?:\s+(.*))?$/is);
  if (!mainMatch) {
    return { isCommand: false };
  }

  const rest = (mainMatch[1] || '').trim();
  if (!rest || /^lihat$/i.test(rest)) {
    return { isCommand: true, action: 'list', query: '' };
  }

  const addMatch = rest.match(/^(?:tambah|buat|simpan|add)\s+(.+)$/is);
  if (addMatch) {
    return { isCommand: true, action: 'add', title: '', content: addMatch[1].trim() };
  }

  const editMatch = rest.match(/^(?:edit|ubah|update)\s+(\d+)\s+(.+)$/is);
  if (editMatch) {
    return {
      isCommand: true,
      action: 'update',
      noteNumber: Number(editMatch[1]),
      content: editMatch[2].trim(),
    };
  }

  const delMatch = rest.match(/^(?:hapus|delete|del)\s+(\d+)$/i);
  if (delMatch) {
    return { isCommand: true, action: 'delete', noteNumber: Number(delMatch[1]) };
  }

  if (/^hapussemua$/i.test(rest)) {
    return { isCommand: true, action: 'clear' };
  }

  const searchMatch = rest.match(/^(?:cari|search|find)\s+(.+)$/is);
  if (searchMatch) {
    return { isCommand: true, action: 'list', query: searchMatch[1].trim() };
  }

  return { isCommand: true, action: 'add', title: '', content: rest };
}

/**
 * Mengonversi token waktu seperti "0:20", "1:05", "15", atau "15s" menjadi angka detik.
 */
function parseTimeToken(token) {
  const cleaned = (token || '').trim().toLowerCase();
  if (!cleaned) return null;

  const mmss = cleaned.match(/^(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (mmss) {
    const minutes = Number(mmss[1]);
    const seconds = Number(mmss[2]);
    if (Number.isFinite(minutes) && Number.isFinite(seconds) && seconds < 60) {
      return minutes * 60 + seconds;
    }
    return null;
  }

  const secOnly = cleaned.match(/^(\d+(?:\.\d+)?)(?:s|d|detik)?$/);
  if (secOnly) {
    const seconds = Number(secOnly[1]);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  return null;
}

/**
 * Mem-parsing rentang waktu potongan video (misal "0:20-0:26", "15 sampai 21", "0:20 0:26", atau "15").
 */
function parseTimeRangeFromArgs(argString) {
  const trimmed = (argString || '')
    .trim()
    .replace(/^(?:dari|mulai|start|detik(?:\s+ke)?)\s+/i, '')
    .trim();

  if (!trimmed) {
    return { startSeconds: 0, durationSeconds: null };
  }

  const rangeMatch = trimmed.match(/^(.+?)\s*(?:-|–|sampai(?:\s+dengan)?|s\/?d|to|hingga)\s*(.+)$/i);
  if (rangeMatch) {
    const start = parseTimeToken(rangeMatch[1]);
    const end = parseTimeToken(rangeMatch[2]);
    if (start !== null) {
      return {
        startSeconds: start,
        durationSeconds: end !== null && end > start ? end - start : null,
      };
    }
  }

  const tokens = trimmed.split(/\s+/);
  if (tokens.length >= 2) {
    const start = parseTimeToken(tokens[0]);
    const end = parseTimeToken(tokens[1]);
    if (start !== null && end !== null) {
      return {
        startSeconds: start,
        durationSeconds: end > start ? end - start : null,
      };
    }
  }

  if (tokens.length === 1) {
    const start = parseTimeToken(tokens[0]);
    if (start !== null) {
      return { startSeconds: start, durationSeconds: null };
    }
  }

  return { startSeconds: 0, durationSeconds: null };
}

/**
 * Mem-parsing perintah stiker (/sticker, /stikersuara, /sticker mute, beserta opsional detik mulai/rentang).
 */
function parseStickerCommand(text) {
  const trimmed = (text || '').trim();
  const soundPrefixMatch = trimmed.match(/^\/(?:stiker|sticker)[_-]?(?:suara|sound)(?:\s+(.*))?$/i);
  if (soundPrefixMatch) {
    const { startSeconds, durationSeconds } = parseTimeRangeFromArgs(soundPrefixMatch[1] || '');
    return {
      isCommand: true,
      withSound: true,
      explicitSoundRequest: true,
      startSeconds,
      durationSeconds,
    };
  }

  const match = trimmed.match(/^\/(?:sticker|stiker)(?:\s+(.+))?$/i);
  if (!match) {
    return {
      isCommand: false,
      withSound: null,
      explicitSoundRequest: false,
      startSeconds: 0,
      durationSeconds: null,
    };
  }

  let rest = (match[1] || '').trim();
  let withSound = null;
  let explicitSoundRequest = false;

  const soundArgMatch = rest.match(/^(suara|sound|audio|bersuara)(?:\s+(.*))?$/i);
  const muteArgMatch = rest.match(/^(mute|bisu|silent|tanpa\s+suara|nosound|no\s+sound)(?:\s+(.*))?$/i);

  if (soundArgMatch) {
    withSound = true;
    explicitSoundRequest = true;
    rest = (soundArgMatch[2] || '').trim();
  } else if (muteArgMatch) {
    withSound = false;
    rest = (muteArgMatch[2] || '').trim();
  }

  const { startSeconds, durationSeconds } = parseTimeRangeFromArgs(rest);

  return {
    isCommand: true,
    withSound,
    explicitSoundRequest,
    startSeconds,
    durationSeconds,
  };
}

/**
 * Mem-parsing perintah pencarian gambar, meme, atau GIF internet (/cari, /meme, /gif, /img, /gambar).
 */
function parseImageSearchCommand(text) {
  const trimmed = (text || '').trim();
  const match = trimmed.match(/^\/(cari(?:[_-]?gambar)?|meme|img|gambar|gif)(?:\s+([\s\S]+))?$/i);
  if (!match) {
    return { isCommand: false, query: '', outputFormat: 'image', preferGif: false };
  }

  const cmdVerb = match[1].toLowerCase();
  let query = (match[2] || '').trim();
  let outputFormat = 'image';

  if (query) {
    const fmtSuffixMatch = query.match(
      /^(.*?)(?:\s*(?:->|=>|,|\b(?:jadi|jadikan|ke|format|sbgi|sebagai)\b)\s*\.?(stiker|sticker|png|jpe?g|webp|pdf|ico|bmp|tiff?|gif|hd|upscale|gambar|foto|image))\s*$/i
    );
    if (fmtSuffixMatch && fmtSuffixMatch[1].trim()) {
      query = fmtSuffixMatch[1].trim();
      outputFormat = fmtSuffixMatch[2].trim().toLowerCase();
    }
  }

  if (cmdVerb === 'meme' && query && !/\bmeme\b/i.test(query)) {
    query = `meme ${query}`;
  }

  return {
    isCommand: true,
    query,
    outputFormat,
    preferGif: cmdVerb === 'gif',
  };
}

/**
 * 8. Mengunduh media WhatsApp dengan paksa IPv4 & percobaan ulang otomatis (retry)
 */
async function downloadMediaWithRetry(sock, targetMsg, retries = 2) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await downloadMediaMessage(
        targetMsg,
        'buffer',
        {
          agent: ipv4HttpsAgent,
          options: {
            signal: AbortSignal.timeout(25000),
          },
        },
        {
          logger: baileysLogger,
          reuploadRequest: sock.updateMediaMessage,
        }
      );
    } catch (err) {
      lastError = err;
      console.warn(
        `[STICKER] Gagal unduh media (percobaan ${attempt}/${retries}):`,
        err.code || err.message
      );
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  throw lastError;
}

/**
 * Mengirim balasan tunggu singkat yang dinamis (dari AI tool call atau generasi Gemini tanpa template tetap)
 * sebelum mengunduh dan memproses media/file.
 */
async function sendProcessingAck(
  sock,
  msg,
  chatJid,
  { waitingReply = '', action, userMessage = '', senderName = '', mediaDesc = '', detail = '' } = {}
) {
  const prebuilt = sanitizeNaturalWhatsAppText(waitingReply || '');
  const ackText =
    prebuilt ||
    (await generateWaitingReply({
      action,
      userMessage,
      senderName,
      mediaDesc,
      detail,
    }));

  if (ackText) {
    await sock.sendMessage(chatJid, { text: ackText }, { quoted: msg }).catch(() => {});
  }
  await sock.sendPresenceUpdate('composing', chatJid).catch(() => {});
}

/**
 * 9. Menangani pembuatan stiker (dari perintah /sticker, /stikersuara, atau tool call AI)
 */
async function handleStickerCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  {
    withSound = null,
    explicitSoundRequest = false,
    startSeconds = 0,
    durationSeconds = null,
    waitingReply = '',
    userMessage = '',
    senderName = '',
  } = {}
) {
  if (!mediaTarget || !mediaTarget.mediaInfo?.canMakeSticker) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai pembuat stiker:\n' +
          '1. Kirim atau reply gambar/GIF/video (maks 60 detik) pakai /sticker, /stikersuara, atau /stikersuara 0-30\n' +
          '2. Atau langsung chat sambil kirim/reply video, misal: buatin stiker bersuara maksimal 30 detik (visual dan suara sinkron sampai 30 detik).',
      },
      { quoted: msg }
    );
    return { sent: false, hasSound: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;

  // Batasi video input maksimal 60 detik & 20 MB agar RAM container tetap aman
  if (mediaInfo.seconds > MAX_INPUT_VIDEO_SECONDS) {
    await sock.sendMessage(
      chatJid,
      { text: 'Video terlalu panjang (maksimal 60 detik). Kirim video ≤ 60 detik ya!' },
      { quoted: msg }
    );
    return { sent: false, hasSound: false };
  }

  if (mediaInfo.fileLength > MAX_INPUT_VIDEO_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file video terlalu besar (maksimal 20 MB). Kompres atau kirim video yang lebih ringan ya!' },
      { quoted: msg }
    );
    return { sent: false, hasSound: false };
  }

  const parsedStart = Number(startSeconds);
  const safeStartSec = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 0;

  if (mediaInfo.isAnimated && mediaInfo.seconds > 0 && safeStartSec >= mediaInfo.seconds) {
    await sock.sendMessage(
      chatJid,
      {
        text: `Waktu mulai (${safeStartSec} detik) melebihi durasi video (${mediaInfo.seconds} detik). Pilih detik yang ada di dalam video ya!`,
      },
      { quoted: msg }
    );
    return { sent: false, hasSound: false };
  }

  // Jika withSound null (misal /sticker polos), otomatis sertakan suara untuk video non-GIF
  const wantSound =
    withSound === null ? mediaInfo.canHaveSound : Boolean(withSound && mediaInfo.canHaveSound);

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: wantSound ? 'membuat stiker bersuara' : mediaInfo.isAnimated ? 'membuat stiker bergerak' : 'membuat stiker',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.kind || 'media',
    detail: durationSeconds
      ? `durasi ${durationSeconds} detik`
      : mediaInfo.seconds
        ? `video ${mediaInfo.seconds} detik`
        : '',
  });

  try {
    // Unduh media dari server WhatsApp menggunakan jalur IPv4
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);

    if (mediaBuffer.length > MAX_INPUT_VIDEO_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran file video terlalu besar (maksimal 20 MB). Kompres atau kirim video yang lebih ringan ya!' },
        { quoted: msg }
      );
      return { sent: false, hasSound: false };
    }

    // Konversi menjadi stiker WebP (+ audio stereo Ogg Opus hingga 30 detik jika stiker bersuara)
    const { createWhatsAppSticker } = await loadStickerModule();
    const {
      stickerBuffer,
      soundBuffer,
      isAnimated,
      durationSeconds: visualSec,
      audioDurationSeconds: audioSec,
      width: stickerWidth,
      fps: stickerFps,
      quality: stickerQuality,
      soundFormat,
      soundPeakDb,
    } = await createWhatsAppSticker(mediaBuffer, {
      isAnimated: mediaInfo.isAnimated,
      inputExt: mediaInfo.inputExt,
      withSound: wantSound,
      startSeconds: safeStartSec,
      durationSeconds,
      videoDurationSeconds: mediaInfo.seconds,
    });

    const stickerPayload = {
      sticker: stickerBuffer,
      ...(isAnimated ? { isAnimated: true } : {}),
      ...(soundBuffer ? { sound: soundBuffer } : {}),
    };

    await sock.sendMessage(chatJid, stickerPayload, { quoted: msg });
    const qualityTag = isAnimated && stickerWidth ? `${stickerWidth}px@${stickerFps}fps q${stickerQuality}` : 'static';
    const soundTag = soundBuffer
      ? `${soundBuffer.length}B (${soundFormat || 'ogg'}, peak=${soundPeakDb !== null && soundPeakDb !== undefined ? `${soundPeakDb}dB` : 'n/a'})`
      : '0B';
    console.log(
      `[STICKER] Terkirim | visual=${visualSec}s | audio=${audioSec}s | ${qualityTag} | webp=${stickerBuffer.length}B | sound=${soundTag}`
    );

    if (explicitSoundRequest && !soundBuffer) {
      await sock.sendMessage(
        chatJid,
        {
          text: 'Stiker sudah jadi! Media ini tidak punya audio (atau bukan video bersuara), jadi dikirim sebagai stiker biasa ya.',
        },
        { quoted: msg }
      );
    }

    return { sent: true, hasSound: Boolean(soundBuffer) };
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9b. Menangani konversi format file (/convert <format> atau tool call AI convert_file).
 */
async function handleConvertCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  targetFormat,
  outputName = '',
  { waitingReply = '', userMessage = '', senderName = '' } = {}
) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai File Converter:\n' +
          '1. Kirim atau reply file/media dengan /convert <format> (misal /convert pdf atau /convert mp3)\n' +
          '2. Atau langsung chat sambil kirim/reply file, misal: ubah file ini jadi pdf\n\n' +
          getSupportedFormatsSummary(),
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  if (!targetFormat) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Sebutkan format tujuannya ya, misalnya /convert pdf, /convert mp3, /convert xlsx, atau /convert zip.\n\n' +
          'Ketik /formats untuk melihat daftar format yang didukung.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;

  // Fallback jika pengguna/AI mengirim output_name dengan format sama (mis. ubah image.pdf jadi kipas.pdf)
  if (
    outputName &&
    normalizeExt(mediaInfo.ext) &&
    normalizeExt(mediaInfo.ext) === normalizeExt(targetFormat)
  ) {
    return handleRenameCommand(sock, msg, mediaTarget, chatJid, outputName, {
      waitingReply,
      userMessage,
      senderName,
    });
  }

  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file terlalu besar untuk dikonversi (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: 'mengonversi file',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.fileName || mediaInfo.ext || mediaInfo.kind || 'file',
    detail: `ke format .${normalizeExt(targetFormat)}`,
  });

  try {
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);
    if (mediaBuffer.length > MAX_CONVERT_INPUT_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran file terlalu besar untuk dikonversi (maksimal 20 MB).' },
        { quoted: msg }
      );
      return { sent: false };
    }

    const baseName = stripSingleExtension(outputName || mediaInfo.fileName || 'file');
    const { convertFileBuffer } = await loadConverterModule();

    const result = await convertFileBuffer(mediaBuffer, {
      sourceExt: mediaInfo.ext,
      targetExt: targetFormat,
      baseName,
    });

    await sock.sendMessage(
      chatJid,
      {
        document: result.buffer,
        fileName: result.fileName,
        mimetype: result.mimetype,
        caption: result.summary,
      },
      { quoted: msg }
    );

    console.log(`[CONVERT] Sukses | ${mediaInfo.ext} -> ${result.ext} | file=${result.fileName} | size=${result.buffer.length}B`);
    return { sent: true, summary: result.summary, fileName: result.fileName };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9b2. Mengganti nama file tanpa mengubah isi ataupun format/ekstensi aslinya.
 */
async function handleRenameCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  rawNewName,
  { waitingReply = '', userMessage = '', senderName = '' } = {}
) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai Ganti Nama File (format tetap sama):\n' +
          '1. Kirim atau reply file apa saja dengan /rename <nama baru> (misal /rename pembayaran atau /rename kipas.pdf)\n' +
          '2. Atau langsung chat sambil kirim/reply file: ubah nama file ini jadi pembayaran.zip.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const trimmedNewName = String(rawNewName || '').trim();
  if (!trimmedNewName) {
    await sock.sendMessage(
      chatJid,
      {
        text: 'Sebutkan nama file barunya ya, misalnya /rename pembayaran atau /rename kipas. Format file asli tidak akan berubah.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;
  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file terlalu besar untuk diproses (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: 'mengganti nama file',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.fileName || 'file',
    detail: `menjadi ${trimmedNewName}`,
  });

  try {
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);
    if (mediaBuffer.length > MAX_CONVERT_INPUT_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran file terlalu besar untuk diproses (maksimal 20 MB).' },
        { quoted: msg }
      );
      return { sent: false };
    }

    const origExt = normalizeExt(mediaInfo.ext || mediaInfo.inputExt);
    const newFileName = buildRenamedFileName(trimmedNewName, origExt, mediaInfo.fileName);
    const mimetype = mediaInfo.mimetype || MIME_MAP[origExt] || 'application/octet-stream';
    const formatNote = origExt ? ` (format .${origExt} tetap sama)` : '';
    const summary = `Berhasil mengubah nama file: ${mediaInfo.fileName} -> ${newFileName}${formatNote}`;

    await sock.sendMessage(
      chatJid,
      {
        document: mediaBuffer,
        fileName: newFileName,
        mimetype,
        caption: summary,
      },
      { quoted: msg }
    );

    console.log(`[RENAME] Sukses | ${mediaInfo.fileName} -> ${newFileName} | size=${mediaBuffer.length}B`);
    return { sent: true, summary, fileName: newFileName };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9c. Menangani ekstraksi arsip (/extract, /ekstrak, /unzip) menjadi folder bernama sama.
 */
async function handleExtractCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  { waitingReply = '', userMessage = '', senderName = '' } = {}
) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Kirim atau reply file arsip (.zip, .tar, .gz, .tar.gz, .7z, .rar) dengan /extract atau /unzip, atau langsung minta ekstrak file zip ini.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;
  if (!mediaInfo.isArchive) {
    await sock.sendMessage(
      chatJid,
      {
        text: `File ${mediaInfo.fileName} bukan file arsip yang didukung (.zip, .tar, .gz, .tar.gz, .7z, .rar).`,
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file arsip terlalu besar (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: 'mengekstrak arsip',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.fileName || 'arsip',
  });

  try {
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);
    if (mediaBuffer.length > MAX_CONVERT_INPUT_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran file arsip terlalu besar (maksimal 20 MB).' },
        { quoted: msg }
      );
      return { sent: false };
    }

    const { extractArchiveBuffer } = await loadConverterModule();
    const extracted = await extractArchiveBuffer(mediaBuffer, {
      sourceExt: mediaInfo.ext,
      archiveName: mediaInfo.fileName,
    });

    const extraNotes = [];
    if (extracted.skippedOversizedCount > 0) {
      extraNotes.push(`${extracted.skippedOversizedCount} file > 15 MB dilewati`);
    }
    if (extracted.truncatedCount > 0) {
      extraNotes.push(`${extracted.truncatedCount} file tambahan tidak dikirim karena batas 15 file per pesan`);
    }
    const extraLine = extraNotes.length > 0 ? `\n\nCatatan: ${extraNotes.join('; ')}.` : '';

    await sock.sendMessage(
      chatJid,
      {
        text:
          `Berhasil diekstrak ke folder ${extracted.folderName}/ (${extracted.totalFiles} file)\n\n` +
          `${extracted.treeText}${extraLine}`,
      },
      { quoted: msg }
    );

    for (let i = 0; i < extracted.files.length; i++) {
      const item = extracted.files[i];
      await sock.sendMessage(chatJid, {
        document: item.buffer,
        fileName: item.fileName,
        mimetype: item.mimetype,
        caption: item.folderRelativePath,
      });
      if (i + 1 < extracted.files.length) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    console.log(
      `[EXTRACT] Sukses | archive=${mediaInfo.fileName} -> folder=${extracted.folderName}/ (${extracted.files.length}/${extracted.totalFiles} dikirim)`
    );
    return {
      sent: true,
      summary: `Mengekstrak ${mediaInfo.fileName} ke folder ${extracted.folderName}/ (${extracted.totalFiles} file)`,
    };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9d. Menangani kompresi ukuran file/video/gambar/audio/PDF/Office (/compress, /kompres).
 */
async function handleCompressCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  {
    level = 'medium',
    targetSizeKb = null,
    outputName = '',
    waitingReply = '',
    userMessage = '',
    senderName = '',
  } = {}
) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai Kompres File/Media:\n' +
          '1. Kirim atau reply gambar, video, audio, PDF, atau dokumen pakai /compress (opsional: ringan/sedang/ekstrem atau 200kb/2mb)\n' +
          '2. Atau langsung chat: kompres video ini biar lebih ringan / kompres foto ini jadi 200kb.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;
  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file input terlalu besar untuk diproses (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: 'mengompres file',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.fileName || mediaInfo.kind || 'file',
    detail: targetSizeKb ? `target sekitar ${targetSizeKb} KB` : `level ${level}`,
  });

  try {
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);
    if (mediaBuffer.length > MAX_CONVERT_INPUT_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran file input terlalu besar untuk diproses (maksimal 20 MB).' },
        { quoted: msg }
      );
      return { sent: false };
    }

    const baseName = stripSingleExtension(outputName || mediaInfo.fileName || 'file');
    const { compressFileBuffer } = await loadCompressorModule();
    const result = await compressFileBuffer(mediaBuffer, {
      sourceExt: mediaInfo.ext || mediaInfo.inputExt,
      baseName,
      level,
      targetSizeKb,
    });

    await sock.sendMessage(
      chatJid,
      {
        document: result.buffer,
        fileName: result.fileName,
        mimetype: result.mimetype,
        caption: result.summary,
      },
      { quoted: msg }
    );

    console.log(
      `[COMPRESS] Sukses | ${result.originalSize}B -> ${result.compressedSize}B (-${result.savedPercent}%) | file=${result.fileName}`
    );
    return { sent: true, summary: result.summary, fileName: result.fileName };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9e. Menangani peningkatan resolusi & kejernihan gambar (/upscale, /enhance, /hd).
 */
async function handleUpscaleCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  {
    scale = 2,
    mode = 'auto',
    outputName = '',
    waitingReply = '',
    userMessage = '',
    senderName = '',
  } = {}
) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai Enhance Upscaler:\n' +
          '1. Kirim atau reply gambar/foto pakai /upscale (2x, 3x, 4x + opsional mode foto/anime/tajam)\n' +
          '2. Atau langsung chat sambil kirim/reply foto, misal: upscale 4x foto ini jadi HD.\n\n' +
          'Hasil dikirim sebagai dokumen agar ketajaman HD-nya tidak dikompres WhatsApp.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;
  if (!mediaInfo.canUpscale) {
    await sock.sendMessage(
      chatJid,
      { text: 'Enhance/Upscale hanya dapat digunakan untuk gambar atau foto (.jpg, .png, .webp, dll.).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran gambar input terlalu besar (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: 'memperjelas dan upscale foto',
    userMessage,
    senderName,
    mediaDesc: mediaInfo.fileName || 'foto',
    detail: `${scale}x mode ${mode}`,
  });

  try {
    const mediaBuffer = await downloadMediaWithRetry(sock, targetDownloadMsg, 2);
    if (mediaBuffer.length > MAX_CONVERT_INPUT_BYTES) {
      await sock.sendMessage(
        chatJid,
        { text: 'Ukuran gambar input terlalu besar (maksimal 20 MB).' },
        { quoted: msg }
      );
      return { sent: false };
    }

    const baseName = stripSingleExtension(outputName || mediaInfo.fileName || 'image');
    const { enhanceAndUpscaleImage } = await loadUpscalerModule();
    const result = await enhanceAndUpscaleImage(mediaBuffer, {
      sourceExt: mediaInfo.ext || mediaInfo.inputExt,
      baseName,
      scale,
      mode,
    });

    await sock.sendMessage(
      chatJid,
      {
        document: result.buffer,
        fileName: result.fileName,
        mimetype: result.mimetype,
        caption: result.summary,
      },
      { quoted: msg }
    );

    console.log(
      `[UPSCALE] Sukses | ${result.originalWidth}x${result.originalHeight} -> ${result.width}x${result.height} | file=${result.fileName}`
    );
    return { sent: true, summary: result.summary, fileName: result.fileName };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9e2. Menangani pencarian gambar atau meme asli di internet lalu mengonversi sesuai format yang diminta.
 */
async function handleSearchImageCommand(
  sock,
  msg,
  chatJid,
  {
    query = '',
    altQuery = '',
    visualDetail = '',
    requiredText = '',
    preferGif = false,
    nextResult = false,
    outputFormat = 'image',
    outputName = '',
    waitingReply = '',
    userMessage = '',
    senderName = '',
  } = {}
) {
  const cached = nextResult ? getRecentImageSearch(chatJid) : null;
  if (nextResult && !cached && !String(query || '').trim()) {
    await sock.sendMessage(
      chatJid,
      { text: 'Belum ada pencarian gambar sebelumnya di obrolan ini. Sebutkan gambar atau meme yang mau dicari dulu ya.' },
      { quoted: msg }
    );
    return { sent: false };
  }

  const resolvedQuery = String((nextResult && cached?.query) || query || '').trim();
  if (!resolvedQuery) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai Pencarian Gambar & Meme:\n' +
          '1. Langsung chat apa saja, misal: carikan meme spongebob "maju lo jawa" terus jadikan stiker\n' +
          '2. Atau pakai perintah /meme <deskripsi>, /gif <deskripsi>, atau /cari <deskripsi> (bisa tambah jadi stiker / jadi png / ke pdf).',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const resolvedAltQuery = String((nextResult && cached?.altQuery) || altQuery || '').trim();
  const resolvedDetail = String((nextResult && cached?.visualDetail) || visualDetail || resolvedQuery).trim();
  const resolvedRequiredText = String((nextResult && cached?.requiredText) || requiredText || '').trim();
  const resolvedPreferGif =
    nextResult && cached ? Boolean(cached.preferGif || preferGif) : Boolean(preferGif);
  const rawOutFormat =
    nextResult && cached && (!outputFormat || outputFormat === 'image')
      ? cached.outputFormat || 'image'
      : outputFormat;
  const resolvedOutName = String(outputName || (nextResult && cached?.outputName) || '').trim();

  const {
    searchAndDownloadWebImage,
    downloadValidatedImage,
    buildSearchBaseName,
    normalizeOutputFormat,
  } = await loadImageSearchModule();
  const normalizedFormat = normalizeOutputFormat(rawOutFormat);

  await sock.sendPresenceUpdate('composing', chatJid);
  await sendProcessingAck(sock, msg, chatJid, {
    waitingReply,
    action: resolvedPreferGif ? 'mencari meme GIF di internet' : 'mencari gambar di internet',
    userMessage,
    senderName,
    mediaDesc: resolvedQuery,
    detail: normalizedFormat !== 'image' ? `output ${normalizedFormat}` : '',
  });

  try {
    const usedUrls = new Set(cached?.usedUrls || []);
    let found = null;
    let candidatePool = cached?.candidates || [];

    if (nextResult && cached && candidatePool.length > 0) {
      try {
        found = await downloadValidatedImage(
          candidatePool,
          {
            matchedIndices: candidatePool.map((_, i) => i),
            fallbackIndices: [],
            hasStrictMatch: Boolean(cached.lastStrict),
          },
          { excludeUrls: [...usedUrls] }
        );
      } catch {
        found = null;
      }
    }

    if (!found) {
      found = await searchAndDownloadWebImage({
        query: resolvedQuery,
        altQuery: resolvedAltQuery,
        visualDetail: resolvedDetail,
        requiredText: resolvedRequiredText,
        preferGif: resolvedPreferGif,
        excludeUrls: [...usedUrls],
      });
      if (Array.isArray(found.candidates) && found.candidates.length > 0) {
        candidatePool = found.candidates;
      }
    }

    if (found.url) usedUrls.add(found.url);
    if (found.primaryUrl) usedUrls.add(found.primaryUrl);
    if (found.thumbnailUrl) usedUrls.add(found.thumbnailUrl);

    setRecentImageSearch(chatJid, {
      query: resolvedQuery,
      altQuery: resolvedAltQuery,
      visualDetail: resolvedDetail,
      requiredText: resolvedRequiredText,
      preferGif: resolvedPreferGif,
      outputFormat: normalizedFormat,
      outputName: resolvedOutName,
      candidates: candidatePool,
      usedUrls: [...usedUrls],
      lastStrict: Boolean(found.matchedStrictly),
    });

    const mismatchNote =
      resolvedRequiredText && !found.matchedStrictly
        ? `Ini yang paling mendekati, belum nemu yang persis bertuliskan "${resolvedRequiredText}". Bilang aja kalau mau cari yang lain.`
        : '';

    const baseName = stripSingleExtension(resolvedOutName || buildSearchBaseName(resolvedQuery));

    if (normalizedFormat === 'sticker') {
      const { createWhatsAppSticker } = await loadStickerModule();
      const stRes = await createWhatsAppSticker(found.buffer, {
        isAnimated: found.isAnimated,
        inputExt: found.ext,
        withSound: false,
      });
      await sock.sendMessage(
        chatJid,
        {
          sticker: stRes.stickerBuffer,
          ...(stRes.isAnimated ? { isAnimated: true } : {}),
        },
        { quoted: msg }
      );
      if (mismatchNote) {
        await sock.sendMessage(chatJid, { text: mismatchNote }, { quoted: msg });
      }
      const summary = `Mencari "${resolvedQuery}" lalu mengirimkannya sebagai stiker`;
      console.log(
        `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | strict=${found.matchedStrictly} | out=sticker (${stRes.stickerBuffer.length}B)`
      );
      return { sent: true, summary, outputFormat: 'sticker' };
    }

    if (normalizedFormat === 'hd') {
      const { enhanceAndUpscaleImage } = await loadUpscalerModule();
      const upRes = await enhanceAndUpscaleImage(found.buffer, {
        sourceExt: found.ext,
        baseName,
        scale: 2,
        mode: 'auto',
      });
      await sock.sendMessage(
        chatJid,
        {
          document: upRes.buffer,
          fileName: upRes.fileName,
          mimetype: upRes.mimetype,
          caption: mismatchNote || upRes.summary,
        },
        { quoted: msg }
      );
      console.log(
        `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | strict=${found.matchedStrictly} | out=hd file=${upRes.fileName}`
      );
      return { sent: true, summary: upRes.summary, outputFormat: 'hd' };
    }

    if (normalizedFormat === 'image') {
      if (found.isAnimated) {
        try {
          const { convertFileBuffer } = await loadConverterModule();
          const mp4Conv = await convertFileBuffer(found.buffer, {
            sourceExt: found.ext,
            targetExt: 'mp4',
            baseName,
          });
          await sock.sendMessage(
            chatJid,
            {
              video: mp4Conv.buffer,
              gifPlayback: true,
              ...(mismatchNote ? { caption: mismatchNote } : {}),
            },
            { quoted: msg }
          );
          const summary = `Mencari dan mengirim GIF "${resolvedQuery}"`;
          console.log(
            `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | out=gif-playback`
          );
          return { sent: true, summary, outputFormat: 'image' };
        } catch {
          // Fallback kirim sebagai gambar bila konversi ke MP4 gifPlayback gagal
        }
      }

      let imgBuffer = found.buffer;
      let imgMime = found.mimetype;
      if (found.ext === 'webp' || found.ext === 'tiff') {
        const { convertFileBuffer } = await loadConverterModule();
        const conv = await convertFileBuffer(found.buffer, {
          sourceExt: found.ext,
          targetExt: 'png',
          baseName,
        });
        imgBuffer = conv.buffer;
        imgMime = conv.mimetype;
      }
      await sock.sendMessage(
        chatJid,
        {
          image: imgBuffer,
          mimetype: imgMime,
          ...(mismatchNote ? { caption: mismatchNote } : {}),
        },
        { quoted: msg }
      );
      const summary = `Mencari dan mengirim gambar "${resolvedQuery}" (${found.width}x${found.height})`;
      console.log(
        `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | strict=${found.matchedStrictly} | out=image (${found.width}x${found.height})`
      );
      return { sent: true, summary, outputFormat: 'image' };
    }

    // Format dokumen spesifik: png, jpg, webp, pdf, ico, bmp, tiff, gif
    if (found.ext === normalizedFormat) {
      const fileName = `${baseName}.${normalizedFormat}`;
      const mimetype = MIME_MAP[normalizedFormat] || found.mimetype;
      await sock.sendMessage(
        chatJid,
        {
          document: found.buffer,
          fileName,
          mimetype,
          ...(mismatchNote ? { caption: mismatchNote } : {}),
        },
        { quoted: msg }
      );
      const summary = `Mencari "${resolvedQuery}" dan mengirim file ${fileName}`;
      console.log(
        `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | strict=${found.matchedStrictly} | out=${normalizedFormat} file=${fileName}`
      );
      return { sent: true, summary, outputFormat: normalizedFormat };
    }

    const { convertFileBuffer } = await loadConverterModule();
    const conv = await convertFileBuffer(found.buffer, {
      sourceExt: found.ext,
      targetExt: normalizedFormat,
      baseName,
    });
    await sock.sendMessage(
      chatJid,
      {
        document: conv.buffer,
        fileName: conv.fileName,
        mimetype: conv.mimetype,
        ...(mismatchNote ? { caption: mismatchNote } : {}),
      },
      { quoted: msg }
    );
    const summary = `Mencari "${resolvedQuery}" dan mengonversi ke ${conv.fileName}`;
    console.log(
      `[IMG-SEARCH] Sukses | query="${resolvedQuery}" | provider=${found.provider} | strict=${found.matchedStrictly} | out=${normalizedFormat} file=${conv.fileName}`
    );
    return { sent: true, summary, outputFormat: normalizedFormat };
  } catch (err) {
    if (err instanceof ConversionError) {
      await sock.sendMessage(chatJid, { text: err.userMessage }, { quoted: msg });
      return { sent: false, errorMessage: err.userMessage };
    }
    throw err;
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * 9f. Menangani pengelolaan catatan pribadi per pengguna (terisolasi ketat lewat senderUserId).
 */
async function handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, noteCmd) {
  await sock.sendPresenceUpdate('composing', chatJid);
  try {
    let activeCmd = noteCmd;
    if (activeCmd.action === 'add_or_list') {
      const replyText = String(activeCmd.quotedText || '').trim();
      activeCmd = replyText
        ? { ...activeCmd, action: 'add', title: '', content: replyText }
        : { ...activeCmd, action: 'list', query: '' };
    }

    if (activeCmd.action === 'list') {
      const notes = await listUserNotes(senderUserId, { query: activeCmd.query || '' });
      const reply = formatNotesList(notes, senderName, activeCmd.query || '');
      await sock.sendMessage(chatJid, { text: reply }, { quoted: msg });
      return;
    }

    if (activeCmd.action === 'add') {
      const saved = await createUserNote(senderUserId, {
        userName: senderName,
        title: activeCmd.title || '',
        content: activeCmd.content,
      });
      const titleTag = saved.title ? ` ${saved.title} -` : '';
      await sock.sendMessage(
        chatJid,
        {
          text:
            `Catatan tersimpan (#${saved.noteNumber}):${titleTag} ${saved.content}\n\n` +
            'Ketik catatan atau /catatan kalau mau lihat semua catatanmu.',
        },
        { quoted: msg }
      );
      return;
    }

    if (activeCmd.action === 'update') {
      const updated = await updateUserNote(senderUserId, activeCmd.noteNumber, {
        title: activeCmd.title,
        content: activeCmd.content,
      });
      if (!updated) {
        await sock.sendMessage(
          chatJid,
          { text: `Catatan #${activeCmd.noteNumber} tidak ditemukan.` },
          { quoted: msg }
        );
        return;
      }
      await sock.sendMessage(
        chatJid,
        { text: `Catatan #${updated.noteNumber} diperbarui: ${updated.content}` },
        { quoted: msg }
      );
      return;
    }

    if (activeCmd.action === 'delete') {
      const deleted = await deleteUserNote(senderUserId, activeCmd.noteNumber);
      if (!deleted) {
        await sock.sendMessage(
          chatJid,
          { text: `Catatan #${activeCmd.noteNumber} tidak ditemukan.` },
          { quoted: msg }
        );
        return;
      }
      await sock.sendMessage(
        chatJid,
        { text: `Catatan #${deleted.noteNumber} ("${deleted.content}") dihapus.` },
        { quoted: msg }
      );
      return;
    }

    if (activeCmd.action === 'clear') {
      const count = await clearUserNotes(senderUserId);
      await sock.sendMessage(
        chatJid,
        { text: `Berhasil menghapus ${count} catatan pribadimu.` },
        { quoted: msg }
      );
    }
  } finally {
    await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
  }
}

/**
 * Dispatcher tunggal untuk seluruh perintah utilitas (stiker, convert, ekstrak, kompres, upscale, catatan).
 */
async function tryHandleUtilityCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  text,
  { isGroup, senderName, senderUserId, allowPlainNoteKeywords = false, quotedSummary = '' }
) {
  const noteCmd = parseNoteCommand(text, { allowPlainKeywords: allowPlainNoteKeywords });
  if (noteCmd.isCommand) {
    console.log(`[NOTES] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} (${senderUserId}) | action=${noteCmd.action}`);
    await handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, {
      ...noteCmd,
      quotedText: quotedSummary,
    });
    return true;
  }

  const stickerCmd = parseStickerCommand(text);
  if (stickerCmd.isCommand) {
    console.log(`[STICKER] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleStickerCommand(sock, msg, mediaTarget, chatJid, {
      withSound: stickerCmd.withSound,
      explicitSoundRequest: stickerCmd.explicitSoundRequest,
      startSeconds: stickerCmd.startSeconds,
      durationSeconds: stickerCmd.durationSeconds,
      userMessage: text,
      senderName,
    });
    return true;
  }

  const convertCmd = parseConvertCommand(text);
  if (convertCmd.isFormatsHelp) {
    await sock.sendMessage(chatJid, { text: getSupportedFormatsSummary() }, { quoted: msg });
    return true;
  }
  if (convertCmd.isCommand) {
    console.log(`[CONVERT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleConvertCommand(sock, msg, mediaTarget, chatJid, convertCmd.targetFormat, convertCmd.outputName, {
      userMessage: text,
      senderName,
    });
    return true;
  }

  const renameCmd = parseRenameCommand(text);
  if (renameCmd.isCommand) {
    console.log(`[RENAME] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleRenameCommand(sock, msg, mediaTarget, chatJid, renameCmd.newName, {
      userMessage: text,
      senderName,
    });
    return true;
  }

  if (parseExtractCommand(text)) {
    console.log(`[EXTRACT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleExtractCommand(sock, msg, mediaTarget, chatJid, {
      userMessage: text,
      senderName,
    });
    return true;
  }

  const compressCmd = parseCompressCommand(text);
  if (compressCmd.isCommand) {
    console.log(`[COMPRESS] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleCompressCommand(sock, msg, mediaTarget, chatJid, {
      level: compressCmd.level,
      targetSizeKb: compressCmd.targetSizeKb,
      userMessage: text,
      senderName,
    });
    return true;
  }

  const upscaleCmd = parseUpscaleCommand(text);
  if (upscaleCmd.isCommand) {
    console.log(`[UPSCALE] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleUpscaleCommand(sock, msg, mediaTarget, chatJid, {
      scale: upscaleCmd.scale,
      mode: upscaleCmd.mode,
      userMessage: text,
      senderName,
    });
    return true;
  }

  const searchCmd = parseImageSearchCommand(text);
  if (searchCmd.isCommand) {
    console.log(`[IMG-SEARCH] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${text}`);
    await handleSearchImageCommand(sock, msg, chatJid, {
      query: searchCmd.query,
      visualDetail: searchCmd.query,
      preferGif: searchCmd.preferGif,
      outputFormat: searchCmd.outputFormat,
      userMessage: text,
      senderName,
    });
    return true;
  }

  return false;
}

/**
 * 10. Mengecek apakah pesan di dalam grup memicu bot:
 *     - Prefix /ai
 *     - Teks @bot atau @BotPromeks
 *     - Mention resmi WhatsApp (baik nomor 628xxx maupun @lid)
 *     - Reply langsung ke pesan yang dikirim oleh bot
 */
function parseGroupTrigger(rawText, contextInfo, sock) {
  const botIds = getBotIdentifiers(sock);
  const mentionedJids = contextInfo.mentionedJid || [];
  const quotedParticipant = normalizeJidUser(contextInfo.participant);

  const hasPrefixAi = /^\/ai(\s|$)/i.test(rawText);
  const hasTextMentionBot = /(^|\s)@(bot|botpromeks)(\b|$)/i.test(rawText);

  const matchedMentionIds = mentionedJids
    .map((jid) => normalizeJidUser(jid))
    .filter((id) => id && botIds.includes(id));

  const hasNativeMention = matchedMentionIds.length > 0;
  const isReplyingToBot = Boolean(quotedParticipant && botIds.includes(quotedParticipant));

  const isTriggered = hasPrefixAi || hasTextMentionBot || hasNativeMention || isReplyingToBot;

  if (!isTriggered) {
    return { triggered: false, cleanPrompt: '', botIds, mentionedJids };
  }

  // Bersihkan prefix /ai, @bot, @BotPromeks, serta tag angka @nomor / @lid milik bot
  let cleanPrompt = rawText
    .replace(/^\/ai\b/i, '')
    .replace(/@(bot|botpromeks)\b/gi, '');

  for (const id of new Set([...botIds, ...matchedMentionIds])) {
    cleanPrompt = cleanPrompt.replace(new RegExp(`@${id}\\b`, 'g'), '');
  }

  return {
    triggered: true,
    cleanPrompt: cleanPrompt.trim(),
    botIds,
    mentionedJids,
  };
}

/**
 * 11. Fungsi Utama untuk Menjalankan Koneksi WhatsApp Baileys
 */
async function startWhatsAppBot() {
  botStatus.whatsapp = 'connecting';

  let { state, saveCreds, clearSession } = await useTiDBAuthState(SESSION_ID);

  // Bersihkan sisa sesi pairing yang belum tuntas di TiDB agar Baileys tidak terjebak loop 408
  if (
    !state.creds.account &&
    (state.creds.me || state.creds.pairingCode || state.creds.registered)
  ) {
    console.log(
      '[PAIRING] Menemukan sesi belum selesai/kedaluwarsa di TiDB. Membersihkan sesi untuk pairing baru...'
    );
    await clearSession();
    ({ state, saveCreds, clearSession } = await useTiDBAuthState(SESSION_ID));
  }

  const { version } = await fetchLatestBaileysVersion();
  console.log(`[WA] Menggunakan protokol Baileys WA Web versi: ${version.join('.')}`);

  if (activeSock) {
    try {
      activeSock.end(undefined);
    } catch {}
  }

  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    logger: baileysLogger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    fetchAgent: ipv4HttpsAgent,
  });
  activeSock = sock;

  sock.ev.on('creds.update', saveCreds);

  let pairingCodeRequested = false;
  let hasOpened = false;

  // Pantau status koneksi WhatsApp dan tangani permintaan Pairing Code saat event qr siap
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr, isNewLogin } = update;

    if (isNewLogin) {
      console.log('[PAIRING] Perangkat berhasil ditautkan! Menyambungkan ulang sesi...');
    }

    if (qr && !pairingCodeRequested && !state.creds.account) {
      pairingCodeRequested = true;

      if (!BOT_PHONE_NUMBER) {
        console.error(
          '[PAIRING] ERROR: BOT_PHONE_NUMBER belum diisi di Environment Variables! Contoh: 6281234567890'
        );
      } else {
        console.log(`[PAIRING] Menyiapkan Pairing Code 8 digit untuk nomor ${BOT_PHONE_NUMBER}...`);
        try {
          const code = await sock.requestPairingCode(BOT_PHONE_NUMBER);
          const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;

          console.log('\n======================================================');
          console.log('  KODE PAIRING WHATSAPP (8 DIGIT):', formattedCode);
          console.log('  Buka WhatsApp di HP Tumbal -> Perangkat Tertaut');
          console.log('  -> Tautkan Perangkat -> Tautkan dengan nomor telepon');
          console.log('  Segera masukkan kode ini dalam ±2 menit sebelum kedaluwarsa.');
          console.log('======================================================\n');
          botStatus.whatsapp = 'awaiting_pairing';
        } catch (err) {
          const errStatus = err?.output?.statusCode;
          console.error(
            `[PAIRING] Gagal meminta Pairing Code${errStatus ? ` (status ${errStatus})` : ''}:`,
            err?.message || err
          );
        }
      }
    }

    if (connection === 'open') {
      hasOpened = true;
      botStatus.whatsapp = 'connected';
      botStatus.lastConnectedAt = new Date().toISOString();
      const ownerStatus =
        OWNER_PHONE_NUMBERS.length > 0 || OWNER_LIDS.length > 0
          ? `aktif (${OWNER_PHONE_NUMBERS.length} nomor${OWNER_LIDS.length ? `, ${OWNER_LIDS.length} LID` : ''})`
          : 'belum diatur (semua DM diblokir)';
      console.log(
        `[WA] Terhubung sukses! ID: ${sock.user?.id} | LID: ${sock.user?.lid || '-'} | BotIDs: [${getBotIdentifiers(sock).join(', ')}] | OwnerDM: ${ownerStatus}`
      );
    }

    if (connection === 'close') {
      if (isShuttingDown) return;

      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || '-';
      const isLoggedOut =
        statusCode === DisconnectReason.loggedOut ||
        statusCode === DisconnectReason.badSession;
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;
      const isUnpairedFailure = !hasOpened && !state.creds.account && !isRestartRequired;

      console.warn(
        `[WA] Koneksi terputus (kode: ${statusCode}, alasan: ${reasonMsg}). LoggedOut: ${isLoggedOut}`
      );

      if (isLoggedOut || isUnpairedFailure) {
        botStatus.whatsapp = isLoggedOut ? 'logged_out' : 'disconnected';
        console.log(
          isLoggedOut
            ? '[WA] Sesi dicabut oleh WhatsApp. Membersihkan sesi di TiDB untuk pairing baru...'
            : '[PAIRING] Pairing belum selesai atau kedaluwarsa. Membersihkan sesi di TiDB agar kode baru dibuat...'
        );
        await clearSession();
        scheduleReconnect(5000);
      } else {
        botStatus.whatsapp = 'disconnected';
        const delayMs = isRestartRequired ? 2000 : 5000;
        console.log(`[WA] Mencoba menyambungkan ulang dalam ${delayMs / 1000} detik...`);
        scheduleReconnect(delayMs);
      }
    }
  });

  // Tangani setiap pesan baru yang masuk (DM Pribadi maupun Grup)
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.fromMe) continue; // Abaikan pesan yang dikirim oleh nomor bot sendiri

        const chatJid = msg.key.remoteJid;
        if (!chatJid || chatJid === 'status@broadcast') continue;

        // Abaikan pesan lama (> 2 menit sebelum bot menyala)
        const msgTimestamp = Number(msg.messageTimestamp || 0);
        if (msgTimestamp > 0 && msgTimestamp < botStartTimestampSec - 120) {
          continue;
        }

        const isGroup = chatJid.endsWith('@g.us');
        const senderName = msg.pushName || 'Pengguna';

        // Batasi seluruh fitur DM pribadi hanya untuk Owner (sebelum mengindeks pesan apa pun)
        if (!isGroup) {
          const allowed = await isOwnerDm(sock, msg, chatJid);
          if (!allowed) {
            console.log(
              `[DM-BLOCK] Mengabaikan DM non-owner | jid=${chatJid} | alt=${msg.key.remoteJidAlt || '-'} | nama=${senderName}`
            );
            continue;
          }
        }

        const unwrapped = unwrapMessage(msg.message);
        const rawText = extractMessageText(unwrapped);
        const contextInfo = extractContextInfo(unwrapped);

        // Indeks setiap pesan (termasuk pesan grup tanpa trigger) untuk menyambungkan rantai reply multi-level
        const indexText = summarizeMessageForReplyIndex(unwrapped);
        const quotedMsgId = contextInfo.stanzaId ? String(contextInfo.stanzaId) : null;
        const senderJid = isGroup ? (msg.key.participant || '') : chatJid;
        const quotedSummary = contextInfo.quotedMessage
          ? summarizeMessageForReplyIndex(unwrapMessage(contextInfo.quotedMessage))
          : '';
        const quotedSenderFallback = formatSenderFallbackName(contextInfo.participant, sock);

        const isPrivateNoteText =
          /(?:^|\s)\/(?:catatan|catat|note|hapuscatatan)(\s|$)/i.test(rawText) ||
          /^(?:catatan|lihat\s+catatan|catatan\s+saya)$/i.test(rawText) ||
          /^mau\s+(?:buat|bikin|tulis)\s+catatan\b/i.test(rawText);

        if (indexText && msg.key.id && !isPrivateNoteText) {
          await recordMessage({
            chatJid,
            msgId: msg.key.id,
            senderName,
            senderJid,
            text: indexText,
            quotedMsgId,
          }).catch(() => {});
        }

        if (quotedMsgId && quotedSummary && contextInfo.quotedMessage) {
          const existingParent = await getMessage(chatJid, quotedMsgId).catch(() => null);
          if (!existingParent) {
            await recordMessage({
              chatJid,
              msgId: quotedMsgId,
              senderName: quotedSenderFallback,
              senderJid: contextInfo.participant || '',
              text: quotedSummary,
              quotedMsgId: null,
            }).catch(() => {});
          }
        }

        if (!rawText) continue;

        const mediaTarget = resolveMediaTarget(msg, unwrapped, contextInfo, chatJid);
        const senderUserId = await resolveSenderUserId(sock, msg, chatJid, isGroup);

        // --- 1. Perintah Slash Langsung (aktif di DM Owner & Grup) ---
        if (
          await tryHandleUtilityCommand(sock, msg, mediaTarget, chatJid, rawText, {
            isGroup,
            senderName,
            senderUserId,
            allowPlainNoteKeywords: !isGroup,
            quotedSummary,
          })
        ) {
          continue;
        }

        // --- 2. Perintah Menu Bantuan (/menu atau /help) ---
        if (/^\/(menu|help)(\s|$)/i.test(rawText)) {
          await sock.sendMessage(
            chatJid,
            {
              text:
                'Fitur yang tersedia:\n' +
                '- Chat dan baca konteks reply (DM khusus Owner; di grup pakai /ai, tag bot, atau reply pesan bot)\n' +
                '- Catatan pribadi (terpisah per user): catatan, /catat <isi>, /catatan edit <no> <isi>, /catatan hapus <no>\n' +
                '- Stiker dan stiker bersuara (foto, GIF, video maks 30 detik): /sticker, /stikersuara 0-30, atau chat langsung\n' +
                '- Ubah format file: /convert <format> atau chat langsung (/formats untuk daftar format)\n' +
                '- Ganti nama file tanpa ubah format: /rename <nama baru>\n' +
                '- Ekstrak arsip (zip, tar, gz, 7z, rar): /extract\n' +
                '- Kompres ukuran file/media: /compress (ringan/sedang/ekstrem atau 200kb/2mb)\n' +
                '- Upscale / perjelas foto (2x-4x): /upscale\n' +
                '- Cari gambar/meme/GIF di internet: /meme <deskripsi>, /gif <deskripsi>, atau /cari <deskripsi> (bisa lanjut jadi stiker, png, pdf, dll)\n' +
                '- Reset memori obrolan: /reset',
            },
            { quoted: msg }
          );
          continue;
        }

        let promptText = rawText;

        // --- 3. Aturan Trigger Grup vs DM Pribadi ---
        if (isGroup) {
          const parsed = parseGroupTrigger(rawText, contextInfo, sock);
          if (!parsed.triggered) {
            if (rawText.includes('@') || parsed.mentionedJids.length > 0) {
              console.log(
                `[GRUP-DEBUG] Diabaikan | text="${rawText}" | mentioned=[${parsed.mentionedJids.join(', ')}] | botIds=[${parsed.botIds.join(', ')}]`
              );
            }
            continue;
          }

          promptText = parsed.cleanPrompt;

          // Dukung juga jika di grup seseorang mengetik "@BotPromeks /sticker" atau "@BotPromeks catatan"
          if (
            await tryHandleUtilityCommand(sock, msg, mediaTarget, chatJid, promptText, {
              isGroup,
              senderName,
              senderUserId,
              allowPlainNoteKeywords: true,
              quotedSummary,
            })
          ) {
            continue;
          }

          if (!promptText) {
            await sock.sendMessage(
              chatJid,
              { text: 'Ada yang bisa dibantu? Ketik /ai <pertanyaan> atau tag saya ya.' },
              { quoted: msg }
            );
            continue;
          }
        } else {
          // Jika di DM pribadi user mengetik '/ai ...', bersihkan prefix '/ai' agar rapi
          promptText = rawText.replace(/^\/ai\b/i, '').trim() || rawText;

          if (
            await tryHandleUtilityCommand(sock, msg, mediaTarget, chatJid, promptText, {
              isGroup,
              senderName,
              senderUserId,
              allowPlainNoteKeywords: true,
              quotedSummary,
            })
          ) {
            continue;
          }
        }

        // --- 4. Perintah Reset Memori Percakapan (/reset) ---
        if (/^\/?reset$/i.test(promptText)) {
          await clearChatMemory(chatJid);
          await sock.sendMessage(
            chatJid,
            { text: 'Memori obrolan ini sudah dibersihkan.' },
            { quoted: msg }
          );
          continue;
        }

        console.log(`[MSG] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} (${senderUserId}): ${promptText}`);

        await sock.sendPresenceUpdate('composing', chatJid);

        const [historyRows, userNotes, replyChain] = await Promise.all([
          getRecentMessages(chatJid),
          listUserNotes(senderUserId).catch((err) => {
            console.warn('[NOTES] Gagal memuat catatan user:', err.message);
            return [];
          }),
          quotedMsgId || contextInfo.quotedMessage
            ? resolveReplyChain(chatJid, {
                directQuotedMsgId: quotedMsgId || `inline:${msg.key.id}`,
                directQuotedSenderName: quotedSenderFallback,
                directQuotedSenderJid: contextInfo.participant || '',
                directQuotedText: quotedSummary,
              }).catch((err) => {
                console.warn('[REPLY-CHAIN] Gagal menelusuri rantai reply:', err.message);
                return [];
              })
            : Promise.resolve([]),
        ]);
        const mediaContext = mediaTarget
          ? {
              kind: mediaTarget.mediaInfo.kind,
              seconds: mediaTarget.mediaInfo.seconds,
              fileName: mediaTarget.mediaInfo.fileName,
              ext: mediaTarget.mediaInfo.ext,
              canMakeSticker: mediaTarget.mediaInfo.canMakeSticker,
              canUpscale: mediaTarget.mediaInfo.canUpscale,
              isArchive: mediaTarget.mediaInfo.isArchive,
              isQuoted: mediaTarget.isQuoted,
            }
          : null;

        const aiResult = await askGemini({
          historyRows,
          senderName,
          userMessage: promptText,
          isGroup,
          mediaContext,
          userNotes,
          replyChain,
        });

        let userTurnForMemory = promptText;
        if (replyChain.length > 0) {
          const direct = replyChain[replyChain.length - 1];
          const snippet = direct.text.length > 140 ? `${direct.text.slice(0, 140)}...` : direct.text;
          userTurnForMemory = `(membalas [${direct.senderName}]: "${snippet}") ${promptText}`;
        }

        if (aiResult.type === 'tool_call' && aiResult.toolName === 'save_note') {
          const content = String(aiResult.args?.content || '').trim();
          if (!content) {
            await sock.sendMessage(
              chatJid,
              { text: 'Silakan tulis isi catatan yang ingin kamu simpan ya!' },
              { quoted: msg }
            );
          } else {
            await handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, {
              action: 'add',
              title: aiResult.args?.title || '',
              content,
            });
            await saveMessage(chatJid, senderName, 'user', promptText);
            await saveMessage(chatJid, 'AI Bot', 'model', '[Menyimpan catatan pribadi]');
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'list_notes') {
          await handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, {
            action: 'list',
            query: aiResult.args?.query || '',
          });
          await saveMessage(chatJid, senderName, 'user', promptText);
          await saveMessage(chatJid, 'AI Bot', 'model', '[Mengirimkan catatan pribadi pengguna]');
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'update_note') {
          await handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, {
            action: 'update',
            noteNumber: aiResult.args?.note_number,
            title: aiResult.args?.title,
            content: aiResult.args?.content || '',
          });
          await saveMessage(chatJid, senderName, 'user', promptText);
          await saveMessage(chatJid, 'AI Bot', 'model', '[Memperbarui catatan pribadi]');
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'delete_note') {
          await handleNoteCommand(sock, msg, chatJid, senderUserId, senderName, {
            action: 'delete',
            noteNumber: aiResult.args?.note_number,
          });
          await saveMessage(chatJid, senderName, 'user', promptText);
          await saveMessage(chatJid, 'AI Bot', 'model', '[Menghapus catatan pribadi]');
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'create_sticker' && mediaTarget) {
          const wantSound = Boolean(aiResult.args?.with_sound);
          const startSec = Number(aiResult.args?.start_seconds || 0);
          const durSec = aiResult.args?.duration_seconds ?? null;
          console.log(
            `[AI-STICKER] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | kind=${mediaTarget.mediaInfo.kind} | withSound=${wantSound} | start=${startSec}s dur=${durSec ?? 'default'}s`
          );

          const result = await handleStickerCommand(sock, msg, mediaTarget, chatJid, {
            withSound: wantSound,
            explicitSoundRequest: wantSound,
            startSeconds: startSec,
            durationSeconds: durSec,
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });

          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(
              chatJid,
              'AI Bot',
              'model',
              result.hasSound ? '[Membuat dan mengirim stiker bersuara]' : '[Membuat dan mengirim stiker]'
            );
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'rename_file' && mediaTarget) {
          const newName = String(aiResult.args?.new_name || '');
          console.log(
            `[AI-RENAME] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | orig=${mediaTarget.mediaInfo.fileName} -> ${newName}`
          );

          const result = await handleRenameCommand(sock, msg, mediaTarget, chatJid, newName, {
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'convert_file' && mediaTarget) {
          const targetFmt = String(aiResult.args?.target_format || '');
          const outputName = String(aiResult.args?.output_name || '');
          console.log(
            `[AI-CONVERT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | src=${mediaTarget.mediaInfo.ext || mediaTarget.mediaInfo.kind} -> ${targetFmt}`
          );

          const result = await handleConvertCommand(sock, msg, mediaTarget, chatJid, targetFmt, outputName, {
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'extract_archive' && mediaTarget) {
          console.log(
            `[AI-EXTRACT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | archive=${mediaTarget.mediaInfo.fileName}`
          );
          const result = await handleExtractCommand(sock, msg, mediaTarget, chatJid, {
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'compress_file' && mediaTarget) {
          console.log(
            `[AI-COMPRESS] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | src=${mediaTarget.mediaInfo.ext || mediaTarget.mediaInfo.kind}`
          );
          const result = await handleCompressCommand(sock, msg, mediaTarget, chatJid, {
            level: aiResult.args?.level || 'medium',
            targetSizeKb: aiResult.args?.target_size_kb ?? null,
            outputName: aiResult.args?.output_name || '',
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'upscale_image' && mediaTarget) {
          console.log(
            `[AI-UPSCALE] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | scale=${aiResult.args?.scale}x mode=${aiResult.args?.mode}`
          );
          const result = await handleUpscaleCommand(sock, msg, mediaTarget, chatJid, {
            scale: aiResult.args?.scale || 2,
            mode: aiResult.args?.mode || 'auto',
            outputName: aiResult.args?.output_name || '',
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'search_image') {
          const q = String(aiResult.args?.search_query || '').trim() || promptText;
          const altQ = String(aiResult.args?.alt_query || '').trim();
          const reqText = String(aiResult.args?.required_text || '').trim();
          const detail = String(aiResult.args?.visual_detail || '').trim() || promptText;
          const preferGif = Boolean(aiResult.args?.prefer_gif);
          const nextResult = Boolean(aiResult.args?.next_result);
          const outFmt = String(aiResult.args?.output_format || 'image').trim();
          const outName = String(aiResult.args?.output_name || '').trim();
          console.log(
            `[AI-IMG-SEARCH] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | query="${q}" gif=${preferGif} next=${nextResult} fmt=${outFmt}`
          );
          const result = await handleSearchImageCommand(sock, msg, chatJid, {
            query: q,
            altQuery: altQ,
            visualDetail: detail,
            requiredText: reqText,
            preferGif,
            nextResult,
            outputFormat: outFmt,
            outputName: outName,
            waitingReply: aiResult.waitingReply || '',
            userMessage: promptText,
            senderName,
          });
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else {
          const replyText =
            aiResult.text || 'Maaf, belum bisa balas pesan barusan. Coba kirim ulang ya.';

          await saveMessage(chatJid, senderName, 'user', userTurnForMemory);
          await saveMessage(chatJid, 'AI Bot', 'model', replyText);

          const sentMsg = await sock.sendMessage(
            chatJid,
            { text: replyText },
            isGroup ? { quoted: msg } : undefined
          );
          if (sentMsg?.key?.id) {
            await recordMessage({
              chatJid,
              msgId: sentMsg.key.id,
              senderName: 'AI Bot',
              senderJid: sock.user?.id || '',
              text: replyText,
              quotedMsgId: msg.key.id || null,
            }).catch(() => {});
          }
        }

        await sock.sendPresenceUpdate('paused', chatJid);
      } catch (err) {
        console.error('[MSG] Gagal memproses pesan:', err);
        const chatJid = msg.key?.remoteJid;
        if (chatJid) {
          await sock
            .sendMessage(
              chatJid,
              { text: 'Maaf, barusan ada kendala saat memproses pesanmu. Coba kirim ulang sebentar lagi ya.' },
              { quoted: msg }
            )
            .catch(() => {});
        }
      }
    }
  });
}

/**
 * 12. Penutupan Aplikasi Secara Halus (Graceful Shutdown untuk SIGTERM / SIGINT)
 */
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[SYSTEM] Menerima sinyal ${signal}. Menutup koneksi dengan aman...`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const forceTimer = setTimeout(() => process.exit(0), 5000);
  forceTimer.unref();

  try {
    await new Promise((resolve) => {
      if (!healthServer) return resolve();
      healthServer.close(() => resolve());
    });
  } catch {}

  try {
    activeSock?.end?.(undefined);
  } catch {}

  try {
    await pool.end();
  } catch {}

  process.exit(0);
}

/**
 * 13. Titik Masuk Utama Aplikasi
 */
async function main() {
  const startRssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(`[SYSTEM] Startup RSS RAM: ${startRssMb} MB`);
  startHealthServer();
  await testDbConnection();
  await Promise.all([ensureNotesTable(), ensureReplyIndexTable()]);
  await startWhatsAppBot();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  console.error('[PROCESS] Unhandled Rejection:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[PROCESS] Uncaught Exception:', error);
});

main().catch((err) => {
  console.error('[FATAL] Gagal menjalankan aplikasi:', err);
  process.exit(1);
});