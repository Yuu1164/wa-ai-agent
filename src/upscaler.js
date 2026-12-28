import sharp from 'sharp';
import { ConversionError, MIME_MAP, normalizeExt, stripSingleExtension } from './fileUtils.js';

sharp.cache(false);
sharp.concurrency(1);

const RASTER_INPUT_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'bmp',
  'tiff',
  'tif',
  'heic',
  'heif',
  'gif',
  'avif',
]);

const MAX_UPSCALE_DIM = 4096;

/**
 * Menormalkan mode peningkatan kualitas gambar dari input pengguna/AI.
 */
function normalizeUpscaleMode(rawMode) {
  const mode = String(rawMode || 'auto').trim().toLowerCase();
  if (['photo', 'foto', 'portrait', 'wajah', 'natural', 'real'].includes(mode)) {
    return 'photo';
  }
  if (['anime', 'ilustrasi', 'illustration', 'kartun', 'cartoon', 'art', 'drawing'].includes(mode)) {
    return 'anime';
  }
  if (['sharp', 'tajam', 'dokumen', 'document', 'teks', 'text', 'crisp', 'detail'].includes(mode)) {
    return 'sharp';
  }
  return 'auto';
}

/**
 * Meningkatkan resolusi (upscale 2x-4x) dan ketajaman gambar tanpa menghilangkan detail atau transparansi.
 */
async function enhanceAndUpscaleImage(
  inputBuffer,
  { sourceExt = 'png', baseName = 'image', scale = 2, mode = 'auto' } = {}
) {
  const src = normalizeExt(sourceExt) || 'png';
  if (!RASTER_INPUT_EXTS.has(src)) {
    throw new ConversionError(
      `Enhance/Upscale hanya mendukung gambar raster (.jpg, .png, .webp, .bmp, .tiff, .heic). Format *.${src}* bukan gambar yang dapat di-upscale.`
    );
  }

  const parsedScale = Number(scale);
  const requestedScale =
    Number.isFinite(parsedScale) && parsedScale >= 1.5
      ? Math.min(4, Math.max(2, Math.round(parsedScale)))
      : 2;
  const resolvedMode = normalizeUpscaleMode(mode);

  // Orientasi otomatis sesuai EXIF sebelum membaca dimensi asli
  const orientedBuffer = await sharp(inputBuffer).rotate().toBuffer();
  const meta = await sharp(orientedBuffer).metadata();
  const origW = Number(meta.width || 0);
  const origH = Number(meta.height || 0);

  if (!origW || !origH) {
    throw new ConversionError('Gagal membaca dimensi gambar untuk proses upscale.');
  }

  let targetW = Math.round(origW * requestedScale);
  let targetH = Math.round(origH * requestedScale);
  const maxTarget = Math.max(targetW, targetH);

  if (maxTarget > MAX_UPSCALE_DIM) {
    const ratio = MAX_UPSCALE_DIM / maxTarget;
    targetW = Math.max(origW, Math.round(targetW * ratio));
    targetH = Math.max(origH, Math.round(targetH * ratio));
  }

  const effectiveScale = Number((targetW / origW).toFixed(2));
  const hasAlpha = Boolean(meta.hasAlpha);

  // Pra-denoise ringan untuk menekan blok JPEG/artifact sebelum pembesaran
  let workingBuffer = orientedBuffer;
  if (resolvedMode === 'anime' || (resolvedMode === 'auto' && Math.max(origW, origH) < 720)) {
    workingBuffer = await sharp(workingBuffer).median(3).toBuffer();
  }

  // Pembesaran bertahap (progressive 2x -> target) untuk skala >= 3x agar tepi tidak bergerigi/ringing
  if (effectiveScale > 2.2) {
    const midW = Math.min(targetW, Math.round(origW * 2));
    const midH = Math.min(targetH, Math.round(origH * 2));
    if (midW < targetW && midH < targetH) {
      workingBuffer = await sharp(workingBuffer)
        .resize(midW, midH, { kernel: 'lanczos3' })
        .toBuffer();
    }
  }

  let pipeline = sharp(workingBuffer).resize(targetW, targetH, { kernel: 'lanczos3' });

  // Peningkatan kontras lokal, kejernihan warna, dan penajaman tepi selektif sesuai mode
  if (resolvedMode === 'photo') {
    pipeline = pipeline
      .clahe({ width: 4, height: 4, maxSlope: 2 })
      .modulate({ brightness: 1.03, saturation: 1.07 })
      .sharpen({ sigma: 1.0, m1: 0.4, m2: 1.8 });
  } else if (resolvedMode === 'anime') {
    pipeline = pipeline
      .modulate({ saturation: 1.12 })
      .sharpen({ sigma: 0.9, m1: 0.3, m2: 2.8, x1: 3, y2: 12, y3: 24 });
  } else if (resolvedMode === 'sharp') {
    pipeline = pipeline
      .normalize()
      .sharpen({ sigma: 1.3, m1: 0.6, m2: 3.0 });
  } else {
    pipeline = pipeline
      .clahe({ width: 3, height: 3, maxSlope: 2 })
      .modulate({ brightness: 1.02, saturation: 1.08 })
      .sharpen({ sigma: 1.1, m1: 0.5, m2: 2.0, x1: 2, y2: 10, y3: 20 });
  }

  let outExt;
  if (hasAlpha || src === 'png') {
    outExt = 'png';
    pipeline = pipeline.png({ compressionLevel: 6 });
  } else if (src === 'webp') {
    outExt = 'webp';
    pipeline = pipeline.webp({ quality: 95, effort: 4 });
  } else {
    outExt = 'jpg';
    pipeline = pipeline.jpeg({ quality: 95, chromaSubsampling: '4:4:4', mozjpeg: true });
  }

  const outBuffer = await pipeline.toBuffer();
  const cleanBase = stripSingleExtension(baseName) || 'image';
  const fileName = `${cleanBase}_hd.${outExt}`;
  const mimetype = MIME_MAP[outExt] || 'image/jpeg';

  return {
    buffer: outBuffer,
    fileName,
    ext: outExt,
    mimetype,
    originalWidth: origW,
    originalHeight: origH,
    width: targetW,
    height: targetH,
    effectiveScale,
    mode: resolvedMode,
    summary: `Enhance HD ${effectiveScale}x (${resolvedMode}): ${origW}x${origH} -> ${targetW}x${targetH} (${(outBuffer.length / 1024).toFixed(1)} KB)`,
  };
}

export { enhanceAndUpscaleImage, normalizeUpscaleMode };
