import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { promisify } from 'util';

import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import mammoth from 'mammoth';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import { marked } from 'marked';
import TurndownService from 'turndown';
import PptxGenJS from 'pptxgenjs';
import * as XLSX from '@e965/xlsx';
import * as yaml from 'js-yaml';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import AdmZip from 'adm-zip';
import * as tar from 'tar';
import initSqlJs from 'sql.js';
import fontverter from 'fontverter';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const MAX_ARCHIVE_ENTRIES = 500;
const MAX_ARCHIVE_UNPACK_BYTES = 50 * 1024 * 1024;
const MAX_PPTX_SLIDES = 30;
const MAX_PDF_IMAGE_DIM = 1440;

/**
 * Error terkendali untuk penolakan konversi tidak logis atau format belum didukung.
 */
class ConversionError extends Error {
  constructor(userMessage) {
    super(userMessage);
    this.name = 'ConversionError';
    this.userMessage = userMessage;
  }
}

const MIME_MAP = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  rtf: 'application/rtf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  pdf: 'application/pdf',
  epub: 'application/epub+zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  wma: 'audio/x-ms-wma',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  flac: 'audio/flac',
  alac: 'audio/x-caf',
  aiff: 'audio/aiff',
  amr: 'audio/amr',
  mp4: 'video/mp4',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  webm: 'video/webm',
  flv: 'video/x-flv',
  '3gp': 'video/3gpp',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  'tar.gz': 'application/gzip',
  '7z': 'application/x-7z-compressed',
  bz2: 'application/x-bzip2',
  json: 'application/json; charset=utf-8',
  yaml: 'application/yaml; charset=utf-8',
  yml: 'application/yaml; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  ini: 'text/plain; charset=utf-8',
  cfg: 'text/plain; charset=utf-8',
  env: 'text/plain; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  obj: 'model/obj',
  stl: 'model/stl',
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

const AUDIO_FORMATS = ['mp3', 'aac', 'ogg', 'wma', 'm4a', 'wav', 'flac', 'alac', 'aiff', 'amr'];
const VIDEO_FORMATS = ['mp4', 'mkv', 'mov', 'avi', 'wmv', 'webm', 'flv', '3gp', 'mpeg', 'mpg'];
const IMAGE_OUTPUT_FORMATS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'ico', 'pdf'];
const IMAGE_INPUT_FORMATS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'svg', 'ico'];
const DOC_OUTPUT_FORMATS = ['txt', 'md', 'html', 'rtf', 'docx', 'pdf'];
const SPREADSHEET_OUTPUT_FORMATS = ['xlsx', 'xls', 'ods', 'csv', 'tsv', 'json', 'html', 'txt', 'pdf'];
const DATA_CONFIG_FORMATS = ['json', 'yaml', 'yml', 'xml', 'ini', 'cfg', 'env'];
const DATA_OUTPUT_FORMATS = [...DATA_CONFIG_FORMATS, 'csv', 'tsv', 'txt', 'html', 'pdf'];
const CODE_FORMATS = ['css', 'js', 'ts', 'php', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'rb', 'sql', 'sh', 'bat', 'cmd'];
const CODE_OUTPUT_FORMATS = ['txt', 'md', 'html', 'pdf'];
const ARCHIVE_OUTPUT_FORMATS = ['zip', 'tar', 'gz', 'tar.gz', '7z', 'bz2'];
const DB_OUTPUT_FORMATS = ['sql', 'json', 'csv', 'xlsx', 'txt'];

const UNSUPPORTED_FORMAT_NOTES = {
  doc: {
    category: 'Dokumen Lama (.doc)',
    reason: 'Format biner Microsoft Word 97-2003 (.doc) bersifat proprietary tanpa konverter ringan.',
    suggestion: 'Simpan ulang menjadi .docx atau .pdf terlebih dahulu lalu konversi di sini.',
  },
  pages: {
    category: 'Dokumen Apple Pages',
    reason: 'Format proprietary Apple Pages (.pages) tidak dapat dibuka langsung di Linux/Node.js.',
    suggestion: 'Ekspor terlebih dahulu dari Pages ke .docx atau .pdf.',
  },
  mobi: {
    category: 'E-Book Kindle (.mobi)',
    reason: 'Format proprietary Amazon Kindle (.mobi) membutuhkan engine Calibre penuh.',
    suggestion: 'Gunakan format .epub atau .pdf.',
  },
  djvu: {
    category: 'Dokumen DjVu',
    reason: 'Format DjVu membutuhkan decoder khusus DjVuLibre yang tidak terpasang di container.',
    suggestion: 'Konversi ke .pdf terlebih dahulu.',
  },
  ppt: {
    category: 'Presentasi Lama (.ppt)',
    reason: 'Format biner PowerPoint 97-2003 (.ppt) bersifat proprietary.',
    suggestion: 'Simpan ulang menjadi .pptx atau .pdf.',
  },
  key: {
    category: 'Presentasi Apple Keynote',
    reason: 'Format proprietary Apple Keynote (.key) tidak didukung di luar ekosistem Apple.',
    suggestion: 'Ekspor terlebih dahulu ke .pptx atau .pdf.',
  },
  raw: {
    category: 'Foto Kamera RAW',
    reason: 'File RAW kamera mentah membutuhkan library libraw/dcraw khusus.',
    suggestion: 'Ekspor terlebih dahulu ke .jpg, .png, atau .tiff.',
  },
  cr2: {
    category: 'Foto Canon RAW (.cr2)',
    reason: 'File RAW sensor kamera Canon membutuhkan decoder libraw khusus.',
    suggestion: 'Ekspor terlebih dahulu ke .jpg, .png, atau .tiff.',
  },
  nef: {
    category: 'Foto Nikon RAW (.nef)',
    reason: 'File RAW sensor kamera Nikon membutuhkan decoder libraw khusus.',
    suggestion: 'Ekspor terlebih dahulu ke .jpg, .png, atau .tiff.',
  },
  ai: {
    category: 'Adobe Illustrator (.ai)',
    reason: 'Format desain proprietary Adobe Illustrator tidak didukung oleh konverter ringan.',
    suggestion: 'Ekspor dari Illustrator ke .svg, .pdf, atau .png.',
  },
  eps: {
    category: 'Encapsulated PostScript (.eps)',
    reason: 'Rendering PostScript (.eps) membutuhkan Ghostscript penuh.',
    suggestion: 'Ekspor terlebih dahulu ke .svg, .pdf, atau .png.',
  },
  cdr: {
    category: 'CorelDRAW (.cdr)',
    reason: 'Format proprietary CorelDRAW (.cdr) tidak terbuka secara publik.',
    suggestion: 'Ekspor dari CorelDRAW ke .svg, .pdf, atau .png.',
  },
  psd: {
    category: 'Adobe Photoshop (.psd)',
    reason: 'Format berlapis proprietary Photoshop (.psd) tidak dapat dikonversi penuh tanpa engine grafis berat.',
    suggestion: 'Ekspor dari Photoshop ke .png, .jpg, atau .tiff.',
  },
  midi: {
    category: 'Musik Notasi MIDI',
    reason: 'File MIDI berisi notasi/event instrumen (bukan rekaman suara gelombang), sehingga butuh SoundFont synthesizer.',
    suggestion: 'Render MIDI ke .wav atau .mp3 terlebih dahulu di DAW/aplikasi musik.',
  },
  mid: {
    category: 'Musik Notasi MIDI',
    reason: 'File MIDI berisi notasi/event instrumen (bukan rekaman suara gelombang), sehingga butuh SoundFont synthesizer.',
    suggestion: 'Render MIDI ke .wav atau .mp3 terlebih dahulu di DAW/aplikasi musik.',
  },
  dmg: {
    category: 'Disk Image macOS (.dmg)',
    reason: 'Format disk image sistem operasi macOS tidak logis dikonversi lewat bot chat.',
    suggestion: 'Gunakan .zip atau .tar.gz untuk arsip file biasa.',
  },
  img: {
    category: 'Raw Disk Image (.img)',
    reason: 'Disk image mentah sistem/partisi terlalu besar dan spesifik sistem operasi.',
    suggestion: 'Gunakan .zip atau .tar.gz untuk arsip file biasa.',
  },
  vhd: {
    category: 'Virtual Hard Disk (.vhd)',
    reason: 'Image disk mesin virtual tidak dapat dikonversi lewat bot chat.',
    suggestion: 'Gunakan format arsip standar (.zip / .7z / .tar.gz) jika hanya memaketkan file.',
  },
  vhdx: {
    category: 'Virtual Hard Disk (.vhdx)',
    reason: 'Image disk mesin virtual Hyper-V tidak dapat dikonversi lewat bot chat.',
    suggestion: 'Gunakan format arsip standar (.zip / .7z / .tar.gz) jika hanya memaketkan file.',
  },
  accdb: {
    category: 'Database Microsoft Access (.accdb)',
    reason: 'Format proprietary Microsoft Access membutuhkan driver Windows ACE.',
    suggestion: 'Ekspor tabel dari Access ke .csv, .xlsx, atau .sqlite.',
  },
  mdb: {
    category: 'Database Microsoft Access Lama (.mdb)',
    reason: 'Format proprietary Microsoft Access membutuhkan driver mdbtools/ACE.',
    suggestion: 'Ekspor tabel dari Access ke .csv, .xlsx, atau .sqlite.',
  },
  fbx: {
    category: 'Model 3D Autodesk (.fbx)',
    reason: 'Format biner proprietary Autodesk FBX tidak dapat dikonversi tanpa SDK FBX/Blender.',
    suggestion: 'Ekspor dari Blender/3D app ke .obj atau .stl.',
  },
  blend: {
    category: 'Proyek Blender (.blend)',
    reason: 'File proyek Blender membutuhkan engine Blender penuh.',
    suggestion: 'Ekspor dari Blender ke .obj atau .stl.',
  },
  dwg: {
    category: 'Gambar CAD AutoCAD (.dwg)',
    reason: 'Format biner proprietary AutoCAD (.dwg) tidak didukung secara terbuka.',
    suggestion: 'Simpan dari software CAD ke .dxf, .svg, atau .pdf.',
  },
  dxf: {
    category: 'Gambar CAD (.dxf)',
    reason: 'Konversi gambar teknik 2D/3D CAD (.dxf) membutuhkan parser CAD penuh.',
    suggestion: 'Ekspor dari software CAD ke .svg, .pdf, .obj, atau .stl.',
  },
  '3ds': {
    category: 'Model 3D Studio (.3ds)',
    reason: 'Format biner Autodesk 3D Studio (.3ds) membutuhkan Assimp/Blender.',
    suggestion: 'Ekspor ke .obj atau .stl terlebih dahulu.',
  },
  class: {
    category: 'Bytecode Java (.class)',
    reason: 'File hasil kompilasi bytecode JVM (.class) tidak dapat dikonversi menjadi dokumen atau media.',
    suggestion: 'Kirim file sumber (.java) jika ingin diubah ke .txt/.pdf/.html.',
  },
  jar: {
    category: 'Arsip Java (.jar)',
    reason: 'Paket bytecode/aplikasi Java (.jar) tidak dapat dikonversi antar format media/dokumen (kecuali dibuka sebagai .zip).',
    suggestion: 'Ganti ekstensi ke .zip jika hanya ingin membongkar isinya.',
  },
};

