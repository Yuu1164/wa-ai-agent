import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { PDFArray, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import AdmZip from 'adm-zip';

import { ConversionError, MIME_MAP, normalizeExt, stripSingleExtension } from './fileUtils.js';

sharp.cache(false);
sharp.concurrency(1);

const RASTER_COMPRESS_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'tiff', 'tif', 'bmp']);
const VIDEO_COMPRESS_EXTS = new Set(['mp4', 'mkv', 'mov', 'avi', 'wmv', 'webm', 'flv', '3gp', 'mpeg', 'mpg']);
const AUDIO_COMPRESS_EXTS = new Set(['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac', 'aiff', 'alac', 'wma']);
const OFFICE_CONTAINER_EXTS = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);

/**
 * Menormalkan tingkat kompresi ('light' | 'medium' | 'strong').
 */
function normalizeCompressionLevel(rawLevel) {
  const val = String(rawLevel || 'medium').trim().toLowerCase();
  if (['light', 'ringan', 'rendah', 'halus', 'low'].includes(val)) return 'light';
  if (['strong', 'ekstrem', 'extreme', 'kuat', 'maksimal', 'max', 'high', 'berat'].includes(val)) {
    return 'strong';
  }
  return 'medium';
}

/**
 * Menjalankan ffmpeg-static dengan 1 thread agar aman di container hemat CPU/RAM.
 */
function runFfmpegCompress(args, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new ConversionError('Binary ffmpeg-static tidak tersedia.'));
    }
    execFile(
      ffmpegPath,
      args,
      { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message;
          return reject(new ConversionError(`Gagal mengompres media: ${detail}`));
        }
        resolve();
      }
    );
  });
}

/**
 * Membaca durasi video/audio dalam detik menggunakan output metadata ffmpeg-static.
 */
