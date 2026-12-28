import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import ffmpegPath from 'ffmpeg-static';
import Webp from 'node-webpmux';

// Nama Pack & Author stiker (bisa diubah lewat Environment Variables kapan saja)
const STICKER_PACK_NAME = process.env.STICKER_PACK_NAME || 'Inventory Random';
const STICKER_AUTHOR = process.env.STICKER_AUTHOR || 'BotPromeks';

// Batas aman ukuran stiker animasi WhatsApp (500 KB) dan audio stiker (di bawah batas 1 MB Baileys)
const MAX_ANIMATED_WEBP_BYTES = 500 * 1024;
const MAX_STICKER_SOUND_BYTES = 950 * 1024;
const MAX_STICKER_SECONDS = 30;
const DEFAULT_ANIMATED_SECONDS = MAX_STICKER_SECONDS;
const MIN_ANIMATED_SECONDS = 1;

/**
 * Memilih resolusi, FPS, dan kualitas WebP animasi yang ramah CPU/RAM agar muat <= 500 KB tanpa memotong durasi.
 */
function getAnimatedWebpPreset(durationSec) {
  if (durationSec <= 6) return { size: 384, fps: 10, quality: 45 };
  if (durationSec <= 10) return { size: 320, fps: 8, quality: 35 };
  if (durationSec <= 20) return { size: 256, fps: 6, quality: 28 };
  return { size: 240, fps: 5, quality: 22 };
}

/**
 * Menjalankan encoding animasi WebP 1-thread dengan preset tertentu.
 */
async function encodeAnimatedWebp(inputPath, outputPath, { seekArgs, durationSec, size, fps, quality }) {
  await runFfmpeg([
    '-nostdin',
    '-y',
    '-loglevel', 'error',
    '-threads', '1',
    ...seekArgs,
    '-i', inputPath,
    '-t', String(durationSec),
    '-sws_flags', 'fast_bilinear',
    '-vcodec', 'libwebp',
    '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=rgba,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
    '-loop', '0',
    '-preset', 'default',
    '-compression_level', '0',
    '-an',
    '-fps_mode', 'vfr',
    '-q:v', String(quality),
    outputPath,
  ]);
}

/**
 * Menjalankan binary ffmpeg-static dengan optimasi ramah CPU container kecil.
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new Error('Binary ffmpeg-static tidak ditemukan.'));
    }

    execFile(
      ffmpegPath,
      args,
      { timeout: 120000, maxBuffer: 10 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const detail =
            stderr?.trim() ||
            `${error.message} (code=${error.code}, signal=${error.signal}, killed=${error.killed})`;
          return reject(new Error(`FFmpeg error: ${detail}`));
        }
        resolve();
      }
    );
  });
}

/**
 * Menyisipkan metadata EXIF resmi WhatsApp (Nama Pack & Author) ke file WebP.
 */
async function attachStickerExif(webpBuffer, packName = STICKER_PACK_NAME, author = STICKER_AUTHOR) {
  const img = new Webp.Image();
  await img.load(webpBuffer);

  const exifData = {
    'sticker-pack-id': 'com.botpromeks.inventoryrandom',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['✨'],
  };

  // Header biner standar TIFF/EXIF WhatsApp (panjang 22 byte / 0x16)
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);

  const jsonBuffer = Buffer.from(JSON.stringify(exifData), 'utf-8');
  const fullExif = Buffer.concat([exifHeader, jsonBuffer]);
  // Tulis panjang payload JSON di byte ke-14 (little-endian 32-bit unsigned int)
  fullExif.writeUIntLE(jsonBuffer.length, 14, 4);

  img.exif = fullExif;
  return img.save(null);
}

/**
 * Mengecek apakah pesan error FFmpeg disebabkan video tidak memiliki track audio.
 */
function isNoAudioStreamError(message = '') {
  return /matches no streams|does not contain any stream|Output file #0 does not contain/i.test(message);
}

/**
 * Mengekstrak audio dari video menjadi format Ogg Opus (atau fallback M4A AAC) dengan waktu mulai & durasi sinkron.
 * Mengembalikan Buffer audio atau null jika video bisu / audio melebihi batas ukuran.
 */
