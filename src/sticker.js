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

// Batas aman ukuran stiker animasi WhatsApp (default 950 KB, target optimal 900-950 KB di bawah batas keras 1 MB)
const MAX_ANIMATED_WEBP_KB = Math.min(1000, Math.max(300, Number(process.env.MAX_STICKER_WEBP_KB) || 950));
const MAX_ANIMATED_WEBP_BYTES = MAX_ANIMATED_WEBP_KB * 1024;
const TARGET_WEBP_BYTES = Math.floor(MAX_ANIMATED_WEBP_BYTES * 0.978);
const SWEET_SPOT_MIN_BYTES = Math.floor(MAX_ANIMATED_WEBP_BYTES * 0.945);
const MAX_ADAPTIVE_PASSES = 4;
const MAX_STICKER_SOUND_BYTES = 950 * 1024;
const MAX_STICKER_SECONDS = 30;
const DEFAULT_ANIMATED_SECONDS = MAX_STICKER_SECONDS;
const MIN_ANIMATED_SECONDS = 1;

/**
 * Mengestimasi bobot ukuran file relatif untuk memprediksi loncatan preset yang langsung mendekati 900-950 KB.
 */
function presetWeight(p) {
  return Math.pow(p.size / 384, 2) * (p.fps / 12) * Math.pow(p.quality / 55, 0.85);
}

/**
 * Mengembalikan kandidat preset terurut (resolusi & FPS tertinggi terlebih dahulu) serta titik probe awal.
 */
function getAnimatedWebpConfig(durationSec) {
  if (durationSec <= 6) {
    return {
      startIndex: 0,
      candidates: [
        { size: 512, fps: 15, quality: 82, compressionLevel: 3 },
        { size: 512, fps: 15, quality: 65, compressionLevel: 3 },
        { size: 448, fps: 15, quality: 58, compressionLevel: 3 },
        { size: 384, fps: 15, quality: 52, compressionLevel: 3 },
        { size: 384, fps: 12, quality: 45, compressionLevel: 3 },
      ],
    };
  }
  if (durationSec <= 12) {
    return {
      startIndex: 1,
      candidates: [
        { size: 512, fps: 15, quality: 80, compressionLevel: 3 },
        { size: 512, fps: 15, quality: 65, compressionLevel: 2 },
        { size: 448, fps: 15, quality: 58, compressionLevel: 3 },
        { size: 384, fps: 15, quality: 55, compressionLevel: 3 },
        { size: 384, fps: 12, quality: 50, compressionLevel: 3 },
        { size: 352, fps: 12, quality: 44, compressionLevel: 3 },
        { size: 320, fps: 12, quality: 40, compressionLevel: 3 },
        { size: 320, fps: 10, quality: 40, compressionLevel: 3 },
      ],
    };
  }
  if (durationSec <= 20) {
    return {
      startIndex: 2,
      candidates: [
        { size: 512, fps: 15, quality: 70, compressionLevel: 3 },
        { size: 448, fps: 15, quality: 60, compressionLevel: 3 },
        { size: 384, fps: 15, quality: 58, compressionLevel: 2 },
        { size: 384, fps: 12, quality: 52, compressionLevel: 3 },
        { size: 352, fps: 12, quality: 46, compressionLevel: 3 },
        { size: 320, fps: 12, quality: 42, compressionLevel: 3 },
        { size: 320, fps: 10, quality: 42, compressionLevel: 3 },
        { size: 288, fps: 10, quality: 38, compressionLevel: 3 },
        { size: 256, fps: 10, quality: 34, compressionLevel: 3 },
        { size: 256, fps: 8, quality: 30, compressionLevel: 3 },
      ],
    };
  }
  return {
    startIndex: 3,
    candidates: [
      { size: 512, fps: 15, quality: 65, compressionLevel: 3 },
      { size: 448, fps: 15, quality: 58, compressionLevel: 3 },
      { size: 384, fps: 15, quality: 58, compressionLevel: 3 },
      { size: 384, fps: 12, quality: 52, compressionLevel: 2 },
      { size: 352, fps: 12, quality: 46, compressionLevel: 3 },
      { size: 320, fps: 12, quality: 40, compressionLevel: 3 },
      { size: 320, fps: 10, quality: 42, compressionLevel: 3 },
      { size: 288, fps: 10, quality: 40, compressionLevel: 3 },
      { size: 288, fps: 10, quality: 30, compressionLevel: 3 },
      { size: 256, fps: 10, quality: 34, compressionLevel: 3 },
      { size: 256, fps: 8, quality: 30, compressionLevel: 3 },
    ],
  };
}