function probeMediaDurationSeconds(filePath) {
  return new Promise((resolve) => {
    if (!ffmpegPath) return resolve(0);
    execFile(ffmpegPath, ['-hide_banner', '-i', filePath], { timeout: 15000 }, (_err, _stdout, stderr) => {
      const match = String(stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
      if (!match) return resolve(0);
      const totalSec = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
      resolve(Number.isFinite(totalSec) && totalSec > 0 ? totalSec : 0);
    });
  });
}

/**
 * Mengompres gambar raster (JPG, PNG, WebP, TIFF, BMP -> JPG/PNG/WebP/TIFF).
 */
async function compressImageBuffer(inputBuffer, src, level, targetSizeKb) {
  const outExt = src === 'bmp' ? 'jpg' : src === 'tif' ? 'tiff' : src;
  const presets = {
    light: { jpg: 80, png: 85, webp: 78, tiff: 80, maxDim: 2560 },
    medium: { jpg: 65, png: 72, webp: 65, tiff: 68, maxDim: 1920 },
    strong: { jpg: 45, png: 55, webp: 45, tiff: 52, maxDim: 1280 },
  };
  const preset = presets[level] || presets.medium;

  const oriented = await sharp(inputBuffer).rotate().toBuffer();

  async function encodeImage(quality, maxDim) {
    let pipe = sharp(oriented).resize(maxDim, maxDim, {
      fit: 'inside',
      withoutEnlargement: true,
    });

    if (outExt === 'jpg' || outExt === 'jpeg') {
      pipe = pipe.jpeg({ quality, mozjpeg: true });
    } else if (outExt === 'png') {
      pipe = pipe.png({ palette: true, quality, compressionLevel: 9 });
    } else if (outExt === 'webp') {
      pipe = pipe.webp({ quality, effort: 4 });
    } else if (outExt === 'tiff') {
      pipe = pipe.tiff({ compression: 'jpeg', quality });
    }
    return pipe.toBuffer();
  }

  if (targetSizeKb && targetSizeKb > 0) {
    const targetBytes = Math.round(targetSizeKb * 1024);
    const attempts = [
      [preset[outExt === 'png' ? 'png' : outExt === 'webp' ? 'webp' : 'jpg'], preset.maxDim],
      [62, 1600],
      [48, 1280],
      [35, 960],
      [25, 720],
      [18, 512],
    ];
    let bestBuf = null;
    for (const [q, dim] of attempts) {
      const candidate = await encodeImage(q, dim);
      if (!bestBuf || candidate.length < bestBuf.length) {
        bestBuf = candidate;
      }
      if (candidate.length <= targetBytes) {
        return { buffer: candidate, ext: outExt, alreadyOptimal: false };
      }
    }
    return { buffer: bestBuf, ext: outExt, alreadyOptimal: false };
  }

  const primaryQ = outExt === 'png' ? preset.png : outExt === 'webp' ? preset.webp : preset.jpg;
  let resultBuf = await encodeImage(primaryQ, preset.maxDim);

  if (resultBuf.length >= inputBuffer.length && level !== 'strong') {
    const strongQ = outExt === 'png' ? presets.strong.png : outExt === 'webp' ? presets.strong.webp : presets.strong.jpg;
    const retryBuf = await encodeImage(strongQ, presets.strong.maxDim);
    if (retryBuf.length < resultBuf.length) {
      resultBuf = retryBuf;
    }
  }

  if (resultBuf.length >= inputBuffer.length) {
    return { buffer: inputBuffer, ext: src, alreadyOptimal: true };
  }
  return { buffer: resultBuf, ext: outExt, alreadyOptimal: false };
}

/**
 * Mengompres video menjadi MP4 H.264/AAC hemat ukuran.
 */
async function compressVideoBuffer(inputBuffer, src, level, targetSizeKb) {
  const uid = crypto.randomBytes(8).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `comp_vid_${uid}_`));
  const inPath = path.join(tmpDir, `in.${src}`);
  const outPath = path.join(tmpDir, 'out.mp4');

  const presets = {
    light: { crf: 25, maxW: 1920, maxH: 1080, audioKbps: 128 },
    medium: { crf: 29, maxW: 1280, maxH: 720, audioKbps: 96 },
    strong: { crf: 34, maxW: 854, maxH: 480, audioKbps: 64 },
  };
  const preset = presets[level] || presets.medium;

  try {
    await fs.writeFile(inPath, inputBuffer);

    let maxW = preset.maxW;
    let maxH = preset.maxH;
    let audioKbps = preset.audioKbps;
    let rateArgs;

    if (targetSizeKb && targetSizeKb > 0) {
      const durSec = Math.max(1, (await probeMediaDurationSeconds(inPath)) || 10);
      audioKbps = targetSizeKb < 500 ? 48 : preset.audioKbps;
      const totalBits = targetSizeKb * 1024 * 8 * 0.9;
      const videoKbps = Math.max(80, Math.floor(totalBits / 1000 / durSec - audioKbps));
      if (videoKbps < 250) {
        maxW = 640;
        maxH = 360;
      } else if (videoKbps < 500) {
        maxW = 854;
        maxH = 480;
      }
      rateArgs = [
        '-b:v', `${videoKbps}k`,
        '-maxrate', `${Math.floor(videoKbps * 1.4)}k`,
        '-bufsize', `${videoKbps * 2}k`,
      ];
    } else {
      rateArgs = ['-crf', String(preset.crf)];
    }

    const scaleFilter = `scale='min(${maxW},iw)':'min(${maxH},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;

    await runFfmpegCompress([
      '-nostdin',
      '-y',
      '-loglevel', 'error',
      '-threads', '1',
      '-i', inPath,
      '-map', '0:v:0',
      '-map', '0:a?',
      '-vf', scaleFilter,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-pix_fmt', 'yuv420p',
      ...rateArgs,
      '-c:a', 'aac',
      '-b:a', `${audioKbps}k`,
      '-ac', audioKbps <= 64 ? '1' : '2',
      '-movflags', '+faststart',
      outPath,
    ]);

    const outBuf = await fs.readFile(outPath);
    if (!targetSizeKb && outBuf.length >= inputBuffer.length && src === 'mp4') {
      return { buffer: inputBuffer, ext: 'mp4', alreadyOptimal: true };
    }
    return { buffer: outBuf, ext: 'mp4', alreadyOptimal: false };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Mengompres GIF dengan mengurangi dimensi/FPS & mengoptimalkan palet warna.
 */
async function compressGifBuffer(inputBuffer, level) {
  const uid = crypto.randomBytes(8).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `comp_gif_${uid}_`));
  const inPath = path.join(tmpDir, 'in.gif');
  const outPath = path.join(tmpDir, 'out.gif');

  const presets = {
    light: { fps: 12, width: 480 },
    medium: { fps: 10, width: 360 },
    strong: { fps: 8, width: 280 },
  };
  const preset = presets[level] || presets.medium;

  try {
    await fs.writeFile(inPath, inputBuffer);
    await runFfmpegCompress([
      '-nostdin',
      '-y',
      '-loglevel', 'error',
      '-threads', '1',
      '-i', inPath,
      '-vf', `fps=${preset.fps},scale='min(${preset.width},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
      '-loop', '0',
      outPath,
    ]);
    const outBuf = await fs.readFile(outPath);
    if (outBuf.length >= inputBuffer.length) {
      return { buffer: inputBuffer, ext: 'gif', alreadyOptimal: true };
    }
    return { buffer: outBuf, ext: 'gif', alreadyOptimal: false };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Mengompres audio (mengurangi bitrate sesuai level/target ukuran).
 */