const EXECUTABLE_FORMATS = new Set([
  'exe', 'msi', 'dll', 'sys', 'app', 'pkg', 'deb', 'rpm', 'bin', 'apk', 'aab', 'ipa',
]);

const CATEGORY_LABELS = {
  audio: 'Audio',
  video: 'Video',
  image: 'Gambar',
  document: 'Dokumen',
  ebook: 'E-Book',
  spreadsheet: 'Spreadsheet / Tabel',
  presentation: 'Presentasi',
  data_config: 'Data / Konfigurasi',
  code: 'Kode Sumber / Skrip',
  archive: 'Arsip / Kompresi',
  database: 'Database SQLite',
  model_3d: 'Model 3D',
  font: 'Font',
  executable: 'Program / Installer Sistem Operasi',
};

/**
 * Menormalkan nama ekstensi (menghilangkan titik awal, spasi, huruf kecil, tgz -> tar.gz).
 */
function normalizeExt(raw) {
  let ext = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '');
  if (ext === 'tgz') return 'tar.gz';
  return ext;
}

/**
 * Menghapus karakter path tidak valid serta SATU ekstensi akhir saja (menjaga titik di tengah nama file, mis. foto.v1.jpg -> foto.v1).
 */
function stripSingleExtension(fileName = 'file') {
  const safeName = String(fileName || 'file')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '');
  if (!safeName) return 'file';
  if (/\.tar\.gz$/i.test(safeName)) {
    return safeName.slice(0, -7) || 'file';
  }
  if (/\.tgz$/i.test(safeName)) {
    return safeName.slice(0, -4) || 'file';
  }
  return safeName.replace(/\.[^.]+$/, '') || safeName || 'file';
}

/**
 * Mengekstrak ekstensi file dari nama file dan/atau MIME type pesan WhatsApp.
 */
function extractExtFromFileName(fileName = '', mimetype = '') {
  const lowerName = String(fileName || '').trim().toLowerCase();
  if (lowerName.endsWith('.tar.gz')) return 'tar.gz';
  const dotIdx = lowerName.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < lowerName.length - 1) {
    return normalizeExt(lowerName.slice(dotIdx + 1));
  }

  const mime = String(mimetype || '').toLowerCase().split(';')[0].trim();
  const mimeLookup = {
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/html': 'html',
    'text/csv': 'csv',
    'text/tab-separated-values': 'tsv',
    'application/pdf': 'pdf',
    'application/rtf': 'rtf',
    'application/json': 'json',
    'application/xml': 'xml',
    'text/xml': 'xml',
    'application/zip': 'zip',
    'application/x-tar': 'tar',
    'application/gzip': 'gz',
    'application/x-7z-compressed': '7z',
    'application/x-bzip2': 'bz2',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/vnd.oasis.opendocument.presentation': 'odp',
    'application/epub+zip': 'epub',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/tiff': 'tiff',
    'image/svg+xml': 'svg',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/x-icon': 'ico',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/flac': 'flac',
    'audio/amr': 'amr',
    'video/mp4': 'mp4',
    'video/x-matroska': 'mkv',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-msvideo': 'avi',
  };

  return mimeLookup[mime] || '';
}

/**
 * Mengembalikan kategori dan daftar format tujuan yang logis untuk suatu ekstensi sumber.
 */