/**
 * Menjalankan encoding animasi WebP 1-thread menggunakan libwebp_anim (mendukung kompresi antar-frame).
 */
async function encodeAnimatedWebp(
  inputPath,
  outputPath,
  { seekArgs, durationSec, size, fps, quality, compressionLevel = 2 }
) {
  await runFfmpeg([
    '-nostdin',
    '-y',
    '-loglevel', 'error',
    '-threads', '1',
    ...seekArgs,
    '-i', inputPath,
    '-t', String(durationSec),
    '-c:v', 'libwebp_anim',
    '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos,format=yuva420p,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
    '-loop', '0',
    '-compression_level', String(compressionLevel),
    '-quality', String(quality),
    '-an',
    '-fps_mode', 'vfr',
    outputPath,
  ]);
}

/**
 * Menjalankan binary ffmpeg-static dengan optimasi ramah CPU container kecil dan mengembalikan log stderr.
 */
function runFfmpegWithStderr(args) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new Error('Binary ffmpeg-static tidak ditemukan.'));
    }

    execFile(
      ffmpegPath,
      args,
      { timeout: 180000, maxBuffer: 10 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const detail =
            stderr?.trim() ||
            `${error.message} (code=${error.code}, signal=${error.signal}, killed=${error.killed})`;
          return reject(new Error(`FFmpeg error: ${detail}`));
        }
        resolve(stderr || '');
      }
    );
  });
}

async function runFfmpeg(args) {
  await runFfmpegWithStderr(args);
}

/**
 * Mengambil nilai max_volume dan mean_volume (dB) dari output filter volumedetect FFmpeg.
 */