async function extractStickerSound(inputPath, outputBasePath, durationSec, startSec = 0) {
  const oggPath = `${outputBasePath}.ogg`;
  const m4aPath = `${outputBasePath}.m4a`;
  // Guard at 29.95s so Opus 20ms packet rounding never exceeds Baileys' strict 30s check while still reporting 30s
  const safeAudioDur = Math.min(durationSec, 29.95);
  const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];

  const buildArgs = (useOgg, bitrate) =>
    useOgg
      ? [
          '-nostdin',
          '-y',
          '-loglevel', 'error',
          '-threads', '1',
          ...seekArgs,
          '-i', inputPath,
          '-t', String(safeAudioDur),
          '-vn',
          '-map', '0:a:0',
          '-c:a', 'libopus',
          '-b:a', bitrate,
          '-ac', '1',
          '-ar', '48000',
          '-f', 'ogg',
          oggPath,
        ]
      : [
          '-nostdin',
          '-y',
          '-loglevel', 'error',
          '-threads', '1',
          ...seekArgs,
          '-i', inputPath,
          '-t', String(safeAudioDur),
          '-vn',
          '-map', '0:a:0',
          '-c:a', 'aac',
          '-b:a', bitrate,
          '-ac', '1',
          '-ar', '44100',
          '-movflags', '+faststart',
          m4aPath,
        ];

  try {
    let useOgg = true;
    let activePath = oggPath;

    try {
      await runFfmpeg(buildArgs(true, '48k'));
    } catch (err) {
      if (isNoAudioStreamError(err.message)) {
        return null;
      }

      // Fallback ke M4A/AAC jika codec libopus tidak tersedia pada platform tertentu
      useOgg = false;
      activePath = m4aPath;
      try {
        await runFfmpeg(buildArgs(false, '64k'));
      } catch (fallbackErr) {
        if (isNoAudioStreamError(fallbackErr.message)) {
          return null;
        }
        throw fallbackErr;
      }
    }

    let soundBuffer = await fs.readFile(activePath);

    // Jika ukuran audio melebihi batas aman, kompres ulang ke bitrate 24k
    if (soundBuffer.length > MAX_STICKER_SOUND_BYTES) {
      await runFfmpeg(buildArgs(useOgg, '24k'));
      soundBuffer = await fs.readFile(activePath);
    }

    if (soundBuffer.length === 0 || soundBuffer.length > MAX_STICKER_SOUND_BYTES) {
      return null;
    }

    return soundBuffer;
  } finally {
    await fs.unlink(oggPath).catch(() => {});
    await fs.unlink(m4aPath).catch(() => {});
  }
}

/**
 * Mengonversi buffer gambar (PNG/JPG/WebP) atau GIF/video pendek menjadi Stiker WebP WhatsApp (+ audio sinkron opsional hingga 30 detik).
 * @param {Buffer} mediaBuffer - Data mentah media hasil unduhan dari Baileys
 * @param {object} options
 * @param {boolean} options.isAnimated - true jika sumber berupa GIF atau video pendek
 * @param {string} options.inputExt - Ekstensi sementara (misal 'png', 'jpg', 'gif', 'mp4')
 * @param {boolean} options.withSound - true untuk mengekstrak audio video sebagai stiker bersuara
 * @param {number} options.startSeconds - Waktu mulai potongan video dalam detik (default 0)
 * @param {number|null} options.durationSeconds - Lama potongan dalam detik (1-30, default penuh sesuai video maks 30 detik; visual & audio selalu sinkron)
 * @param {number} options.videoDurationSeconds - Durasi total video asli dalam detik (opsional, agar video pendek memakai preset resolusi lebih jernih)
 * @returns {Promise<{ stickerBuffer: Buffer, soundBuffer: Buffer | null, isAnimated: boolean, startSeconds: number, durationSeconds: number, audioDurationSeconds: number }>}
 */
