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

import { testDbConnection } from './db.js';
import { useTiDBAuthState } from './tidbAuthState.js';
import { getRecentMessages, saveMessage, clearChatMemory } from './memory.js';
import { askGemini } from './gemini.js';
import { createWhatsAppSticker } from './sticker.js';
import {
  ConversionError,
  extractExtFromFileName,
  convertFileBuffer,
  getSupportedFormatsSummary,
} from './converter.js';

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

// Logger silent untuk Baileys agar log server tetap bersih
const baileysLogger = pino({ level: 'silent' });

// Status global untuk ditampilkan di halaman health-check HTTP
const botStatus = {
  whatsapp: 'starting',
  startedAt: new Date().toISOString(),
  lastConnectedAt: null,
};

let reconnectTimer = null;
const botStartTimestampSec = Math.floor(Date.now() / 1000);

/**
 * Menjadwalkan koneksi ulang Baileys secara tunggal agar timer tidak bertumpuk.
 */
function scheduleReconnect(delayMs = 5000) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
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
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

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
 * 5. Mengambil angka ID bersih dari JID WhatsApp (format 628xxx:12@s.whatsapp.net maupun 12345:12@lid)
 */
function normalizeJidUser(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].trim();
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
    };
  }

  if (unwrapped.documentMessage) {
    const doc = unwrapped.documentMessage;
    const fileName = doc.fileName || 'file';
    const mime = (doc.mimetype || '').toLowerCase();
    const ext = extractExtFromFileName(fileName, mime);
    const fileLength = toByteLength(doc.fileLength);
    const isGif = mime.startsWith('image/gif') || ext === 'gif';
    const isImage = !isGif && (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp'].includes(ext));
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
 * Mem-parsing perintah konversi file (/convert <fmt>, /konversi <fmt>, /ubah <fmt>, /formats).
 */
function parseConvertCommand(text) {
  const trimmed = (text || '').trim();
  if (/^\/formats?(\s|$)/i.test(trimmed)) {
    return { isCommand: false, isFormatsHelp: true, targetFormat: '' };
  }

  const match = trimmed.match(/^\/(?:convert|konversi|ubah)(?:\s+(.+))?$/i);
  if (!match) {
    return { isCommand: false, isFormatsHelp: false, targetFormat: '' };
  }

  let arg = (match[1] || '').trim();
  arg = arg.replace(/^(?:ke|to|jadi|menjadi)\s+/i, '').trim();
  const firstToken = arg.split(/\s+/)[0] || '';
  const targetFormat = firstToken.toLowerCase().replace(/^\.+/, '');

  return { isCommand: true, isFormatsHelp: false, targetFormat };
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
 * 9. Menangani pembuatan stiker (dari perintah /sticker, /stikersuara, atau tool call AI)
 */
async function handleStickerCommand(
  sock,
  msg,
  mediaTarget,
  chatJid,
  { withSound = null, explicitSoundRequest = false, startSeconds = 0, durationSeconds = null } = {}
) {
  if (!mediaTarget || !mediaTarget.mediaInfo?.canMakeSticker) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai pembuat stiker:\n' +
          '1. Kirim atau *reply* gambar/GIF/video (maks 60 detik) dengan `/sticker`, `/stikersuara`, atau `/stikersuara 0-30`, *atau*\n' +
          '2. Langsung chat AI sambil kirim/reply video, misal: _"buatin stiker bersuara maksimal 30 detik"_ (durasi visual & suara sinkron hingga 30 detik).',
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

    // Konversi menjadi stiker WebP (+ audio Ogg Opus hingga 30 detik jika stiker bersuara)
    const {
      stickerBuffer,
      soundBuffer,
      isAnimated,
      durationSeconds: visualSec,
      audioDurationSeconds: audioSec,
      width: stickerWidth,
      fps: stickerFps,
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
    const qualityTag = isAnimated && stickerWidth ? `${stickerWidth}px@${stickerFps}fps` : 'static';
    console.log(
      `[STICKER] Terkirim | visual=${visualSec}s | audio=${audioSec}s | ${qualityTag} | webp=${stickerBuffer.length}B | sound=${soundBuffer ? soundBuffer.length : 0}B`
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
async function handleConvertCommand(sock, msg, mediaTarget, chatJid, targetFormat) {
  if (!mediaTarget) {
    await sock.sendMessage(
      chatJid,
      {
        text:
          'Cara pakai *File Converter*:\n' +
          '1. Kirim atau *reply* file/dokumen/media dengan `/convert <format>` (misal `/convert pdf` atau `/convert mp3`), *atau*\n' +
          '2. Chat biasa ke AI sambil kirim/reply file, misal _"ubah file ini jadi pdf"_.\n\n' +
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
          'Sebutkan format tujuannya ya, misalnya `/convert pdf`, `/convert mp3`, `/convert xlsx`, atau `/convert zip`.\n\n' +
          'Ketik `/formats` untuk melihat daftar format yang didukung.',
      },
      { quoted: msg }
    );
    return { sent: false };
  }

  const { mediaInfo, targetDownloadMsg } = mediaTarget;

  if (mediaInfo.fileLength > MAX_CONVERT_INPUT_BYTES) {
    await sock.sendMessage(
      chatJid,
      { text: 'Ukuran file terlalu besar untuk dikonversi (maksimal 20 MB).' },
      { quoted: msg }
    );
    return { sent: false };
  }

  await sock.sendPresenceUpdate('composing', chatJid);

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

    const baseName = (mediaInfo.fileName || 'file')
      .replace(/\.tar\.gz$/i, '')
      .replace(/\.[^.]+$/, '') || 'file';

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

    console.log(`[CONVERT] Sukses | ${mediaInfo.ext} -> ${result.ext} | size=${result.buffer.length}B`);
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

        const unwrapped = unwrapMessage(msg.message);
        const rawText = extractMessageText(unwrapped);
        if (!rawText) continue;

        const contextInfo = extractContextInfo(unwrapped);
        const isGroup = chatJid.endsWith('@g.us');
        const senderName = msg.pushName || 'Pengguna';

        // Batasi seluruh fitur DM pribadi hanya untuk Owner
        if (!isGroup) {
          const allowed = await isOwnerDm(sock, msg, chatJid);
          if (!allowed) {
            console.log(
              `[DM-BLOCK] Mengabaikan DM non-owner | jid=${chatJid} | alt=${msg.key.remoteJidAlt || '-'} | nama=${senderName}`
            );
            continue;
          }
        }

        const mediaTarget = resolveMediaTarget(msg, unwrapped, contextInfo, chatJid);

        // --- 1. Perintah Pembuat Stiker (/sticker, /stikersuara, /sticker mute) — aktif di DM (Owner) & Grup ---
        const directStickerCmd = parseStickerCommand(rawText);
        if (directStickerCmd.isCommand) {
          console.log(`[STICKER] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${rawText}`);
          await handleStickerCommand(sock, msg, mediaTarget, chatJid, {
            withSound: directStickerCmd.withSound,
            explicitSoundRequest: directStickerCmd.explicitSoundRequest,
            startSeconds: directStickerCmd.startSeconds,
            durationSeconds: directStickerCmd.durationSeconds,
          });
          continue;
        }

        // --- 1b. Perintah File Converter (/convert <format>, /konversi <format>, /formats) ---
        const directConvertCmd = parseConvertCommand(rawText);
        if (directConvertCmd.isFormatsHelp) {
          await sock.sendMessage(chatJid, { text: getSupportedFormatsSummary() }, { quoted: msg });
          continue;
        }
        if (directConvertCmd.isCommand) {
          console.log(`[CONVERT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} meminta ${rawText}`);
          await handleConvertCommand(sock, msg, mediaTarget, chatJid, directConvertCmd.targetFormat);
          continue;
        }

        // --- 2. Perintah Menu Bantuan (/menu atau /help) ---
        if (/^\/(menu|help)(\s|$)/i.test(rawText)) {
          await sock.sendMessage(
            chatJid,
            {
              text:
                '*Menu BotPromeks AI*\n\n' +
                '• *Chat AI (DM):* Langsung kirim pesan (khusus Owner)\n' +
                '• *Chat AI (Grup):* Pakai `/ai <pertanyaan>`, tag `@BotPromeks`, ketik `@bot`, atau *reply* pesan bot\n' +
                '• *Stiker & Stiker Bersuara:* Kirim/reply gambar, GIF, atau video (maks 60 detik) dengan `/sticker`, `/stikersuara 0-30`, atau chat biasa ke AI (durasi visual & suara sinkron hingga 30 detik)\n' +
                '• *File Converter:* Kirim/reply file lalu ketik `/convert <format>` (misal `/convert pdf`, `/convert mp3`) atau chat biasa ke AI (ketik `/formats` untuk daftar lengkap)\n' +
                '• *Hapus Memori:* Ketik `/reset` (atau `/ai reset` di grup)',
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

          // Dukung juga jika di grup seseorang mengetik "@BotPromeks /sticker" atau "@BotPromeks /convert ..."
          const groupStickerCmd = parseStickerCommand(promptText);
          if (groupStickerCmd.isCommand) {
            console.log(`[STICKER] GRUP | ${senderName} meminta ${promptText} (via mention)`);
            await handleStickerCommand(sock, msg, mediaTarget, chatJid, {
              withSound: groupStickerCmd.withSound,
              explicitSoundRequest: groupStickerCmd.explicitSoundRequest,
              startSeconds: groupStickerCmd.startSeconds,
              durationSeconds: groupStickerCmd.durationSeconds,
            });
            continue;
          }

          const groupConvertCmd = parseConvertCommand(promptText);
          if (groupConvertCmd.isFormatsHelp) {
            await sock.sendMessage(chatJid, { text: getSupportedFormatsSummary() }, { quoted: msg });
            continue;
          }
          if (groupConvertCmd.isCommand) {
            console.log(`[CONVERT] GRUP | ${senderName} meminta ${promptText} (via mention)`);
            await handleConvertCommand(sock, msg, mediaTarget, chatJid, groupConvertCmd.targetFormat);
            continue;
          }

          if (!promptText) {
            await sock.sendMessage(
              chatJid,
              { text: 'Halo! Ketik `/ai <pertanyaan>` atau tag `@BotPromeks <pertanyaan>` ya.' },
              { quoted: msg }
            );
            continue;
          }
        } else {
          // Jika di DM pribadi user mengetik '/ai ...', bersihkan prefix '/ai' agar rapi
          promptText = rawText.replace(/^\/ai\b/i, '').trim() || rawText;

          const dmStickerCmd = parseStickerCommand(promptText);
          if (dmStickerCmd.isCommand) {
            console.log(`[STICKER] DM | ${senderName} meminta ${promptText}`);
            await handleStickerCommand(sock, msg, mediaTarget, chatJid, {
              withSound: dmStickerCmd.withSound,
              explicitSoundRequest: dmStickerCmd.explicitSoundRequest,
              startSeconds: dmStickerCmd.startSeconds,
              durationSeconds: dmStickerCmd.durationSeconds,
            });
            continue;
          }

          const dmConvertCmd = parseConvertCommand(promptText);
          if (dmConvertCmd.isFormatsHelp) {
            await sock.sendMessage(chatJid, { text: getSupportedFormatsSummary() }, { quoted: msg });
            continue;
          }
          if (dmConvertCmd.isCommand) {
            console.log(`[CONVERT] DM | ${senderName} meminta ${promptText}`);
            await handleConvertCommand(sock, msg, mediaTarget, chatJid, dmConvertCmd.targetFormat);
            continue;
          }
        }

        // --- 4. Perintah Reset Memori Percakapan (/reset) ---
        if (/^\/?reset$/i.test(promptText)) {
          await clearChatMemory(chatJid);
          await sock.sendMessage(
            chatJid,
            { text: 'Memori percakapan untuk obrolan ini sudah dibersihkan. Yuk mulai topik baru!' },
            { quoted: msg }
          );
          continue;
        }

        console.log(`[MSG] ${isGroup ? 'GRUP' : 'DM'} | ${senderName}: ${promptText}`);

        await sock.sendPresenceUpdate('composing', chatJid);

        const historyRows = await getRecentMessages(chatJid);
        const mediaContext = mediaTarget
          ? {
              kind: mediaTarget.mediaInfo.kind,
              seconds: mediaTarget.mediaInfo.seconds,
              fileName: mediaTarget.mediaInfo.fileName,
              ext: mediaTarget.mediaInfo.ext,
              canMakeSticker: mediaTarget.mediaInfo.canMakeSticker,
              isQuoted: mediaTarget.isQuoted,
            }
          : null;

        const aiResult = await askGemini({
          historyRows,
          senderName,
          userMessage: promptText,
          isGroup,
          mediaContext,
        });

        if (aiResult.type === 'tool_call' && aiResult.toolName === 'create_sticker' && mediaTarget) {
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
          });

          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', promptText);
            await saveMessage(
              chatJid,
              'AI Bot',
              'model',
              result.hasSound ? '[Membuat dan mengirim stiker bersuara]' : '[Membuat dan mengirim stiker]'
            );
          }
        } else if (aiResult.type === 'tool_call' && aiResult.toolName === 'convert_file' && mediaTarget) {
          const targetFmt = String(aiResult.args?.target_format || '');
          console.log(
            `[AI-CONVERT] ${isGroup ? 'GRUP' : 'DM'} | ${senderName} | src=${mediaTarget.mediaInfo.ext || mediaTarget.mediaInfo.kind} -> ${targetFmt}`
          );

          const result = await handleConvertCommand(sock, msg, mediaTarget, chatJid, targetFmt);
          if (result.sent) {
            await saveMessage(chatJid, senderName, 'user', promptText);
            await saveMessage(chatJid, 'AI Bot', 'model', `[${result.summary}]`);
          }
        } else {
          const replyText =
            aiResult.text || 'Maaf, saya tidak bisa menghasilkan jawaban untuk pesan tersebut.';

          await saveMessage(chatJid, senderName, 'user', promptText);
          await saveMessage(chatJid, 'AI Bot', 'model', replyText);

          await sock.sendMessage(
            chatJid,
            { text: replyText },
            isGroup ? { quoted: msg } : undefined
          );
        }

        await sock.sendPresenceUpdate('paused', chatJid);
      } catch (err) {
        console.error('[MSG] Gagal memproses pesan:', err);
        const chatJid = msg.key?.remoteJid;
        if (chatJid) {
          await sock
            .sendMessage(
              chatJid,
              { text: 'Maaf, terjadi kendala saat memproses permintaanmu. Coba kirim ulang sebentar lagi ya.' },
              { quoted: msg }
            )
            .catch(() => {});
        }
      }
    }
  });
}

/**
 * 12. Titik Masuk Utama Aplikasi
 */
async function main() {
  startHealthServer();
  await testDbConnection();
  await startWhatsAppBot();
}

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