function parseVolumeStats(stderr = '') {
  const maxMatch = String(stderr).match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const meanMatch = String(stderr).match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  return {
    maxDb: maxMatch ? Number(maxMatch[1]) : null,
    meanDb: meanMatch ? Number(meanMatch[1]) : null,
  };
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
 * Mengekstrak audio dari video menjadi format stereo Ogg Opus (atau fallback M4A AAC) dengan waktu mulai & durasi sinkron.
 * Mempertahankan kanal stereo untuk mencegah pembatalan fase (phase cancellation) dan memeriksa volume suara.
 */
async function extractStickerSound(inputPath, outputBasePath, durationSec, startSec = 0) {
  // Guard at 29.95s so Opus 20ms packet rounding never exceeds Baileys' strict 30s check while still reporting 30s
  const safeAudioDur = Math.min(durationSec, 29.95);
  const postSeekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];

  const buildArgs = (useOgg, bitrate, streamIdx, outPath) =>
    useOgg
      ? [
          '-nostdin',
          '-y',
          '-loglevel', 'info',
          '-threads', '1',
          '-i', inputPath,
          ...postSeekArgs,
          '-t', String(safeAudioDur),
          '-vn',
          '-map', `0:a:${streamIdx}`,
          '-map_metadata', '-1',
          '-map_chapters', '-1',
          '-avoid_negative_ts', 'make_zero',
          '-af', 'aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS,volumedetect',
          '-c:a', 'libopus',
          '-application', 'audio',
          '-vbr', 'on',
          '-frame_duration', '20',
          '-b:a', bitrate,
          '-ac', '2',
          '-ar', '48000',
          '-f', 'ogg',
          outPath,
        ]
      : [
          '-nostdin',
          '-y',
          '-loglevel', 'info',
          '-threads', '1',
          '-i', inputPath,
          ...postSeekArgs,
          '-t', String(safeAudioDur),
          '-vn',
          '-map', `0:a:${streamIdx}`,
          '-map_metadata', '-1',
          '-map_chapters', '-1',
          '-avoid_negative_ts', 'make_zero',
          '-af', 'aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS,volumedetect',
          '-c:a', 'aac',
          '-b:a', bitrate,
          '-ac', '2',
          '-ar', '44100',
          '-movflags', '+faststart',
          outPath,
        ];

  const encodeStream = async (streamIdx, baseOutPath) => {
    const oggFile = `${baseOutPath}.ogg`;
    const m4aFile = `${baseOutPath}.m4a`;

    try {
      let useOgg = true;
      let activePath = oggFile;
      let stderrText = '';

      try {
        stderrText = await runFfmpegWithStderr(buildArgs(true, '64k', streamIdx, oggFile));
      } catch (err) {
        if (isNoAudioStreamError(err.message)) {
          return null;
        }

        // Fallback ke M4A/AAC jika codec libopus tidak tersedia pada platform tertentu
        useOgg = false;
        activePath = m4aFile;
        try {
          stderrText = await runFfmpegWithStderr(buildArgs(false, '64k', streamIdx, m4aFile));
        } catch (fallbackErr) {
          if (isNoAudioStreamError(fallbackErr.message)) {
            return null;
          }
          throw fallbackErr;
        }
      }

      let soundBuffer = await fs.readFile(activePath);

      // Jika ukuran audio melebihi batas aman, kompres ulang ke bitrate 32k
      if (soundBuffer.length > MAX_STICKER_SOUND_BYTES) {
        const targetFile = useOgg ? oggFile : m4aFile;
        stderrText = await runFfmpegWithStderr(buildArgs(useOgg, '32k', streamIdx, targetFile));
        soundBuffer = await fs.readFile(targetFile);
      }

      if (soundBuffer.length === 0 || soundBuffer.length > MAX_STICKER_SOUND_BYTES) {
        return null;
      }

      const stats = parseVolumeStats(stderrText);
      return {
        buffer: soundBuffer,
        format: useOgg ? 'ogg' : 'm4a',
        peakDb: stats.maxDb,
        meanDb: stats.meanDb,
      };
    } finally {
      await fs.unlink(oggFile).catch(() => {});
      await fs.unlink(m4aFile).catch(() => {});
    }
  };

  let primary = await encodeStream(0, outputBasePath);
  if (!primary) {
    return null;
  }

  // Jika track audio pertama sunyi (misal <-60 dB), coba cek track audio kedua jika ada
  if (primary.peakDb !== null && primary.peakDb <= -60) {
    console.warn(
      `[STICKER-AUDIO] Track audio utama sunyi (peak=${primary.peakDb}dB, mean=${primary.meanDb}dB), memeriksa track kedua...`
    );
    try {
      const alt = await encodeStream(1, `${outputBasePath}_s1`);
      if (alt && (alt.peakDb === null || alt.peakDb > -60)) {
        console.log(
          `[STICKER-AUDIO] Memakai track audio kedua (peak=${alt.peakDb}dB, format=${alt.format})`
        );
        primary = alt;
      }
    } catch {
      // Abaikan kegagalan probe track kedua bila track utama sudah berhasil dibuat
    }
  }

  return primary;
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
 * @returns {Promise<{ stickerBuffer: Buffer, soundBuffer: Buffer | null, soundFormat: string | null, soundPeakDb: number | null, isAnimated: boolean, startSeconds: number, durationSeconds: number, audioDurationSeconds: number, width: number, fps: number, quality: number }>}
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

      const { candidates, startIndex } = getAnimatedWebpConfig(finalDurationSec);
      const tried = new Set();
      const keyOf = (p) => `${p.size}_${p.fps}_${p.quality}_${p.compressionLevel}`;
      let cur = { ...candidates[startIndex] };
      let best = null;

      // Pencarian adaptif maks 4 pass: kejar zona optimal ~900-950 KB dengan FPS & resolusi tertinggi
      for (let step = 0; step < MAX_ADAPTIVE_PASSES; step++) {
        const k = keyOf(cur);
        if (tried.has(k)) break;
        tried.add(k);

        await encodeAnimatedWebp(inputPath, outputPath, {
          seekArgs,
          durationSec: finalDurationSec,
          ...cur,
        });
        const buf = await fs.readFile(outputPath);
        const sz = buf.length;

        if (sz <= MAX_ANIMATED_WEBP_BYTES) {
          const w = presetWeight(cur);
          if (!best || w > best.weight || (w === best.weight && sz > best.buffer.length)) {
            best = { buffer: buf, preset: { ...cur }, weight: w };
          }

          if (
            sz >= SWEET_SPOT_MIN_BYTES ||
            (cur.size >= 512 && cur.fps >= 15 && cur.quality >= 82)
          ) {
            break;
          }

          const clFactor = cur.compressionLevel < 3 ? 0.92 : 1.0;
          const ratioUp = TARGET_WEBP_BYTES / Math.max(1, sz * clFactor);

          if (ratioUp >= 1.32) {
            const targetW = presetWeight(cur) * ratioUp * 0.96;
            const higher = candidates.find(
              (p) =>
                presetWeight(p) <= targetW &&
                (p.size > cur.size || p.fps > cur.fps) &&
                !tried.has(keyOf(p))
            );
            if (higher) {
              cur = { ...higher };
              continue;
            }
          }

          if (cur.quality < 88) {
            const nextQ = Math.min(
              88,
              Math.max(cur.quality + 4, Math.round(cur.quality * Math.pow(ratioUp, 1.1)))
            );
            const nextPreset = { ...cur, quality: nextQ, compressionLevel: 3 };
            if (nextQ > cur.quality && !tried.has(keyOf(nextPreset))) {
              cur = nextPreset;
              continue;
            }
          }
          break;
        } else {
          const clFactor = cur.compressionLevel < 3 ? 0.92 : 1.0;
          const ratioDown = TARGET_WEBP_BYTES / Math.max(1, sz * clFactor);

          if (ratioDown >= 0.78 && cur.quality >= 26) {
            const nextQ = Math.max(
              20,
              Math.min(cur.quality - 4, Math.floor(cur.quality * Math.pow(ratioDown, 1.2)))
            );
            const nextPreset = { ...cur, quality: nextQ, compressionLevel: 3 };
            if (!tried.has(keyOf(nextPreset))) {
              cur = nextPreset;
              continue;
            }
          }

          const targetW = presetWeight(cur) * ratioDown * 1.05;
          const lower =
            candidates.find((p) => presetWeight(p) <= targetW && !tried.has(keyOf(p))) ||
            [...candidates].reverse().find((p) => !tried.has(keyOf(p))) ||
            candidates[candidates.length - 1];
          cur = { ...lower };
        }
      }

      let activePreset = best?.preset || candidates[candidates.length - 1];
      let webpBuffer = best?.buffer || Buffer.alloc(0);

      // Cadangan jika seluruh 4 pass adaptif masih > 950 KB
      if (!best) {
        const emergencyPresets = [
          { size: 288, fps: 10, quality: 30, compressionLevel: 3 },
          { size: 256, fps: 8, quality: 25, compressionLevel: 3 },
        ];
        for (const fallback of emergencyPresets) {
          if (tried.has(keyOf(fallback))) continue;
          activePreset = fallback;
          await encodeAnimatedWebp(inputPath, outputPath, {
            seekArgs,
            durationSec: finalDurationSec,
            ...fallback,
          });
          webpBuffer = await fs.readFile(outputPath);
          if (webpBuffer.length <= MAX_ANIMATED_WEBP_BYTES) break;
        }
      }

      // Upaya terakhir jika masih > batas aman: pangkas durasi visual & audio bersama-sama agar tetap sinkron
      if (webpBuffer.length > MAX_ANIMATED_WEBP_BYTES) {
        finalDurationSec = Math.max(
          5,
          Math.floor(finalDurationSec * (MAX_ANIMATED_WEBP_BYTES / webpBuffer.length) * 0.88)
        );
        await encodeAnimatedWebp(inputPath, outputPath, {
          seekArgs,
          durationSec: finalDurationSec,
          ...activePreset,
        });
        webpBuffer = await fs.readFile(outputPath);
      }

      const stickerBuffer = await attachStickerExif(webpBuffer);
      let soundBuffer = null;
      let soundFormat = null;
      let soundPeakDb = null;

      if (withSound && inputExt !== 'gif') {
        const soundResult = await extractStickerSound(
          inputPath,
          audioBasePath,
          finalDurationSec,
          safeStartSec
        );
        soundBuffer = soundResult?.buffer || null;
        soundFormat = soundResult?.format || null;
        soundPeakDb = soundResult?.peakDb ?? null;
      }

      return {
        stickerBuffer,
        soundBuffer,
        soundFormat,
        soundPeakDb,
        isAnimated: true,
        startSeconds: safeStartSec,
        durationSeconds: finalDurationSec,
        audioDurationSeconds: soundBuffer ? finalDurationSec : 0,
        width: activePreset.size,
        fps: activePreset.fps,
        quality: activePreset.quality,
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
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000',
        '-lossless', '0',
        '-compression_level', '3',
        '-q:v', '80',
        '-an',
        outputPath,
      ]);

      const webpBuffer = await fs.readFile(outputPath);
      const stickerBuffer = await attachStickerExif(webpBuffer);

      return {
        stickerBuffer,
        soundBuffer: null,
        soundFormat: null,
        soundPeakDb: null,
        isAnimated: false,
        startSeconds: 0,
        durationSeconds: 0,
        audioDurationSeconds: 0,
        width: 512,
        fps: 0,
        quality: 80,
      };
    }
  } finally {
    // Selalu hapus file sementara di /tmp agar penyimpanan server tidak pernah penuh
    await fs.unlink(inputPath).catch(() => {});
    await fs.unlink(outputPath).catch(() => {});
  }
}

export { createWhatsAppSticker };