async function createWhatsAppSticker(
  mediaBuffer,
  {
    isAnimated = false,
    inputExt = 'bin',
    withSound = false,
    startSeconds = 0,
    durationSeconds = null,
    videoDurationSeconds = 0,
  } = {}
) {
  const uniqueId = crypto.randomBytes(8).toString('hex');
  const tmpDir = os.tmpdir();
  const inputPath = path.join(tmpDir, `stiker_in_${uniqueId}.${inputExt}`);
  const outputPath = path.join(tmpDir, `stiker_out_${uniqueId}.webp`);
  const audioBasePath = path.join(tmpDir, `stiker_snd_${uniqueId}`);

  const parsedStart = Number(startSeconds);
  const safeStartSec = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 0;
  const parsedDuration = Number(durationSeconds);
  const requestedTotalSec =
    durationSeconds !== null &&
    durationSeconds !== undefined &&
    Number.isFinite(parsedDuration) &&
    parsedDuration > 0
      ? Math.min(MAX_STICKER_SECONDS, Math.max(MIN_ANIMATED_SECONDS, parsedDuration))
      : DEFAULT_ANIMATED_SECONDS;
  const parsedVideoDur = Number(videoDurationSeconds);
  const remainingVideoSec =
    Number.isFinite(parsedVideoDur) && parsedVideoDur > 0
      ? Math.max(MIN_ANIMATED_SECONDS, parsedVideoDur - safeStartSec)
      : null;
  const seekArgs = safeStartSec > 0 ? ['-ss', String(safeStartSec)] : [];

  try {
    // Simpan media sementara ke /tmp agar FFmpeg bisa membacanya
    await fs.writeFile(inputPath, mediaBuffer);

    if (isAnimated) {
      let finalDurationSec =
        remainingVideoSec !== null
          ? Math.min(requestedTotalSec, remainingVideoSec)
          : requestedTotalSec;

      // Pass 1: encode visual sesuai durasi penuh yang diminta dengan preset adaptif
      const pass1 = getAnimatedWebpPreset(finalDurationSec);
      await encodeAnimatedWebp(inputPath, outputPath, {
        seekArgs,
        durationSec: finalDurationSec,
        ...pass1,
      });

      let webpBuffer = await fs.readFile(outputPath);

      // Pass 2: jika > 500 KB, kompres lebih ketat dengan tetap mempertahankan durasi penuh yang sama
      if (webpBuffer.length > MAX_ANIMATED_WEBP_BYTES) {
        await encodeAnimatedWebp(inputPath, outputPath, {
          seekArgs,
          durationSec: finalDurationSec,
          size: 192,
          fps: 4,
          quality: 15,
        });
        webpBuffer = await fs.readFile(outputPath);
      }

      // Pass 2b: kompresi maksimal tanpa mengurangi durasi penuh agar klip ber-gerakan cepat tetap muat <= 500 KB
      if (webpBuffer.length > MAX_ANIMATED_WEBP_BYTES) {
        await encodeAnimatedWebp(inputPath, outputPath, {
          seekArgs,
          durationSec: finalDurationSec,
          size: 160,
          fps: 3,
          quality: 10,
        });
        webpBuffer = await fs.readFile(outputPath);
      }

      // Pass 3 (upaya terakhir jika masih > 500 KB): pangkas durasi visual & audio bersama-sama agar tetap sinkron
      if (webpBuffer.length > MAX_ANIMATED_WEBP_BYTES) {
        finalDurationSec = Math.max(
          5,
          Math.floor(finalDurationSec * (MAX_ANIMATED_WEBP_BYTES / webpBuffer.length) * 0.85)
        );
        await encodeAnimatedWebp(inputPath, outputPath, {
          seekArgs,
          durationSec: finalDurationSec,
          size: 160,
          fps: 3,
          quality: 10,
        });
        webpBuffer = await fs.readFile(outputPath);
      }

      const stickerBuffer = await attachStickerExif(webpBuffer);
      let soundBuffer = null;

      if (withSound && inputExt !== 'gif') {
        soundBuffer = await extractStickerSound(
          inputPath,
          audioBasePath,
          finalDurationSec,
          safeStartSec
        );
      }

      return {
        stickerBuffer,
        soundBuffer,
        isAnimated: true,
        startSeconds: safeStartSec,
        durationSeconds: finalDurationSec,
        audioDurationSeconds: soundBuffer ? finalDurationSec : 0,
      };
    } else {
      // Konversi PNG/JPG/WebP -> stiker statis 512x512 (1 frame, 1 thread, cepat & menjaga transparansi PNG)
      await runFfmpeg([
        '-nostdin',
        '-y',
        '-loglevel', 'error',
        '-threads', '1',
        '-i', inputPath,
        '-frames:v', '1',
        '-vcodec', 'libwebp',
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000',
        '-lossless', '0',
        '-compression_level', '3',
        '-q:v', '75',
        '-an',
        outputPath,
      ]);

      const webpBuffer = await fs.readFile(outputPath);
      const stickerBuffer = await attachStickerExif(webpBuffer);

      return {
        stickerBuffer,
        soundBuffer: null,
        isAnimated: false,
        startSeconds: 0,
        durationSeconds: 0,
        audioDurationSeconds: 0,
      };
    }
  } finally {
    // Selalu hapus file sementara di /tmp agar penyimpanan server tidak pernah penuh
    await fs.unlink(inputPath).catch(() => {});
    await fs.unlink(outputPath).catch(() => {});
  }
}

export { createWhatsAppSticker };