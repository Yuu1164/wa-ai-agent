/**
 * Error terkendali untuk penolakan konversi, ekstraksi, kompresi, atau upscale yang tidak valid/tidak didukung.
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
 * Membangun nama file baru sambil MEMPERTAHANKAN format/ekstensi asli file (misal image.zip -> pembayaran.zip).
 */
function buildRenamedFileName(rawNewName, originalExt = '', originalFileName = '') {
  const sanitized = String(rawNewName || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 180)
    .replace(/[.\s]+$/g, '');

  if (!sanitized) {
    throw new ConversionError(
      'Sebutkan nama file baru yang diinginkan (misal `/rename pembayaran` atau _"ubah nama file ini jadi kipas"_).'
    );
  }

  const lowerOrigName = String(originalFileName || '').trim().toLowerCase();
  let origSuffix = '';
  if (lowerOrigName.endsWith('.tar.gz')) {
    origSuffix = 'tar.gz';
  } else if (lowerOrigName.endsWith('.tgz')) {
    origSuffix = 'tgz';
  } else {
    const dotIdx = lowerOrigName.lastIndexOf('.');
    if (dotIdx >= 0 && dotIdx < lowerOrigName.length - 1) {
      origSuffix = lowerOrigName.slice(dotIdx + 1);
    } else {
      origSuffix = normalizeExt(originalExt);
    }
  }

  if (!origSuffix) {
    return sanitized;
  }

  let extRegex;
  if (origSuffix === 'tar.gz' || origSuffix === 'tgz') {
    extRegex = /\.(?:tar\.gz|tgz)$/i;
  } else if (origSuffix === 'jpg' || origSuffix === 'jpeg') {
    extRegex = /\.(?:jpe?g)$/i;
  } else if (origSuffix === 'tif' || origSuffix === 'tiff') {
    extRegex = /\.(?:tiff?)$/i;
  } else {
    extRegex = new RegExp(`\\.${origSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  }

  const cleanBase = sanitized.replace(extRegex, '').replace(/[.\s]+$/g, '').trim();
  if (!cleanBase) {
    throw new ConversionError(
      'Nama file baru tidak boleh kosong. Contoh: `/rename pembayaran` atau `/rename kipas`.'
    );
  }

  return `${cleanBase}.${origSuffix}`;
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
  buildRenamedFileName,
  getSupportedFormatsSummary,
};