async function compressAudioBuffer(inputBuffer, src, level, targetSizeKb) {
  const lossyExts = new Set(['mp3', 'm4a', 'aac', 'ogg']);
  const outExt = lossyExts.has(src) ? src : 'mp3';

  const uid = crypto.randomBytes(8).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `comp_aud_${uid}_`));
  const inPath = path.join(tmpDir, `in.${src}`);
  const outPath = path.join(tmpDir, `out.${outExt}`);

  const bitrates = { light: 128, medium: 96, strong: 64 };
  let bitrateKbps = bitrates[level] || 96;

  try {
    await fs.writeFile(inPath, inputBuffer);

    if (targetSizeKb && targetSizeKb > 0) {
      const durSec = Math.max(1, (await probeMediaDurationSeconds(inPath)) || 30);
      const calcKbps = Math.floor((targetSizeKb * 1024 * 8 * 0.9) / 1000 / durSec);
      bitrateKbps = Math.max(32, Math.min(192, calcKbps));
    }

    const codecArgs =
      outExt === 'mp3'
        ? ['-c:a', 'libmp3lame']
        : outExt === 'ogg'
        ? ['-c:a', 'libopus']
        : ['-c:a', 'aac'];

    await runFfmpegCompress([
      '-nostdin',
      '-y',
      '-loglevel', 'error',
      '-threads', '1',
      '-i', inPath,
      '-vn',
      ...codecArgs,
      '-b:a', `${bitrateKbps}k`,
      '-ac', level === 'strong' || bitrateKbps <= 64 ? '1' : '2',
      outPath,
    ]);

    const outBuf = await fs.readFile(outPath);
    if (!targetSizeKb && outBuf.length >= inputBuffer.length && outExt === src) {
      return { buffer: inputBuffer, ext: src, alreadyOptimal: true };
    }
    return { buffer: outBuf, ext: outExt, alreadyOptimal: false };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function isDctDecodeImageStream(obj) {
  if (!(obj instanceof PDFRawStream)) return false;
  const subtype = obj.dict.get(PDFName.of('Subtype'));
  if (subtype !== PDFName.of('Image')) return false;
  const filter = obj.dict.get(PDFName.of('Filter'));
  if (filter === PDFName.of('DCTDecode')) return true;
  if (filter instanceof PDFArray && filter.size() === 1 && filter.get(0) === PDFName.of('DCTDecode')) {
    return true;
  }
  return false;
}

/**
 * Mengompres PDF dengan mengefisienkan object stream serta mengompres ulang gambar JPEG tertanam.
 */
async function compressPdfBuffer(inputBuffer, level, targetSizeKb) {
  async function runPdfPass(jpegQuality, maxImageDim) {
    const loaded = await PDFDocument.load(inputBuffer, { ignoreEncryption: true });

    for (const [ref, obj] of loaded.context.enumerateIndirectObjects()) {
      if (!isDctDecodeImageStream(obj) || obj.contents.length <= 15 * 1024) continue;
      try {
        let pipe = sharp(Buffer.from(obj.contents));
        const meta = await pipe.metadata();
        let resized = false;
        if (maxImageDim && (meta.width > maxImageDim || meta.height > maxImageDim)) {
          pipe = pipe.resize(maxImageDim, maxImageDim, {
            fit: 'inside',
            withoutEnlargement: true,
          });
          resized = true;
        }
        const { data, info } = await pipe
          .jpeg({ quality: jpegQuality, mozjpeg: true })
          .toBuffer({ resolveWithObject: true });

        if (data.length < obj.contents.length) {
          const newDict = obj.dict.clone(loaded.context);
          newDict.set(PDFName.of('Length'), PDFNumber.of(data.length));
          newDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
          if (resized && info.width && info.height) {
            newDict.set(PDFName.of('Width'), PDFNumber.of(info.width));
            newDict.set(PDFName.of('Height'), PDFNumber.of(info.height));
          }
          loaded.context.assign(ref, PDFRawStream.of(newDict, data));
        }
      } catch {
        // Biarkan stream gambar CMYK/khusus tetap utuh jika sharp gagal men-decode-nya
      }
    }

    return Buffer.from(await loaded.save({ useObjectStreams: true, addDefaultPage: false }));
  }

  const passSettings =
    level === 'light'
      ? { quality: 72, maxDim: null }
      : level === 'strong'
      ? { quality: 38, maxDim: 1400 }
      : { quality: 55, maxDim: 1800 };

  let outBuf;
  try {
    outBuf = await runPdfPass(passSettings.quality, passSettings.maxDim);
    if (targetSizeKb && targetSizeKb > 0 && outBuf.length > targetSizeKb * 1024) {
      const aggressive = await runPdfPass(25, 1024);
      if (aggressive.length < outBuf.length) {
        outBuf = aggressive;
      }
    }
  } catch (err) {
    throw new ConversionError(`Gagal membaca atau mengompres file PDF: ${err.message}`);
  }

  if (outBuf.length >= inputBuffer.length) {
    return { buffer: inputBuffer, ext: 'pdf', alreadyOptimal: true };
  }
  return { buffer: outBuf, ext: 'pdf', alreadyOptimal: false };
}

/**
 * Mengompres dokumen Office (.docx/.xlsx/.pptx/.odt/.ods/.odp) dengan mengompres gambar di dalam paket ZIP-nya.
 */
async function compressOfficeContainerBuffer(inputBuffer, src, level) {
  const quality = level === 'light' ? 78 : level === 'strong' ? 45 : 62;
  const maxDim = level === 'light' ? 2000 : level === 'strong' ? 1200 : 1600;

  let inZip;
  try {
    inZip = new AdmZip(inputBuffer);
  } catch {
    throw new ConversionError(`File *.${src}* tidak valid atau terenkripsi sehingga tidak dapat dikompres.`);
  }

  const outZip = new AdmZip();
  for (const entry of inZip.getEntries()) {
    if (entry.isDirectory) continue;
    const rawData = entry.getData();
    let finalData = rawData;

    const lower = entry.entryName.toLowerCase();
    if (/\.(jpe?g|png|webp)$/.test(lower) && rawData.length > 15 * 1024) {
      try {
        let pipe = sharp(rawData).resize(maxDim, maxDim, {
          fit: 'inside',
          withoutEnlargement: true,
        });
        if (lower.endsWith('.png')) {
          pipe = pipe.png({ palette: true, quality, compressionLevel: 9 });
        } else if (lower.endsWith('.webp')) {
          pipe = pipe.webp({ quality });
        } else {
          pipe = pipe.jpeg({ quality, mozjpeg: true });
        }
        const smaller = await pipe.toBuffer();
        if (smaller.length < rawData.length) {
          finalData = smaller;
        }
      } catch {
        // Pertahankan gambar asli jika gagal dikompres ulang
      }
    }

    outZip.addFile(entry.entryName, finalData);
  }

  const outBuf = outZip.toBuffer();
  if (outBuf.length >= inputBuffer.length) {
    return { buffer: inputBuffer, ext: src, alreadyOptimal: true };
  }
  return { buffer: outBuf, ext: src, alreadyOptimal: false };
}

/**
 * Mengompres berbagai jenis file (gambar, video, audio, GIF, PDF, Office, dan file umum menjadi .zip).
 */
async function compressFileBuffer(
  inputBuffer,
  { sourceExt, baseName = 'file', level = 'medium', targetSizeKb = null } = {}
) {
  const src = normalizeExt(sourceExt);
  if (!src) {
    throw new ConversionError('Format file sumber tidak dikenali untuk proses kompresi.');
  }

  const cleanBase = stripSingleExtension(baseName) || 'file';
  const resolvedLevel = normalizeCompressionLevel(level);
  const parsedTarget = Number(targetSizeKb);
  const safeTargetKb =
    targetSizeKb !== null && targetSizeKb !== undefined && Number.isFinite(parsedTarget) && parsedTarget > 0
      ? Math.max(10, Math.round(parsedTarget))
      : null;

  let res;
  let packedAsZip = false;

  if (RASTER_COMPRESS_EXTS.has(src)) {
    res = await compressImageBuffer(inputBuffer, src, resolvedLevel, safeTargetKb);
  } else if (src === 'gif') {
    res = await compressGifBuffer(inputBuffer, resolvedLevel);
  } else if (VIDEO_COMPRESS_EXTS.has(src)) {
    res = await compressVideoBuffer(inputBuffer, src, resolvedLevel, safeTargetKb);
  } else if (AUDIO_COMPRESS_EXTS.has(src)) {
    res = await compressAudioBuffer(inputBuffer, src, resolvedLevel, safeTargetKb);
  } else if (src === 'pdf') {
    res = await compressPdfBuffer(inputBuffer, resolvedLevel, safeTargetKb);
  } else if (OFFICE_CONTAINER_EXTS.has(src)) {
    res = await compressOfficeContainerBuffer(inputBuffer, src, resolvedLevel);
  } else if (['zip', 'tar.gz', 'gz', '7z', 'bz2', 'rar'].includes(src)) {
    throw new ConversionError(
      `File *.${src}* sudah berbentuk arsip terkompresi. Gunakan \`/extract\` jika ingin membongkarnya ke folder.`
    );
  } else {
    // File teks/kode/data/umum lainnya dipaketkan menjadi arsip .zip dengan kompresi DEFLATE
    const zip = new AdmZip();
    zip.addFile(`${cleanBase}.${src}`, inputBuffer);
    res = { buffer: zip.toBuffer(), ext: 'zip', alreadyOptimal: false };
    packedAsZip = true;
  }

  const origSize = inputBuffer.length;
  const compSize = res.buffer.length;
  const savedPercent =
    origSize > 0 ? Math.max(0, Math.round(((origSize - compSize) / origSize) * 100)) : 0;

  const fileName = packedAsZip ? `${cleanBase}.zip` : `${cleanBase}_compressed.${res.ext}`;
  const mimetype = MIME_MAP[res.ext] || 'application/octet-stream';

  const origKb = (origSize / 1024).toFixed(1);
  const compKb = (compSize / 1024).toFixed(1);
  const summary = res.alreadyOptimal
    ? `File *.${src}* sudah optimal (${compKb} KB), dikirim versi terbaik agar kualitas tidak rusak.`
    : `Berhasil dikompres (${resolvedLevel}): ${origKb} KB -> ${compKb} KB (hemat ${savedPercent}%)`;

  return {
    buffer: res.buffer,
    fileName,
    ext: res.ext,
    mimetype,
    originalSize: origSize,
    compressedSize: compSize,
    savedPercent,
    alreadyOptimal: res.alreadyOptimal,
    summary,
  };
}

export { compressFileBuffer, normalizeCompressionLevel };