function getFormatProfile(ext) {
  const clean = normalizeExt(ext);

  if (EXECUTABLE_FORMATS.has(clean)) {
    return {
      category: 'executable',
      supported: false,
      targets: [],
      note: 'File program/installer biner terikat arsitektur sistem operasi dan tidak dapat dikonversi antar format secara logis.',
    };
  }

  if (UNSUPPORTED_FORMAT_NOTES[clean]) {
    return {
      category: clean,
      supported: false,
      targets: [],
      note: `${UNSUPPORTED_FORMAT_NOTES[clean].reason} ${UNSUPPORTED_FORMAT_NOTES[clean].suggestion}`,
    };
  }

  if (AUDIO_FORMATS.includes(clean)) {
    return {
      category: 'audio',
      supported: true,
      targets: [...AUDIO_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (VIDEO_FORMATS.includes(clean)) {
    return {
      category: 'video',
      supported: true,
      targets: [...VIDEO_FORMATS, ...AUDIO_FORMATS, 'gif', 'webp', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (IMAGE_INPUT_FORMATS.includes(clean)) {
    return {
      category: 'image',
      supported: true,
      targets: [...IMAGE_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['txt', 'md', 'html', 'htm'].includes(clean)) {
    return {
      category: 'document',
      supported: true,
      targets: [...DOC_OUTPUT_FORMATS, 'pptx', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['rtf', 'docx', 'odt', 'epub'].includes(clean)) {
    return {
      category: clean === 'epub' ? 'ebook' : 'document',
      supported: true,
      targets: [...DOC_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (clean === 'pdf') {
    return {
      category: 'document',
      supported: true,
      targets: [...DOC_OUTPUT_FORMATS, 'png', 'jpg', 'webp', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['xlsx', 'xls', 'ods', 'csv', 'tsv', 'numbers'].includes(clean)) {
    return {
      category: 'spreadsheet',
      supported: true,
      targets: [...SPREADSHEET_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['pptx', 'odp'].includes(clean)) {
    return {
      category: 'presentation',
      supported: true,
      targets: ['txt', 'md', 'html', 'pdf', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (DATA_CONFIG_FORMATS.includes(clean)) {
    return {
      category: 'data_config',
      supported: true,
      targets: [...DATA_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (CODE_FORMATS.includes(clean)) {
    return {
      category: 'code',
      supported: true,
      targets: [...CODE_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['zip', 'tar', 'gz', 'tar.gz', '7z', 'bz2', 'rar', 'iso'].includes(clean)) {
    return {
      category: 'archive',
      supported: true,
      targets: ARCHIVE_OUTPUT_FORMATS,
    };
  }

  if (['db', 'sqlite'].includes(clean)) {
    return {
      category: 'database',
      supported: true,
      targets: [...DB_OUTPUT_FORMATS, ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (['obj', 'stl'].includes(clean)) {
    return {
      category: 'model_3d',
      supported: true,
      targets: ['obj', 'stl', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (clean === 'ttf' || clean === 'otf') {
    return {
      category: 'font',
      supported: true,
      targets: ['woff', 'woff2', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (clean === 'woff') {
    return {
      category: 'font',
      supported: true,
      targets: ['ttf', 'otf', 'woff2', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  if (clean === 'woff2') {
    return {
      category: 'font',
      supported: true,
      targets: ['ttf', 'otf', 'woff', ...ARCHIVE_OUTPUT_FORMATS],
    };
  }

  return null;
}

/**
 * Menjalankan binary eksternal dengan timeout dan batas buffer yang aman.
 */
function runCommand(binPath, args, { timeoutMs = 120000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      binPath,
      args,
      { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || stdout?.trim() || error.message;
          const wrapped = new Error(detail);
          wrapped.code = error.code;
          return reject(wrapped);
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

let cachedTools = null;

async function checkCliAvailable(cmd) {
  try {
    await runCommand(cmd, ['--help'], { timeoutMs: 5000 });
    return true;
  } catch (err) {
    return err.code !== 'ENOENT' && !/not recognized|ENOENT/i.test(err.message);
  }
}

async function getCliTools() {
  if (cachedTools) return cachedTools;
  const [hasPdftoppm, has7z, hasBzip2] = await Promise.all([
    checkCliAvailable('pdftoppm'),
    checkCliAvailable('7z'),
    checkCliAvailable('bzip2'),
  ]);
  cachedTools = { hasPdftoppm, has7z, hasBzip2 };
  return cachedTools;
}

/**
 * Membersihkan teks agar aman dirender oleh font standar WinAnsi di pdf-lib.
 */
function sanitizePdfText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA1-\xFF\n]/g, '?');
}

/**
 * Membuat PDF multi-halaman yang rapi dari teks polos dengan word-wrap otomatis.
 */
async function textToPdfBuffer(text, { monospace = false, title = '' } = {}) {
  const pdfDoc = await PDFDocument.create();
  if (title) pdfDoc.setTitle(sanitizePdfText(title));

  const font = await pdfDoc.embedFont(
    monospace ? StandardFonts.Courier : StandardFonts.Helvetica
  );
  const pageWidth = 595.28; // A4
  const pageHeight = 841.89;
  const margin = 45;
  const fontSize = monospace ? 9 : 11;
  const lineHeight = monospace ? 12.5 : 15.5;
  const maxWidth = pageWidth - margin * 2;

  const cleanLines = sanitizePdfText(text).split('\n');
  const wrappedLines = [];

  for (const rawLine of cleanLines) {
    if (!rawLine) {
      wrappedLines.push('');
      continue;
    }

    const words = rawLine.split(' ');
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          wrappedLines.push(current);
          current = '';
        }
        // Pecah kata yang lebih panjang dari lebar halaman
        if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
          let slice = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(slice + ch, fontSize) > maxWidth && slice) {
              wrappedLines.push(slice);
              slice = ch;
            } else {
              slice += ch;
            }
          }
          current = slice;
        } else {
          current = word;
        }
      }
    }
    if (current) wrappedLines.push(current);
  }

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  for (const line of wrappedLines) {
    if (y < margin + lineHeight) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }
    if (line) {
      page.drawText(line, {
        x: margin,
        y,
        size: fontSize,
        font,
        color: rgb(0.1, 0.1, 0.1),
      });
    }
    y -= lineHeight;
  }

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function htmlToPlainText(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textToRtfBuffer(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let body = '';
  for (const ch of normalized) {
    const code = ch.charCodeAt(0);
    if (ch === '\n') {
      body += '\\par\n';
    } else if (ch === '\\' || ch === '{' || ch === '}') {
      body += `\\${ch}`;
    } else if (code > 127) {
      body += `\\u${code}?`;
    } else {
      body += ch;
    }
  }
  return Buffer.from(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\f0\\fs22\n${body}\n}`, 'utf-8');
}

/**
 * Mengekstrak teks bersih dari file RTF dengan membuang grup metadata dan menerjemahkan tag RTF umum.
 */
function stripRtf(rtfText) {
  const input = String(rtfText || '');
  let out = '';
  let depth = 0;
  let skipDepth = null;
  const skipGroups = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object']);

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '{') {
      depth++;
      const lookahead = input.slice(i + 1, i + 25);
      const grpMatch = lookahead.match(/^\\\*?\\([a-z]+)/i);
      if (skipDepth === null && (lookahead.startsWith('\\*') || (grpMatch && skipGroups.has(grpMatch[1])))) {
        skipDepth = depth;
      }
      continue;
    }
    if (ch === '}') {
      if (skipDepth === depth) skipDepth = null;
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (skipDepth !== null) continue;

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === '\\' || next === '{' || next === '}') {
        out += next;
        i++;
        continue;
      }
      if (next === "'") {
        const hex = input.slice(i + 2, i + 4);
        if (/^[0-9a-f]{2}$/i.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
          continue;
        }
      }
      const ctrlMatch = input.slice(i + 1).match(/^([a-z]+)(-?\d+)? ?/i);
      if (ctrlMatch) {
        const word = ctrlMatch[1];
        const param = ctrlMatch[2];
        if (word === 'par' || word === 'line') out += '\n';
        else if (word === 'tab') out += '\t';
        else if (word === 'u' && param) out += String.fromCharCode(Number(param));
        i += ctrlMatch[0].length;
        continue;
      }
    } else if (ch !== '\r' && ch !== '\n') {
      out += ch;
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

async function textToDocxBuffer(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const paragraphs = lines.map(
    (line) => new Paragraph({ children: [new TextRun({ text: line })] })
  );
  const doc = new Document({
    sections: [{ children: paragraphs.length ? paragraphs : [new Paragraph('')] }],
  });
  return Packer.toBuffer(doc);
}

async function textToPptxBuffer(text, title = 'Document') {
  const pres = new PptxGenJS();
  pres.title = title;
  const raw = String(text || '').trim();
  const sections = raw
    .split(/\n(?=#{1,3}\s)|\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks = [];
  for (const section of sections) {
    if (section.length <= 700) {
      chunks.push(section);
    } else {
      for (let i = 0; i < section.length; i += 700) {
        chunks.push(section.slice(i, i + 700));
      }
    }
  }

  const limited = chunks.slice(0, MAX_PPTX_SLIDES);
  if (limited.length === 0) limited.push('(Dokumen kosong)');

  for (const block of limited) {
    const lines = block.split('\n');
    const headingMatch = lines[0]?.match(/^#{1,3}\s+(.+)$/);
    const slide = pres.addSlide();
    if (headingMatch) {
      slide.addText(headingMatch[1], {
        x: 0.6,
        y: 0.5,
        w: 8.8,
        h: 0.8,
        fontSize: 22,
        bold: true,
        color: '1F2937',
      });
      slide.addText(lines.slice(1).join('\n').trim() || ' ', {
        x: 0.6,
        y: 1.4,
        w: 8.8,
        h: 3.8,
        fontSize: 14,
        color: '374151',
        valign: 'top',
      });
    } else {
      slide.addText(block, {
        x: 0.6,
        y: 0.7,
        w: 8.8,
        h: 4.5,
        fontSize: 15,
        color: '1F2937',
        valign: 'top',
      });
    }
  }

  return Buffer.from(await pres.write({ outputType: 'nodebuffer' }));
}

function collectXmlText(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectXmlText(item, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith('@_')) continue;
      collectXmlText(v, out);
    }
  }
  return out;
}

function extractOdtText(buffer) {
  const zip = new AdmZip(buffer);
  const contentEntry = zip.getEntry('content.xml');
  if (!contentEntry) throw new ConversionError('File ODT tidak valid (content.xml tidak ditemukan).');
  const xml = contentEntry.getData().toString('utf-8');
  return decodeHtmlEntities(
    xml
      .replace(/<\/(text:p|text:h|text:list-item)>/gi, '\n')
      .replace(/<text:tab\s*\/>/gi, '\t')
      .replace(/<text:line-break\s*\/>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractOdpSlides(buffer) {
  const zip = new AdmZip(buffer);
  const contentEntry = zip.getEntry('content.xml');
  if (!contentEntry) throw new ConversionError('File ODP tidak valid (content.xml tidak ditemukan).');
  const xml = contentEntry.getData().toString('utf-8');
  const pageMatches = [...xml.matchAll(/<draw:page\b[^>]*>([\s\S]*?)<\/draw:page>/gi)];
  const slides = (pageMatches.length ? pageMatches.map((m) => m[1]) : [xml]).map((chunk, idx) => {
    const text = decodeHtmlEntities(
      chunk
        .replace(/<\/(text:p|text:h|text:list-item)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
    )
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return `## Slide ${idx + 1}\n${text || '(Kosong)'}`;
  });
  return slides.join('\n\n');
}

function extractPptxSlides(buffer) {
  const zip = new AdmZip(buffer);
  const slideEntries = zip
    .getEntries()
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/i.test(e.entryName))
    .sort((a, b) => {
      const na = Number(a.entryName.match(/slide(\d+)/i)?.[1] || 0);
      const nb = Number(b.entryName.match(/slide(\d+)/i)?.[1] || 0);
      return na - nb;
    });

  if (slideEntries.length === 0) {
    throw new ConversionError('File PPTX tidak memiliki konten slide yang dapat dibaca.');
  }

  return slideEntries
    .map((entry, idx) => {
      const xml = entry.getData().toString('utf-8');
      const text = decodeHtmlEntities(
        xml
          .replace(/<\/a:p>/gi, '\n')
          .replace(/<a:br\s*\/>/gi, '\n')
          .replace(/<[^>]+>/g, '')
      )
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      return `## Slide ${idx + 1}\n${text || '(Kosong)'}`;
    })
    .join('\n\n');
}

function extractEpubHtml(buffer) {
  const zip = new AdmZip(buffer);
  const htmlEntries = zip
    .getEntries()
    .filter((e) => !e.isDirectory && /\.(xhtml|html|htm)$/i.test(e.entryName))
    .filter((e) => !/(toc|nav)\.(xhtml|html)$/i.test(path.basename(e.entryName)))
    .sort((a, b) => a.entryName.localeCompare(b.entryName));

  if (htmlEntries.length === 0) {
    throw new ConversionError('File EPUB tidak berisi halaman HTML/XHTML yang dapat diekstrak.');
  }

  const bodies = htmlEntries.map((entry) => {
    const raw = entry.getData().toString('utf-8');
    const bodyMatch = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    return bodyMatch ? bodyMatch[1] : raw;
  });

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>EPUB Export</title></head><body>\n${bodies.join('\n<hr/>\n')}\n</body></html>`;
}

/**
 * Mengembalikan daftar argumen encoder FFmpeg berdasarkan format audio target.
 */
function getFfmpegAudioArgs(targetExt) {
  switch (targetExt) {
    case 'mp3':
      return ['-vn', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'mp3'];
    case 'aac':
      return ['-vn', '-c:a', 'aac', '-b:a', '192k', '-f', 'adts'];
    case 'm4a':
      return ['-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'ipod'];
    case 'ogg':
      return ['-vn', '-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg'];
    case 'wma':
      return ['-vn', '-c:a', 'wmav2', '-b:a', '128k', '-f', 'asf'];
    case 'wav':
      return ['-vn', '-c:a', 'pcm_s16le', '-f', 'wav'];
    case 'flac':
      return ['-vn', '-c:a', 'flac', '-f', 'flac'];
    case 'alac':
      return ['-vn', '-c:a', 'alac', '-f', 'caf'];
    case 'aiff':
      return ['-vn', '-c:a', 'pcm_s16be', '-f', 'aiff'];
    case 'amr':
      return ['-vn', '-c:a', 'libopencore_amrnb', '-ar', '8000', '-ac', '1', '-b:a', '12.2k', '-f', 'amr'];
    default:
      throw new ConversionError(`Format audio .${targetExt} tidak dikenali.`);
  }
}

/**
 * Mengembalikan daftar argumen encoder FFmpeg berdasarkan format video target.
 */
function getFfmpegVideoArgs(targetExt) {
  switch (targetExt) {
    case 'mp4':
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'];
    case 'mkv':
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'];
    case 'mov':
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'];
    case 'avi':
      return ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'libmp3lame', '-b:a', '128k'];
    case 'wmv':
      return ['-c:v', 'wmv2', '-q:v', '5', '-c:a', 'wmav2', '-b:a', '128k'];
    case 'webm':
      return ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '800k', '-c:a', 'libvorbis', '-b:a', '128k'];
    case 'flv':
      return ['-c:v', 'flv', '-q:v', '5', '-c:a', 'libmp3lame', '-ar', '44100', '-b:a', '128k'];
    case '3gp':
      return ['-vf', 'scale=352:288:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '48k'];
    case 'mpeg':
    case 'mpg':
      return ['-c:v', 'mpeg2video', '-q:v', '5', '-c:a', 'mp2', '-b:a', '128k'];
    case 'gif':
      return ['-t', '12', '-vf', 'fps=10,scale=480:-1:flags=fast_bilinear,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse', '-loop', '0'];
    case 'webp':
      return ['-t', '12', '-sws_flags', 'fast_bilinear', '-vcodec', 'libwebp', '-vf', 'fps=10,scale=480:-1:flags=fast_bilinear', '-loop', '0', '-compression_level', '0', '-an', '-q:v', '55'];
    default:
      throw new ConversionError(`Format video .${targetExt} tidak dikenali.`);
  }
}

async function convertMediaViaFfmpeg(inputBuffer, sourceExt, targetExt) {
  if (!ffmpegPath) throw new ConversionError('Binary ffmpeg-static tidak tersedia di server.');

  const uid = crypto.randomBytes(8).toString('hex');
  const tmpDir = os.tmpdir();
  const inPath = path.join(tmpDir, `conv_in_${uid}.${sourceExt}`);
  const outPath = path.join(tmpDir, `conv_out_${uid}.${targetExt}`);

  try {
    await fs.writeFile(inPath, inputBuffer);
    const isAudioTarget = AUDIO_FORMATS.includes(targetExt);
    const codecArgs = isAudioTarget ? getFfmpegAudioArgs(targetExt) : getFfmpegVideoArgs(targetExt);

    try {
      await runCommand(ffmpegPath, ['-nostdin', '-y', '-loglevel', 'error', '-threads', '1', '-i', inPath, ...codecArgs, outPath]);
    } catch (err) {
      if (isAudioTarget && /matches no streams|does not contain any stream|Output file #0 does not contain/i.test(err.message)) {
        throw new ConversionError('Video ini tidak memiliki track audio sehingga tidak bisa diekstrak menjadi file suara.');
      }
      throw err;
    }

    return await fs.readFile(outPath);
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPath).catch(() => {});
  }
}

/**
 * Mengemas PNG 256x256 menjadi file ICO standar Windows (header 22 byte).
 */
function pngBufferToIcoBuffer(pngBuffer) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(1, 4); // count = 1 image
  header[6] = 0; // width 256 (0 = 256)
  header[7] = 0; // height 256
  header[8] = 0; // color palette
  header[9] = 0; // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBuffer.length, 14);
  header.writeUInt32LE(22, 18); // offset
  return Buffer.concat([header, pngBuffer]);
}

async function convertImage(inputBuffer, sourceExt, targetExt) {
  let workingBuffer = inputBuffer;

  // Decode BMP / ICO lewat ffmpeg-static ke PNG terlebih dahulu karena sharp tidak mendukung BMP/ICO langsung
  if (sourceExt === 'bmp' || sourceExt === 'ico') {
    const uid = crypto.randomBytes(8).toString('hex');
    const tmpDir = os.tmpdir();
    const inPath = path.join(tmpDir, `img_in_${uid}.${sourceExt}`);
    const pngPath = path.join(tmpDir, `img_in_${uid}.png`);
    try {
      await fs.writeFile(inPath, inputBuffer);
      await runCommand(ffmpegPath, ['-nostdin', '-y', '-loglevel', 'error', '-i', inPath, '-frames:v', '1', pngPath]);
      workingBuffer = await fs.readFile(pngPath);
    } finally {
      await fs.unlink(inPath).catch(() => {});
      await fs.unlink(pngPath).catch(() => {});
    }
  }

  if (targetExt === 'bmp') {
    const pngBuf = await sharp(workingBuffer).png().toBuffer();
    const uid = crypto.randomBytes(8).toString('hex');
    const tmpDir = os.tmpdir();
    const inPath = path.join(tmpDir, `bmp_in_${uid}.png`);
    const outPath = path.join(tmpDir, `bmp_out_${uid}.bmp`);
    try {
      await fs.writeFile(inPath, pngBuf);
      await runCommand(ffmpegPath, ['-nostdin', '-y', '-loglevel', 'error', '-i', inPath, '-frames:v', '1', outPath]);
      return await fs.readFile(outPath);
    } finally {
      await fs.unlink(inPath).catch(() => {});
      await fs.unlink(outPath).catch(() => {});
    }
  }

  if (targetExt === 'ico') {
    const png256 = await sharp(workingBuffer)
      .resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    return pngBufferToIcoBuffer(png256);
  }

  if (targetExt === 'pdf') {
    const pdfDoc = await PDFDocument.create();
    let embedded;
    if (sourceExt === 'jpg' || sourceExt === 'jpeg') {
      embedded = await pdfDoc.embedJpg(workingBuffer);
    } else {
      const pngBuf = await sharp(workingBuffer).png().toBuffer();
      embedded = await pdfDoc.embedPng(pngBuf);
    }

    let { width, height } = embedded;
    const scale = Math.min(1, MAX_PDF_IMAGE_DIM / Math.max(width, height));
    width *= scale;
    height *= scale;
    const page = pdfDoc.addPage([width, height]);
    page.drawImage(embedded, { x: 0, y: 0, width, height });
    return Buffer.from(await pdfDoc.save());
  }

  const preserveAnim =
    (sourceExt === 'gif' || sourceExt === 'webp') &&
    (targetExt === 'gif' || targetExt === 'webp');
  const pipeline = sharp(workingBuffer, preserveAnim ? { animated: true } : undefined);

  switch (targetExt) {
    case 'jpg':
    case 'jpeg':
      return pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
    case 'png':
      return pipeline.png().toBuffer();
    case 'webp':
      return pipeline.webp({ quality: 88 }).toBuffer();
    case 'gif':
      return pipeline.gif().toBuffer();
    case 'tiff':
    case 'tif':
      return pipeline.tiff().toBuffer();
    default:
      throw new ConversionError(`Format gambar tujuan .${targetExt} tidak didukung.`);
  }
}

async function convertPdfToImage(pdfBuffer, targetExt) {
  const { hasPdftoppm } = await getCliTools();
  if (!hasPdftoppm) {
    throw new ConversionError(
      'Konversi PDF ke gambar membutuhkan utilitas poppler-utils (pdftoppm) yang terpasang di container Docker/Linux.'
    );
  }

  const uid = crypto.randomBytes(8).toString('hex');
  const tmpDir = os.tmpdir();
  const inPath = path.join(tmpDir, `pdf_in_${uid}.pdf`);
  const outPrefix = path.join(tmpDir, `pdf_out_${uid}`);
  const outPngPath = `${outPrefix}.png`;

  try {
    await fs.writeFile(inPath, pdfBuffer);
    await runCommand('pdftoppm', ['-png', '-f', '1', '-l', '1', '-r', '150', '-singlefile', inPath, outPrefix]);
    const pngBuf = await fs.readFile(outPngPath);
    if (targetExt === 'png') return pngBuf;
    return await convertImage(pngBuf, 'png', targetExt);
  } finally {
    await fs.unlink(inPath).catch(() => {});
    await fs.unlink(outPngPath).catch(() => {});
  }
}

async function convertDocumentOrCode(inputBuffer, sourceExt, targetExt, baseName) {
  if (sourceExt === 'pdf' && ['png', 'jpg', 'webp'].includes(targetExt)) {
    return convertPdfToImage(inputBuffer, targetExt);
  }

  const isCode = CODE_FORMATS.includes(sourceExt);
  let plainText = '';
  let htmlContent = '';
  let mdContent = '';

  if (isCode || sourceExt === 'txt') {
    plainText = inputBuffer.toString('utf-8');
  } else if (sourceExt === 'md') {
    mdContent = inputBuffer.toString('utf-8');
    htmlContent = marked.parse(mdContent);
    plainText = htmlToPlainText(htmlContent);
  } else if (sourceExt === 'html' || sourceExt === 'htm') {
    htmlContent = inputBuffer.toString('utf-8');
    plainText = htmlToPlainText(htmlContent);
    mdContent = new TurndownService().turndown(htmlContent);
  } else if (sourceExt === 'rtf') {
    plainText = stripRtf(inputBuffer.toString('latin1'));
  } else if (sourceExt === 'docx') {
    const [htmlRes, textRes] = await Promise.all([
      mammoth.convertToHtml({ buffer: inputBuffer }),
      mammoth.extractRawText({ buffer: inputBuffer }),
    ]);
    htmlContent = htmlRes.value || '';
    plainText = (textRes.value || '').trim();
    mdContent = new TurndownService().turndown(htmlContent);
  } else if (sourceExt === 'odt') {
    plainText = extractOdtText(inputBuffer);
  } else if (sourceExt === 'epub') {
    htmlContent = extractEpubHtml(inputBuffer);
    plainText = htmlToPlainText(htmlContent);
    mdContent = new TurndownService().turndown(htmlContent);
  } else if (sourceExt === 'pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(inputBuffer));
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      plainText = (text || '').trim();
    } finally {
      await pdf.loadingTask?.destroy?.().catch(() => {});
    }
  } else if (sourceExt === 'pptx') {
    mdContent = extractPptxSlides(inputBuffer);
    htmlContent = marked.parse(mdContent);
    plainText = htmlToPlainText(htmlContent);
  } else if (sourceExt === 'odp') {
    mdContent = extractOdpSlides(inputBuffer);
    htmlContent = marked.parse(mdContent);
    plainText = htmlToPlainText(htmlContent);
  }

  switch (targetExt) {
    case 'txt':
      return Buffer.from(plainText, 'utf-8');
    case 'md': {
      if (mdContent) return Buffer.from(mdContent, 'utf-8');
      if (isCode) return Buffer.from(`\`\`\`${sourceExt}\n${plainText}\n\`\`\`\n`, 'utf-8');
      return Buffer.from(plainText, 'utf-8');
    }
    case 'html': {
      if (htmlContent && !isCode) {
        const wrapped = /<html[\s>]/i.test(htmlContent)
          ? htmlContent
          : `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(baseName)}</title><style>body{font-family:sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;line-height:1.6}</style></head><body>\n${htmlContent}\n</body></html>`;
        return Buffer.from(wrapped, 'utf-8');
      }
      const bodyHtml = isCode
        ? `<pre><code>${escapeHtml(plainText)}</code></pre>`
        : `<pre style="white-space:pre-wrap;font-family:sans-serif">${escapeHtml(plainText)}</pre>`;
      return Buffer.from(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(baseName)}</title></head><body>\n${bodyHtml}\n</body></html>`,
        'utf-8'
      );
    }
    case 'rtf':
      return textToRtfBuffer(plainText);
    case 'docx':
      return textToDocxBuffer(plainText);
    case 'pdf':
      return textToPdfBuffer(plainText, { monospace: isCode, title: baseName });
    case 'pptx':
      return textToPptxBuffer(mdContent || plainText, baseName);
    default:
      throw new ConversionError(`Format dokumen tujuan .${targetExt} tidak didukung.`);
  }
}

async function convertSpreadsheet(inputBuffer, sourceExt, targetExt, baseName) {
  const wb =
    sourceExt === 'tsv'
      ? XLSX.read(inputBuffer.toString('utf-8'), { type: 'string', FS: '\t' })
      : XLSX.read(inputBuffer, { type: 'buffer' });

  const sheetNames = wb.SheetNames || [];
  if (sheetNames.length === 0) {
    throw new ConversionError('Spreadsheet tidak memiliki sheet yang dapat dibaca.');
  }
  const firstSheet = wb.Sheets[sheetNames[0]];

  switch (targetExt) {
    case 'xlsx':
    case 'xls':
    case 'ods':
    case 'csv':
    case 'html':
    case 'txt':
      return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: targetExt }));
    case 'tsv':
      return Buffer.from(XLSX.utils.sheet_to_csv(firstSheet, { FS: '\t' }), 'utf-8');
    case 'json': {
      const data =
        sheetNames.length === 1
          ? XLSX.utils.sheet_to_json(firstSheet, { defval: '' })
          : Object.fromEntries(
              sheetNames.map((name) => [name, XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '' })])
            );
      return Buffer.from(JSON.stringify(data, null, 2), 'utf-8');
    }
    case 'pdf': {
      const txtChunks = sheetNames.map((name) => {
        const csvStr = XLSX.utils.sheet_to_csv(wb.Sheets[name], { FS: ' | ' });
        return `=== ${name} ===\n${csvStr}`;
      });
      return textToPdfBuffer(txtChunks.join('\n\n'), { monospace: true, title: baseName });
    }
    default:
      throw new ConversionError(`Format spreadsheet tujuan .${targetExt} tidak didukung.`);
  }
}

function parseIniOrEnv(text, isEnv) {
  const result = {};
  let section = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (!isEnv && line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      if (section && !result[section]) result[section] = {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (section) result[section][key] = val;
    else result[key] = val;
  }
  return result;
}

function flattenToEnvLines(obj, prefix = '', lines = []) {
  if (obj === null || obj === undefined) return lines;
  if (typeof obj !== 'object') {
    const key = (prefix || 'VALUE').replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
    lines.push(`${key}=${String(obj)}`);
    return lines;
  }
  for (const [k, v] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}_${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flattenToEnvLines(v, nextKey, lines);
    } else {
      const safeKey = nextKey.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
      const strVal = Array.isArray(v) ? JSON.stringify(v) : String(v ?? '');
      lines.push(`${safeKey}=${/\s|#/.test(strVal) ? JSON.stringify(strVal) : strVal}`);
    }
  }
  return lines;
}

function objectToIniString(obj) {
  const top = [];
  const sections = [];
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        sections.push(`[${k}]`);
        for (const [sk, sv] of Object.entries(v)) {
          sections.push(`${sk}=${typeof sv === 'object' ? JSON.stringify(sv) : String(sv ?? '')}`);
        }
        sections.push('');
      } else {
        top.push(`${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')}`);
      }
    }
  } else {
    top.push(`value=${JSON.stringify(obj)}`);
  }
  return [...top, '', ...sections].join('\n').trim() + '\n';
}

async function convertDataConfig(inputBuffer, sourceExt, targetExt, baseName) {
  const raw = inputBuffer.toString('utf-8');
  let parsed;

  try {
    if (sourceExt === 'json') {
      parsed = JSON.parse(raw);
    } else if (sourceExt === 'yaml' || sourceExt === 'yml') {
      parsed = yaml.load(raw);
    } else if (sourceExt === 'xml') {
      const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
      parsed = xmlParser.parse(raw);
    } else if (sourceExt === 'ini' || sourceExt === 'cfg') {
      parsed = parseIniOrEnv(raw, false);
    } else if (sourceExt === 'env') {
      parsed = parseIniOrEnv(raw, true);
    }
  } catch (err) {
    throw new ConversionError(`Gagal membaca file .${sourceExt}: ${err.message}`);
  }

  switch (targetExt) {
    case 'json':
      return Buffer.from(JSON.stringify(parsed, null, 2), 'utf-8');
    case 'yaml':
    case 'yml':
      return Buffer.from(yaml.dump(parsed, { noRefs: true }), 'utf-8');
    case 'xml': {
      const builder = new XMLBuilder({ ignoreAttributes: false, format: true });
      const payload =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 1
          ? parsed
          : { root: Array.isArray(parsed) ? { item: parsed } : parsed };
      return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(payload)}`, 'utf-8');
    }
    case 'ini':
    case 'cfg':
      return Buffer.from(objectToIniString(parsed), 'utf-8');
    case 'env':
      return Buffer.from(flattenToEnvLines(parsed).join('\n') + '\n', 'utf-8');
    case 'csv':
    case 'tsv': {
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object'
        ? [parsed]
        : [{ value: parsed }];
      const ws = XLSX.utils.json_to_sheet(rows);
      return Buffer.from(
        XLSX.utils.sheet_to_csv(ws, { FS: targetExt === 'tsv' ? '\t' : ',' }),
        'utf-8'
      );
    }
    case 'txt':
      return Buffer.from(JSON.stringify(parsed, null, 2), 'utf-8');
    case 'html':
      return Buffer.from(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(baseName)}</title></head><body><pre>${escapeHtml(
          JSON.stringify(parsed, null, 2)
        )}</pre></body></html>`,
        'utf-8'
      );
    case 'pdf':
      return textToPdfBuffer(JSON.stringify(parsed, null, 2), { monospace: true, title: baseName });
    default:
      throw new ConversionError(`Format tujuan .${targetExt} tidak didukung untuk data/konfigurasi.`);
  }
}

function assertSafeArchiveEntryPath(destDir, entryRelPath) {
  if (
    !entryRelPath ||
    /^[/\\]/.test(entryRelPath) ||
    /^[a-zA-Z]:/.test(entryRelPath) ||
    path.isAbsolute(entryRelPath)
  ) {
    throw new ConversionError(`Isi arsip mengandung path berbahaya: ${entryRelPath}`);
  }
  const normalized = path.normalize(entryRelPath);
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) {
    throw new ConversionError(`Isi arsip mengandung path berbahaya: ${entryRelPath}`);
  }
  const resolved = path.resolve(destDir, normalized);
  if (!resolved.startsWith(path.resolve(destDir) + path.sep) && resolved !== path.resolve(destDir)) {
    throw new ConversionError(`Isi arsip mengandung path traversal: ${entryRelPath}`);
  }
  return resolved;
}

async function listDirectoryFiles(dir, rootDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listDirectoryFiles(full, rootDir)));
    } else if (entry.isFile()) {
      files.push({ full, rel: path.relative(rootDir, full).replace(/\\/g, '/') });
    }
  }
  return files;
}

/**
 * Membongkar isi buffer arsip (zip, tar, tar.gz, gz, bz2, 7z, rar, iso) ke direktori target dengan validasi keamanan path.
 */
async function unpackArchiveToDir(inputBuffer, sourceExt, unpackDir, workDir, baseName) {
  const { has7z, hasBzip2 } = await getCliTools();
  const src = normalizeExt(sourceExt);

  if (src === 'zip') {
    const zip = new AdmZip(inputBuffer);
    const entries = zip.getEntries();
    if (entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new ConversionError(`Arsip berisi terlalu banyak file (maksimal ${MAX_ARCHIVE_ENTRIES}).`);
    }
    let totalBytes = 0;
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      totalBytes += entry.header.size || 0;
      if (totalBytes > MAX_ARCHIVE_UNPACK_BYTES) {
        throw new ConversionError('Ukuran hasil ekstraksi arsip melebihi batas aman 50 MB.');
      }
      const destPath = assertSafeArchiveEntryPath(unpackDir, entry.entryName);
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.writeFile(destPath, entry.getData());
    }
  } else if (src === 'tar' || src === 'tar.gz') {
    const inArchivePath = path.join(workDir, `in.${src}`);
    await fs.writeFile(inArchivePath, inputBuffer);
    let entryCount = 0;
    let totalBytes = 0;
    await tar.t({
      file: inArchivePath,
      onReadEntry: (entry) => {
        entryCount++;
        totalBytes += entry.size || 0;
        if (entryCount > MAX_ARCHIVE_ENTRIES) {
          throw new ConversionError(`Arsip berisi terlalu banyak file (maksimal ${MAX_ARCHIVE_ENTRIES}).`);
        }
        if (totalBytes > MAX_ARCHIVE_UNPACK_BYTES) {
          throw new ConversionError('Ukuran hasil ekstraksi arsip melebihi batas aman 50 MB.');
        }
        if (entry.path === '.' || entry.path === './') return;
        assertSafeArchiveEntryPath(unpackDir, entry.path);
      },
    });
    await tar.x({ file: inArchivePath, cwd: unpackDir });
  } else if (src === 'gz') {
    const raw = await gunzipAsync(inputBuffer, { maxOutputLength: MAX_ARCHIVE_UNPACK_BYTES });
    await fs.writeFile(path.join(unpackDir, stripSingleExtension(baseName) || 'data'), raw);
  } else if (src === 'bz2') {
    if (!hasBzip2 && !has7z) {
      throw new ConversionError('Ekstraksi .bz2 membutuhkan utilitas bzip2/7z di container Docker/Linux.');
    }
    const clean = stripSingleExtension(baseName) || 'file';
    const inBz2 = path.join(workDir, `${clean}.bz2`);
    await fs.writeFile(inBz2, inputBuffer);
    if (has7z) {
      await runCommand('7z', ['x', '-y', `-o${unpackDir}`, inBz2]);
    } else {
      await runCommand('bzip2', ['-d', '-k', inBz2]);
      await fs.rename(path.join(workDir, clean), path.join(unpackDir, clean));
    }
  } else if (['7z', 'rar', 'iso'].includes(src)) {
    if (!has7z) {
      throw new ConversionError(
        `Ekstraksi .${src} membutuhkan utilitas p7zip-full (7z) di container Docker/Linux.`
      );
    }
    const inPath = path.join(workDir, `in.${src}`);
    await fs.writeFile(inPath, inputBuffer);
    await runCommand('7z', ['x', '-y', `-o${unpackDir}`, inPath]);
  } else {
    throw new ConversionError(`Format arsip .${src} belum didukung untuk ekstraksi.`);
  }

  return { has7z, hasBzip2 };
}

/**
 * Mengekstrak isi arsip (zip, tar, tar.gz, gz, 7z, rar, bz2, iso) ke folder virtual sesuai nama file arsip.
 */
async function extractArchiveBuffer(
  inputBuffer,
  {
    sourceExt,
    archiveName = 'archive',
    maxReturnFiles = 15,
    maxSingleFileBytes = 15 * 1024 * 1024,
  } = {}
) {
  const src = normalizeExt(sourceExt || extractExtFromFileName(archiveName));
  if (!['zip', 'tar', 'gz', 'tar.gz', '7z', 'bz2', 'rar', 'iso'].includes(src)) {
    throw new ConversionError(
      `File *.${src || 'ini'}* bukan arsip yang dapat diekstrak (mendukung .zip, .tar, .gz, .tar.gz, serta .7z/.rar/.bz2/.iso jika 7z tersedia).`
    );
  }

  const folderName = stripSingleExtension(archiveName || 'archive') || 'archive';
  const uid = crypto.randomBytes(8).toString('hex');
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `extract_${uid}_`));
  const unpackDir = path.join(workDir, folderName);
  await fs.mkdir(unpackDir, { recursive: true });

  try {
    await unpackArchiveToDir(inputBuffer, src, unpackDir, workDir, folderName);

    const allFiles = await listDirectoryFiles(unpackDir);
    const cleaned = allFiles.filter((f) => {
      const lower = f.rel.toLowerCase();
      if (lower.startsWith('__macosx/') || lower.includes('/__macosx/')) return false;
      if (/(^|\/)\.ds_store$/i.test(f.rel) || /(^|\/)thumbs\.db$/i.test(f.rel)) return false;
      return true;
    });

    if (cleaned.length === 0) {
      throw new ConversionError('Arsip kosong atau hanya berisi file sistem tersembunyi.');
    }

    // Hindari folder ganda (misal tugas/tugas/file.txt -> tugas/file.txt) jika seluruh isi arsip sudah dibungkus folder bernama sama
    const folderPrefix = `${folderName.toLowerCase()}/`;
    const allPrefixed = cleaned.every((f) => f.rel.toLowerCase().startsWith(folderPrefix));

    const normalizedEntries = cleaned.map((f) => {
      const rel = allPrefixed ? f.rel.slice(folderPrefix.length) : f.rel;
      return {
        full: f.full,
        relativePath: rel,
        folderRelativePath: `${folderName}/${rel}`,
        fileName: path.basename(rel),
      };
    });

    const treeLines = [`📂 ${folderName}/`];
    const files = [];
    let skippedOversizedCount = 0;
    let truncatedCount = 0;
    let totalExtractedBytes = 0;

    for (let i = 0; i < normalizedEntries.length; i++) {
      const item = normalizedEntries[i];
      const st = await fs.stat(item.full);
      totalExtractedBytes += st.size;

      if (i < 40) {
        const sizeLabel =
          st.size >= 1024 * 1024
            ? `${(st.size / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.max(1, Math.round(st.size / 1024))} KB`;
        treeLines.push(`  • ${item.relativePath} (${sizeLabel})`);
      } else if (i === 40) {
        treeLines.push(`  ... dan ${normalizedEntries.length - 40} file lainnya`);
      }

      if (st.size > maxSingleFileBytes) {
        skippedOversizedCount++;
        continue;
      }

      if (files.length >= maxReturnFiles) {
        truncatedCount++;
        continue;
      }

      const buf = await fs.readFile(item.full);
      const ext = extractExtFromFileName(item.fileName);
      files.push({
        fileName: item.fileName,
        relativePath: item.relativePath,
        folderRelativePath: item.folderRelativePath,
        buffer: buf,
        mimetype: MIME_MAP[ext] || 'application/octet-stream',
        size: buf.length,
      });
    }

    return {
      folderName,
      totalFiles: normalizedEntries.length,
      totalBytes: totalExtractedBytes,
      treeText: treeLines.join('\n'),
      files,
      truncatedCount,
      skippedOversizedCount,
    };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Mengompresi file non-arsip ke arsip, atau mengonversi arsip antar format (zip, tar, gz, tar.gz, 7z, bz2).
 */
async function convertArchive(inputBuffer, sourceExt, targetExt, baseName) {
  const isSourceArchive = ['zip', 'tar', 'gz', 'tar.gz', '7z', 'bz2', 'rar', 'iso'].includes(sourceExt);
  const { has7z, hasBzip2 } = await getCliTools();
  const uid = crypto.randomBytes(8).toString('hex');
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `conv_arc_${uid}_`));
  const unpackDir = path.join(workDir, 'unpacked');
  await fs.mkdir(unpackDir, { recursive: true });

  try {
    if (!isSourceArchive) {
      // Kompresi file tunggal langsung ke arsip tujuan
      const singleFileName = `${stripSingleExtension(baseName) || 'file'}.${sourceExt}`;
      const singleFilePath = path.join(unpackDir, singleFileName);
      await fs.writeFile(singleFilePath, inputBuffer);
      return await packDirectoryToArchive(unpackDir, targetExt, workDir, baseName, { has7z, hasBzip2 });
    }

    await unpackArchiveToDir(inputBuffer, sourceExt, unpackDir, workDir, baseName);
    return await packDirectoryToArchive(unpackDir, targetExt, workDir, baseName, { has7z, hasBzip2 });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function packDirectoryToArchive(unpackDir, targetExt, workDir, baseName, { has7z, hasBzip2 }) {
  const files = await listDirectoryFiles(unpackDir);
  if (files.length === 0) {
    throw new ConversionError('Arsip sumber kosong dan tidak memiliki file.');
  }

  if (targetExt === 'zip') {
    const outZip = new AdmZip();
    for (const f of files) {
      const data = await fs.readFile(f.full);
      outZip.addFile(f.rel, data);
    }
    return outZip.toBuffer();
  }

  if (targetExt === 'tar' || targetExt === 'tar.gz') {
    const outPath = path.join(workDir, `out.${targetExt}`);
    await tar.c(
      { gzip: targetExt === 'tar.gz', file: outPath, cwd: unpackDir },
      files.map((f) => f.rel)
    );
    return await fs.readFile(outPath);
  }

  if (targetExt === 'gz') {
    if (files.length === 1) {
      return await gzipAsync(await fs.readFile(files[0].full));
    }
    // Jika arsip punya banyak file, paketkan sebagai tar lalu gzip
    const tarPath = path.join(workDir, 'multi.tar');
    await tar.c({ gzip: false, file: tarPath, cwd: unpackDir }, files.map((f) => f.rel));
    return await gzipAsync(await fs.readFile(tarPath));
  }

  if (targetExt === '7z') {
    if (!has7z) {
      throw new ConversionError('Pembuatan arsip .7z membutuhkan utilitas p7zip-full (7z) di container Docker/Linux.');
    }
    const out7z = path.join(workDir, 'out.7z');
    await runCommand('7z', ['a', '-t7z', '-y', out7z, ...files.map((f) => f.rel)], {
      timeoutMs: 120000,
      cwd: unpackDir,
    });
    return await fs.readFile(out7z);
  }

  if (targetExt === 'bz2') {
    if (!hasBzip2 && !has7z) {
      throw new ConversionError('Pembuatan arsip .bz2 membutuhkan utilitas bzip2/7z di container Docker/Linux.');
    }
    const payloadPath =
      files.length === 1 ? files[0].full : path.join(workDir, `${baseName || 'archive'}.tar`);
    if (files.length > 1) {
      await tar.c({ gzip: false, file: payloadPath, cwd: unpackDir }, files.map((f) => f.rel));
    }
    if (hasBzip2) {
      await runCommand('bzip2', ['-z', '-k', '-f', payloadPath]);
      return await fs.readFile(`${payloadPath}.bz2`);
    }
    const outBz2 = path.join(workDir, 'out.bz2');
    await runCommand('7z', ['a', '-tbzip2', '-y', outBz2, payloadPath]);
    return await fs.readFile(outBz2);
  }

  throw new ConversionError(`Format arsip tujuan .${targetExt} tidak didukung.`);
}

async function convertDatabase(inputBuffer, targetExt) {
  const SQL = await initSqlJs();
  const db = new SQL.Database(new Uint8Array(inputBuffer));

  try {
    const schemaRes = db.exec(
      "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    const tableDefs = (schemaRes[0]?.values || []).map(([name, sql]) => ({
      name: String(name),
      sql: String(sql || ''),
    }));

    if (tableDefs.length === 0) {
      throw new ConversionError('Database SQLite tidak memiliki tabel pengguna.');
    }

    const tablesData = {};
    for (const def of tableDefs) {
      const safeIdent = `"${def.name.replace(/"/g, '""')}"`;
      const q = db.exec(`SELECT * FROM ${safeIdent}`);
      if (!q[0]) {
        tablesData[def.name] = [];
      } else {
        const cols = q[0].columns;
        tablesData[def.name] = q[0].values.map((row) =>
          Object.fromEntries(cols.map((col, idx) => [col, row[idx]]))
        );
      }
    }

    if (targetExt === 'json') {
      return Buffer.from(JSON.stringify(tablesData, null, 2), 'utf-8');
    }

    if (targetExt === 'sql') {
      const sqlLines = [];
      for (const def of tableDefs) {
        if (def.sql) sqlLines.push(`${def.sql};`);
        const safeTable = `"${def.name.replace(/"/g, '""')}"`;
        for (const row of tablesData[def.name]) {
          const cols = Object.keys(row).map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
          const vals = Object.values(row)
            .map((v) => {
              if (v === null || v === undefined) return 'NULL';
              if (typeof v === 'number') return String(v);
              if (v instanceof Uint8Array) return `X'${Buffer.from(v).toString('hex')}'`;
              return `'${String(v).replace(/'/g, "''")}'`;
            })
            .join(', ');
          sqlLines.push(`INSERT INTO ${safeTable} (${cols}) VALUES (${vals});`);
        }
        sqlLines.push('');
      }
      return Buffer.from(sqlLines.join('\n'), 'utf-8');
    }

    if (targetExt === 'xlsx') {
      const wb = XLSX.utils.book_new();
      for (const def of tableDefs) {
        const sheetName = def.name.slice(0, 31);
        const ws = XLSX.utils.json_to_sheet(tablesData[def.name]);
        XLSX.utils.book_append_sheet(wb, ws, sheetName);
      }
      return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    }

    if (targetExt === 'csv') {
      const firstTable = tableDefs[0].name;
      const ws = XLSX.utils.json_to_sheet(tablesData[firstTable]);
      return Buffer.from(XLSX.utils.sheet_to_csv(ws), 'utf-8');
    }

    if (targetExt === 'txt') {
      const parts = tableDefs.map((def) => {
        const rows = tablesData[def.name];
        return `=== TABLE: ${def.name} (${rows.length} baris) ===\n${JSON.stringify(rows, null, 2)}`;
      });
      return Buffer.from(parts.join('\n\n'), 'utf-8');
    }

    throw new ConversionError(`Format tujuan .${targetExt} tidak didukung untuk database SQLite.`);
  } finally {
    db.close();
  }
}

function parseObjToTriangles(objText) {
  const vertices = [];
  const triangles = [];

  for (const rawLine of String(objText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v' && parts.length >= 4) {
      vertices.push([Number(parts[1]) || 0, Number(parts[2]) || 0, Number(parts[3]) || 0]);
    } else if (parts[0] === 'f' && parts.length >= 4) {
      const faceIndices = parts.slice(1).map((tok) => {
        const idx = parseInt(tok.split('/')[0], 10);
        return idx < 0 ? vertices.length + idx : idx - 1;
      });
      for (let i = 1; i + 1 < faceIndices.length; i++) {
        const a = vertices[faceIndices[0]];
        const b = vertices[faceIndices[i]];
        const c = vertices[faceIndices[i + 1]];
        if (a && b && c) triangles.push([a, b, c]);
      }
    }
  }

  if (triangles.length === 0) {
    throw new ConversionError('Model OBJ tidak memiliki face/segitiga yang valid.');
  }
  return triangles;
}

function trianglesToBinaryStl(triangles) {
  const buf = Buffer.alloc(84 + triangles.length * 50);
  buf.write('wa-ai-agent STL export', 0, 'ascii');
  buf.writeUInt32LE(triangles.length, 80);

  for (let i = 0; i < triangles.length; i++) {
    const [a, b, c] = triangles[i];
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    const offset = 84 + i * 50;
    buf.writeFloatLE(nx, offset);
    buf.writeFloatLE(ny, offset + 4);
    buf.writeFloatLE(nz, offset + 8);
    buf.writeFloatLE(a[0], offset + 12);
    buf.writeFloatLE(a[1], offset + 16);
    buf.writeFloatLE(a[2], offset + 20);
    buf.writeFloatLE(b[0], offset + 24);
    buf.writeFloatLE(b[1], offset + 28);
    buf.writeFloatLE(b[2], offset + 32);
    buf.writeFloatLE(c[0], offset + 36);
    buf.writeFloatLE(c[1], offset + 40);
    buf.writeFloatLE(c[2], offset + 44);
    buf.writeUInt16LE(0, offset + 48);
  }
  return buf;
}

function parseStlToTriangles(stlBuffer) {
  const isAscii =
    stlBuffer.length > 15 &&
    stlBuffer.subarray(0, 5).toString('ascii') === 'solid' &&
    stlBuffer.toString('utf-8', 0, Math.min(stlBuffer.length, 4096)).includes('facet');

  const triangles = [];
  if (isAscii) {
    const text = stlBuffer.toString('utf-8');
    const vertexMatches = [...text.matchAll(/vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/g)];
    for (let i = 0; i + 2 < vertexMatches.length; i += 3) {
      triangles.push([
        [Number(vertexMatches[i][1]), Number(vertexMatches[i][2]), Number(vertexMatches[i][3])],
        [Number(vertexMatches[i + 1][1]), Number(vertexMatches[i + 1][2]), Number(vertexMatches[i + 1][3])],
        [Number(vertexMatches[i + 2][1]), Number(vertexMatches[i + 2][2]), Number(vertexMatches[i + 2][3])],
      ]);
    }
  } else if (stlBuffer.length >= 84) {
    const count = stlBuffer.readUInt32LE(80);
    const maxTris = Math.min(count, Math.floor((stlBuffer.length - 84) / 50));
    for (let i = 0; i < maxTris; i++) {
      const off = 84 + i * 50;
      triangles.push([
        [stlBuffer.readFloatLE(off + 12), stlBuffer.readFloatLE(off + 16), stlBuffer.readFloatLE(off + 20)],
        [stlBuffer.readFloatLE(off + 24), stlBuffer.readFloatLE(off + 28), stlBuffer.readFloatLE(off + 32)],
        [stlBuffer.readFloatLE(off + 36), stlBuffer.readFloatLE(off + 40), stlBuffer.readFloatLE(off + 44)],
      ]);
    }
  }

  if (triangles.length === 0) {
    throw new ConversionError('Model STL tidak memiliki geometri segitiga yang valid.');
  }
  return triangles;
}

function trianglesToObjBuffer(triangles) {
  const vertexMap = new Map();
  const vertices = [];
  const faces = [];

  const getIndex = (pt) => {
    const key = `${pt[0]},${pt[1]},${pt[2]}`;
    if (vertexMap.has(key)) return vertexMap.get(key);
    const idx = vertices.length + 1;
    vertices.push(`v ${pt[0]} ${pt[1]} ${pt[2]}`);
    vertexMap.set(key, idx);
    return idx;
  };

  for (const [a, b, c] of triangles) {
    faces.push(`f ${getIndex(a)} ${getIndex(b)} ${getIndex(c)}`);
  }

  return Buffer.from(`# Exported by wa-ai-agent\n${vertices.join('\n')}\n${faces.join('\n')}\n`, 'utf-8');
}

async function convertModel3d(inputBuffer, sourceExt, targetExt) {
  if (sourceExt === 'obj' && targetExt === 'stl') {
    return trianglesToBinaryStl(parseObjToTriangles(inputBuffer.toString('utf-8')));
  }
  if (sourceExt === 'stl' && targetExt === 'obj') {
    return trianglesToObjBuffer(parseStlToTriangles(inputBuffer));
  }
  throw new ConversionError(`Konversi 3D .${sourceExt} ke .${targetExt} tidak didukung.`);
}

async function convertFont(inputBuffer, sourceExt, targetExt) {
  const fromFmt = sourceExt === 'ttf' || sourceExt === 'otf' ? 'sfnt' : sourceExt;
  const toFmt = targetExt === 'ttf' || targetExt === 'otf' ? 'sfnt' : targetExt;
  try {
    const out = await fontverter.convert(inputBuffer, toFmt, fromFmt);
    return Buffer.from(out);
  } catch (err) {
    throw new ConversionError(`Gagal mengonversi font .${sourceExt} ke .${targetExt}: ${err.message}`);
  }
}

/**
 * Mengonversi buffer file dari `sourceExt` ke `targetExt` sesuai kategori logisnya.
 * Melempar ConversionError dengan pesan ramah jika tidak logis atau tidak didukung.
 */
async function convertFileBuffer(inputBuffer, { sourceExt, targetExt, baseName = 'converted' } = {}) {
  const src = normalizeExt(sourceExt);
  const dst = normalizeExt(targetExt);

  if (!src) {
    throw new ConversionError('Format file sumber tidak dapat dikenali. Pastikan file memiliki ekstensi.');
  }
  if (!dst) {
    throw new ConversionError('Sebutkan format tujuan yang diinginkan (misal `/convert pdf` atau `/convert mp3`).');
  }
  if (src === dst) {
    throw new ConversionError(`Format sumber dan tujuan sudah sama (.${src}).`);
  }

  const profile = getFormatProfile(src);
  if (!profile) {
    throw new ConversionError(`Format sumber .${src} belum dikenali oleh sistem konverter.`);
  }

  if (!profile.supported) {
    throw new ConversionError(`File *.${src}* tidak dapat dikonversi: ${profile.note}`);
  }

  const safeTargets = profile.targets.filter((t) => t !== src);
  if (!safeTargets.includes(dst)) {
    const targetProfile = getFormatProfile(dst);
    const dstLabel = targetProfile ? (CATEGORY_LABELS[targetProfile.category] || `.${dst}`) : `.${dst}`;
    const srcLabel = CATEGORY_LABELS[profile.category] || `.${src}`;
    throw new ConversionError(
      `Konversi tidak logis atau tidak didukung: *.${src}* (${srcLabel}) tidak dapat diubah menjadi *.${dst}* (${dstLabel}).\n\n` +
        `Format tujuan yang valid untuk *.${src}*:\n` +
        safeTargets.map((t) => `\`.${t}\``).join(', ')
    );
  }

  let outBuffer;

  if (ARCHIVE_OUTPUT_FORMATS.includes(dst)) {
    outBuffer = await convertArchive(inputBuffer, src, dst, baseName);
  } else if (profile.category === 'audio' || profile.category === 'video') {
    outBuffer = await convertMediaViaFfmpeg(inputBuffer, src, dst);
  } else if (profile.category === 'image') {
    outBuffer = await convertImage(inputBuffer, src, dst);
  } else if (profile.category === 'spreadsheet') {
    outBuffer = await convertSpreadsheet(inputBuffer, src, dst, baseName);
  } else if (profile.category === 'data_config') {
    outBuffer = await convertDataConfig(inputBuffer, src, dst, baseName);
  } else if (profile.category === 'database') {
    outBuffer = await convertDatabase(inputBuffer, dst);
  } else if (profile.category === 'model_3d') {
    outBuffer = await convertModel3d(inputBuffer, src, dst);
  } else if (profile.category === 'font') {
    outBuffer = await convertFont(inputBuffer, src, dst);
  } else {
    outBuffer = await convertDocumentOrCode(inputBuffer, src, dst, baseName);
  }

  const safeBaseInput = String(baseName || 'file')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  let srcSuffixRegex;
  if (src === 'tar.gz') {
    srcSuffixRegex = /\.(?:tar\.gz|tgz)$/i;
  } else if (src === 'jpg' || src === 'jpeg') {
    srcSuffixRegex = /\.(?:jpe?g)$/i;
  } else if (src === 'tif' || src === 'tiff') {
    srcSuffixRegex = /\.(?:tiff?)$/i;
  } else {
    srcSuffixRegex = new RegExp(`\\.${src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  }
  const cleanBase = safeBaseInput.replace(srcSuffixRegex, '').replace(/^\.+/, '') || 'file';
  const fileName = `${cleanBase}.${dst}`;
  const mimetype = MIME_MAP[dst] || 'application/octet-stream';

  return {
    buffer: outBuffer,
    fileName,
    ext: dst,
    mimetype,
    summary: `Berhasil dikonversi: *.${src}* -> *.${dst}* (${(outBuffer.length / 1024).toFixed(1)} KB)`,
  };
}

/**
 * Mengembalikan ringkasan kategori format konversi yang didukung untuk pesan bantuan WhatsApp.
 */
function getSupportedFormatsSummary() {
  return (
    '*Daftar Kategori File Converter*\n\n' +
    '• *Dokumen & E-Book:* `.txt`, `.md`, `.html`, `.rtf`, `.docx`, `.odt`, `.pdf`, `.epub` -> `.txt/.md/.html/.rtf/.docx/.pdf` (`pdf` juga bisa ke `.png/.jpg/.webp`)\n' +
    '• *Spreadsheet:* `.xlsx`, `.xls`, `.ods`, `.csv`, `.tsv`, `.numbers` -> `.xlsx/.xls/.ods/.csv/.tsv/.json/.html/.txt/.pdf`\n' +
    '• *Presentasi:* `.pptx`, `.odp` -> `.txt/.md/.html/.pdf` (dan `.txt/.md/.html` -> `.pptx`)\n' +
    '• *Gambar:* `.jpg`, `.png`, `.gif`, `.webp`, `.bmp`, `.tiff`, `.heic`, `.svg`, `.ico` -> `.jpg/.png/.gif/.webp/.bmp/.tiff/.ico/.pdf`\n' +
    '• *Audio:* `.mp3`, `.aac`, `.ogg`, `.wma`, `.m4a`, `.wav`, `.flac`, `.alac`, `.aiff`, `.amr`\n' +
    '• *Video:* `.mp4`, `.mkv`, `.mov`, `.avi`, `.wmv`, `.webm`, `.flv`, `.3gp`, `.mpeg` (juga bisa ekstrak ke audio & `.gif/.webp`)\n' +
    '• *Data & Kode:* `.json`, `.yaml`, `.yml`, `.xml`, `.ini`, `.cfg`, `.env` & `.py/.js/.ts/.html/.css/.sql/.c/.cpp/.go/.rs` -> `.txt/.md/.html/.pdf`\n' +
    '• *Arsip:* `.zip`, `.tar`, `.gz`, `.tar.gz`, `.7z`, `.bz2` (juga bisa ekstrak `.rar/.iso`)\n' +
    '• *Database, 3D & Font:* `.db/.sqlite` -> `.sql/.json/.csv/.xlsx/.txt` | `.obj <-> .stl` | `.ttf/.otf/.woff/.woff2`\n\n' +
    '_Contoh pakai:_ kirim/reply file lalu ketik `/convert pdf` atau chat biasa _"ubah file ini jadi mp3"_.'
  );
}

export {
  ConversionError,
  MIME_MAP,
  normalizeExt,
  stripSingleExtension,
  extractExtFromFileName,
  getFormatProfile,
  convertFileBuffer,
  extractArchiveBuffer,
  getSupportedFormatsSummary,
};
