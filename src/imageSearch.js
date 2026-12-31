import sharp from 'sharp';
import { ConversionError, MIME_MAP, normalizeExt } from './fileUtils.js';

sharp.cache(false);
sharp.concurrency(1);

const MAX_IMAGE_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 1024 * 1024;
const MIN_IMAGE_DIM = 64;
const USER_AGENT = 'Mozilla/5.0 (compatible; WA-Agent-ImageFetcher/1.0)';

const OUTPUT_FORMAT_ALIASES = {
  '': 'image',
  image: 'image',
  foto: 'image',
  photo: 'image',
  gambar: 'image',
  pic: 'image',
  sticker: 'sticker',
  stiker: 'sticker',
  hd: 'hd',
  upscale: 'hd',
  enhance: 'hd',
  jpeg: 'jpg',
  tif: 'tiff',
};

const SUPPORTED_TARGET_EXTS = new Set(['png', 'jpg', 'webp', 'pdf', 'ico', 'bmp', 'tiff', 'gif']);

/**
 * Memastikan URL adalah HTTP/HTTPS publik dan bukan alamat lokal/privat (perlindungan SSRF).
 */
function isSafePublicHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;

  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::'
  ) {
    return false;
  }

  let ipv4Target = host;
  if (host.includes(':')) {
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return false;
    }
    const mappedMatch = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (!mappedMatch) {
      return true;
    }
    ipv4Target = mappedMatch[1];
  }

  const ipv4Match = ipv4Target.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) return false;
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Mengubah query atau nama input menjadi slug nama file dasar yang bersih.
 */
function buildSearchBaseName(rawNameOrQuery = '') {
  const cleaned = String(rawNameOrQuery || '')
    .trim()
    .toLowerCase()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 60)
    .replace(/[_.-]+$/g, '');
  return cleaned || 'image_search';
}

/**
 * Menormalkan format output yang diminta pengguna menjadi 'image', 'sticker', 'hd', atau ekstensi raster/PDF valid.
 */
function normalizeOutputFormat(rawFormat = '') {
  const key = String(rawFormat || '')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '');
  if (key in OUTPUT_FORMAT_ALIASES) {
    return OUTPUT_FORMAT_ALIASES[key];
  }
  const ext = normalizeExt(key);
  if (ext === 'jpeg') return 'jpg';
  if (ext === 'tif') return 'tiff';
  if (SUPPORTED_TARGET_EXTS.has(ext)) return ext;
  return 'image';
}

/**
 * Mengunduh konten URL publik dengan validasi SSRF dan batas ukuran byte agar RAM aman.
 */
async function fetchBufferWithLimit(
  url,
  {
    maxBytes = MAX_IMAGE_DOWNLOAD_BYTES,
    timeoutMs = 10000,
    accept = 'image/*,*/*;q=0.8',
    referer = '',
    fetchImpl = fetch,
  } = {}
) {
  if (!isSafePublicHttpUrl(url)) {
    throw new Error('URL tidak aman atau bukan HTTP/HTTPS publik.');
  }

  const headers = {
    Accept: accept,
    'User-Agent': USER_AGENT,
    ...(referer && isSafePublicHttpUrl(referer) ? { Referer: referer } : {}),
  };

  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });

  const finalUrl = response.url || url;
  if (!isSafePublicHttpUrl(finalUrl)) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('URL redirect tidak aman.');
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }

  const lenHeader = response.headers?.get?.('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`Ukuran file melebihi batas ${(maxBytes / (1024 * 1024)).toFixed(1)} MB.`);
  }

  let buffer;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('Ukuran unduhan melebihi batas aman.');
        }
        chunks.push(Buffer.from(value));
      }
    }
    buffer = Buffer.concat(chunks);
  } else {
    const arrBuf = await response.arrayBuffer();
    if (arrBuf.byteLength > maxBytes) {
      throw new Error('Ukuran unduhan melebihi batas aman.');
    }
    buffer = Buffer.from(arrBuf);
  }

  return {
    buffer:
      buffer.byteOffset === 0 && buffer.buffer.byteLength === buffer.byteLength
        ? buffer
        : Buffer.from(Uint8Array.from(buffer).buffer),
    contentType: response.headers?.get?.('content-type') || '',
    finalUrl,
  };
}

/**
 * Mengubah raw item dari provider pencarian gambar ke struktur kandidat seragam dan tervalidasi URL-nya.
 */
function sanitizeCandidateList(rawItems, provider) {
  const candidates = [];
  for (const item of rawItems) {
    const safeImageUrl = isSafePublicHttpUrl(item.imageUrl) ? item.imageUrl.trim() : '';
    const safeThumbUrl = isSafePublicHttpUrl(item.thumbnailUrl) ? item.thumbnailUrl.trim() : '';
    if (!safeImageUrl && !safeThumbUrl) continue;

    candidates.push({
      title: String(item.title || '').trim(),
      imageUrl: safeImageUrl,
      thumbnailUrl: safeThumbUrl,
      width: Number(item.width || 0),
      height: Number(item.height || 0),
      source: String(item.source || '').trim(),
      pageUrl: isSafePublicHttpUrl(item.pageUrl) ? item.pageUrl.trim() : '',
      provider,
    });
  }
  return candidates;
}

async function querySerperImages(query, apiKey, limit, fetchImpl) {
  const res = await fetchImpl('https://google.serper.dev/images', {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: query, gl: 'id', hl: 'id', num: limit }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Serper HTTP ${res.status}: ${msg.slice(0, 120)}`);
  }
  const data = await res.json();
  const images = Array.isArray(data?.images) ? data.images : [];
  return sanitizeCandidateList(
    images.map((item) => ({
      title: item.title,
      imageUrl: item.imageUrl,
      thumbnailUrl: item.thumbnailUrl,
      width: item.imageWidth || item.width,
      height: item.imageHeight || item.height,
      source: item.domain || item.source,
      pageUrl: item.link,
    })),
    'serper'
  );
}

async function querySerpApiImages(query, apiKey, limit, fetchImpl) {
  const params = new URLSearchParams({
    engine: 'google_images',
    q: query,
    gl: 'id',
    hl: 'id',
    num: String(limit),
    api_key: apiKey,
  });
  const res = await fetchImpl(`https://serpapi.com/search.json?${params.toString()}`, {
    method: 'GET',
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`SerpApi HTTP ${res.status}: ${msg.slice(0, 120)}`);
  }
  const data = await res.json();
  const images = Array.isArray(data?.images_results) ? data.images_results : [];
  return sanitizeCandidateList(
    images.slice(0, limit).map((item) => ({
      title: item.title,
      imageUrl: item.original,
      thumbnailUrl: item.thumbnail,
      width: item.original_width,
      height: item.original_height,
      source: item.source,
      pageUrl: item.link,
    })),
    'serpapi'
  );
}

async function queryBraveImages(query, apiKey, limit, fetchImpl) {
  const params = new URLSearchParams({
    q: query,
    count: String(limit),
  });
  const res = await fetchImpl(`https://api.search.brave.com/res/v1/images/search?${params.toString()}`, {
    method: 'GET',
    headers: {
      'X-Subscription-Token': apiKey,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Brave HTTP ${res.status}: ${msg.slice(0, 120)}`);
  }
  const data = await res.json();
  const results = Array.isArray(data?.results) ? data.results : [];
  return sanitizeCandidateList(
    results.map((item) => ({
      title: item.title,
      imageUrl: item.properties?.url,
      thumbnailUrl: item.thumbnail?.src,
      width: item.properties?.width,
      height: item.properties?.height,
      source: item.source,
      pageUrl: item.url,
    })),
    'brave'
  );
}

async function queryGiphyMedia(query, apiKey, limit, fetchImpl) {
  const params = new URLSearchParams({
    api_key: apiKey,
    q: query.slice(0, 50),
    limit: String(Math.min(20, limit)),
    rating: 'pg-13',
  });
  const res = await fetchImpl(`https://api.giphy.com/v1/gifs/search?${params.toString()}`, {
    method: 'GET',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`GIPHY HTTP ${res.status}: ${msg.slice(0, 120)}`);
  }
  const data = await res.json();
  const items = Array.isArray(data?.data) ? data.data : [];
  return sanitizeCandidateList(
    items.map((item) => ({
      title: item.title,
      imageUrl:
        item.images?.original?.url ||
        item.images?.downsized_medium?.url ||
        item.images?.fixed_height?.url,
      thumbnailUrl:
        item.images?.fixed_height_still?.url ||
        item.images?.downsized_still?.url ||
        item.images?.original_still?.url ||
        item.images?.fixed_height?.url,
      width: item.images?.original?.width || item.images?.fixed_height?.width,
      height: item.images?.original?.height || item.images?.fixed_height?.height,
      source: 'giphy.com',
      pageUrl: item.url || 'https://giphy.com/',
    })),
    'giphy'
  );
}

async function queryKlipyMedia(query, apiKey, limit, fetchImpl) {
  const params = new URLSearchParams({
    q: query,
    limit: String(Math.min(20, limit)),
    locale: 'id_ID',
  });
  const res = await fetchImpl(
    `https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/gifs/search?${params.toString()}`,
    {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
    }
  );
  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`KLIPY HTTP ${res.status}: ${msg.slice(0, 120)}`);
  }
  const data = await res.json();
  const items = Array.isArray(data?.data?.data)
    ? data.data.data
    : Array.isArray(data?.results)
      ? data.results
      : [];
  return sanitizeCandidateList(
    items.map((item) => ({
      title: item.title,
      imageUrl:
        item.file?.hd?.gif?.url ||
        item.file?.md?.gif?.url ||
        item.file?.hd?.webp?.url ||
        item.file?.md?.webp?.url,
      thumbnailUrl:
        item.file?.hd?.jpg?.url || item.file?.md?.jpg?.url || item.file?.md?.gif?.url,
      width: item.file?.hd?.gif?.width || item.file?.md?.gif?.width,
      height: item.file?.hd?.gif?.height || item.file?.md?.gif?.height,
      source: 'klipy.com',
      pageUrl: 'https://klipy.com/',
    })),
    'klipy'
  );
}

/**
 * Mencari kandidat gambar dari provider web (Serper/SerpApi/Brave) atau GIF meme (GIPHY/KLIPY).
 */
async function searchWebImageCandidates(
  query,
  { limit = 10, preferGif = false, fetchImpl = fetch } = {}
) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new ConversionError('Tuliskan deskripsi gambar atau meme yang ingin dicari.');
  }

  const webProviders = [];
  if (process.env.SERPER_API_KEY) {
    webProviders.push({
      name: 'serper',
      fn: () => querySerperImages(cleanQuery, process.env.SERPER_API_KEY, limit, fetchImpl),
    });
  }
  if (process.env.SERPAPI_API_KEY) {
    webProviders.push({
      name: 'serpapi',
      fn: () => querySerpApiImages(cleanQuery, process.env.SERPAPI_API_KEY, limit, fetchImpl),
    });
  }
  if (process.env.BRAVE_SEARCH_API_KEY) {
    webProviders.push({
      name: 'brave',
      fn: () => queryBraveImages(cleanQuery, process.env.BRAVE_SEARCH_API_KEY, limit, fetchImpl),
    });
  }

  const gifProviders = [];
  if (process.env.GIPHY_API_KEY) {
    gifProviders.push({
      name: 'giphy',
      fn: () => queryGiphyMedia(cleanQuery, process.env.GIPHY_API_KEY, limit, fetchImpl),
    });
  }
  if (process.env.KLIPY_API_KEY) {
    gifProviders.push({
      name: 'klipy',
      fn: () => queryKlipyMedia(cleanQuery, process.env.KLIPY_API_KEY, limit, fetchImpl),
    });
  }

  const providers = preferGif ? [...gifProviders, ...webProviders] : [...webProviders, ...gifProviders];

  if (providers.length === 0) {
    throw new ConversionError(
      'Fitur pencarian gambar belum aktif karena SERPER_API_KEY (atau SERPAPI_API_KEY / BRAVE_SEARCH_API_KEY / GIPHY_API_KEY / KLIPY_API_KEY) belum dipasang di Environment Variables.'
    );
  }

  let lastErr = null;
  for (const provider of providers) {
    try {
      const candidates = await provider.fn();
      if (candidates.length > 0) {
        return candidates;
      }
    } catch (err) {
      lastErr = err;
      console.warn(`[IMG-SEARCH] Provider ${provider.name} gagal:`, err.message);
    }
  }

  if (lastErr) {
    throw new ConversionError(
      'Pencarian gambar sedang bermasalah atau kuota API pencarian habis. Coba lagi sebentar ya.'
    );
  }

  throw new ConversionError(
    `Tidak ditemukan gambar yang cocok untuk "${cleanQuery}". Coba deskripsi atau kata kunci yang lebih jelas.`
  );
}

/**
 * Memeriksa dan mengurutkan hingga 8 kandidat gambar dengan Gemini Vision (termasuk pembacaan teks/caption meme secara ketat).
 */
async function rankCandidatesWithVision(
  candidates,
  { query, visualDetail = '', requiredText = '', fetchImpl = fetch } = {}
) {
  const defaultOrder = candidates.map((_, idx) => idx);
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey || candidates.length === 0 || (candidates.length === 1 && !requiredText)) {
    return { matchedIndices: defaultOrder, fallbackIndices: [], hasStrictMatch: false };
  }

  const maxInspect = Math.min(8, candidates.length);
  const inspected = await Promise.all(
    candidates.slice(0, maxInspect).map(async (cand, idx) => {
      const thumbTarget = cand.thumbnailUrl || cand.imageUrl;
      if (!thumbTarget) return null;
      try {
        const { buffer } = await fetchBufferWithLimit(thumbTarget, {
          maxBytes: MAX_THUMBNAIL_BYTES,
          timeoutMs: 4000,
          referer: cand.pageUrl || '',
          fetchImpl,
        });
        const meta = await sharp(buffer, { page: 0 }).metadata();
        if (!meta.width || !meta.height || meta.width < 24 || meta.height < 24) {
          return null;
        }
        const jpegBuf = await sharp(buffer, { page: 0 })
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        return {
          idx,
          title: cand.title,
          base64: jpegBuf.toString('base64'),
        };
      } catch {
        return null;
      }
    })
  );

  const validThumbs = inspected.filter(Boolean);
  if (validThumbs.length === 0) {
    return { matchedIndices: defaultOrder, fallbackIndices: [], hasStrictMatch: false };
  }

  const detailDesc = String(visualDetail || query || '').trim();
  const cleanRequired = String(requiredText || '').trim();
  const titleLines = validThumbs.map((t) => `${t.idx + 1}. ${t.title || '(tanpa judul)'}`).join('\n');
  const captionInstruction = cleanRequired
    ? `SYARAT WAJIB CAPTION: pengguna meminta gambar/meme yang DI DALAM GAMBARNYA TERTULIS teks "${cleanRequired}" (atau kata-kata yang sangat mirip). Baca teks yang tertulis di setiap gambar dengan cermat. PILIH HANYA nomor gambar yang benar-benar memuat teks tersebut dan cocok dengan subjeknya; TOLAK gambar polos tanpa tulisan atau meme dengan caption berbeda.\n`
    : '';
  const promptText =
    `Permintaan gambar pengguna: "${detailDesc}" (query: "${query}").\n` +
    captionInstruction +
    `Berikut ${validThumbs.length} kandidat gambar bernomor beserta judulnya:\n${titleLines}\n\n` +
    'Pilih dan urutkan nomor gambar yang paling cocok secara visual dengan permintaan pengguna dari paling sesuai hingga cukup sesuai (abaikan gambar rusak, watermark/banner kosong, atau subjek melenceng). ' +
    'Jika TIDAK ADA SATU PUN gambar yang benar-benar cocok dengan detail atau caption yang diminta, balas HANYA kata: NONE\n' +
    'Jika ada yang cocok, balas HANYA angka terpisah koma tanpa teks lain (contoh: 3,1).';

  const parts = [{ text: promptText }];
  for (const thumb of validThumbs) {
    parts.push({ text: `Gambar #${thumb.idx + 1}:` });
    parts.push({
      inline_data: {
        mime_type: 'image/jpeg',
        data: thumb.base64,
      },
    });
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(geminiKey)}`;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 48,
        },
      }),
      signal: AbortSignal.timeout(9000),
    });

    if (!response.ok) {
      return { matchedIndices: defaultOrder, fallbackIndices: [], hasStrictMatch: false };
    }

    const data = await response.json().catch(() => ({}));
    const rawReply = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(' ').trim();
    if (/\bNONE\b/i.test(rawReply)) {
      return { matchedIndices: [], fallbackIndices: defaultOrder, hasStrictMatch: false };
    }

    const validSet = new Set(validThumbs.map((t) => t.idx));
    const matchedIndices = [];
    const seen = new Set();

    for (const numStr of rawReply.match(/\d+/g) || []) {
      const zeroIdx = Number(numStr) - 1;
      if (validSet.has(zeroIdx) && !seen.has(zeroIdx)) {
        seen.add(zeroIdx);
        matchedIndices.push(zeroIdx);
      }
    }

    if (matchedIndices.length === 0) {
      return { matchedIndices: [], fallbackIndices: defaultOrder, hasStrictMatch: false };
    }

    const fallbackIndices = defaultOrder.filter((idx) => !seen.has(idx));
    return { matchedIndices, fallbackIndices, hasStrictMatch: true };
  } catch {
    return { matchedIndices: defaultOrder, fallbackIndices: [], hasStrictMatch: false };
  }
}

/**
 * Memvalidasi buffer gambar hasil unduhan dan menormalkan format eksotis ke JPG/PNG agar kompatibel penuh.
 */
async function inspectAndNormalizeRaster(buffer) {
  const meta = await sharp(buffer, { animated: true }).metadata();
  const width = Number(meta.width || 0);
  const height = Number(meta.height || 0);
  if (width < MIN_IMAGE_DIM || height < MIN_IMAGE_DIM) {
    throw new Error(`Dimensi gambar terlalu kecil (${width}x${height}).`);
  }

  const isAnimated = Boolean(meta.pages && meta.pages > 1);
  const rawFmt = String(meta.format || '').toLowerCase();

  if (rawFmt === 'jpeg') {
    return { buffer, ext: 'jpg', mimetype: MIME_MAP.jpg, width, height, isAnimated: false };
  }
  if (rawFmt === 'png' || rawFmt === 'webp' || rawFmt === 'gif' || rawFmt === 'tiff') {
    return { buffer, ext: rawFmt, mimetype: MIME_MAP[rawFmt], width, height, isAnimated };
  }

  const usePng = Boolean(meta.hasAlpha);
  const outExt = usePng ? 'png' : 'jpg';
  const normalizedBuf = usePng
    ? await sharp(buffer).png({ compressionLevel: 6 }).toBuffer()
    : await sharp(buffer).jpeg({ quality: 92, mozjpeg: true }).toBuffer();

  return {
    buffer: normalizedBuf,
    ext: outExt,
    mimetype: MIME_MAP[outExt],
    width,
    height,
    isAnimated: false,
  };
}

/**
 * Mengunduh gambar dengan prioritas kandidat terpilih (full-res lalu thumbnail-nya agar tidak melenceng ke kandidat acak).
 */
async function downloadValidatedImage(
  candidates,
  rankingOrIndices,
  { excludeUrls = [], fetchImpl = fetch } = {}
) {
  let matchedIndices;
  let fallbackIndices;
  let hasStrictMatch;

  if (Array.isArray(rankingOrIndices)) {
    matchedIndices =
      rankingOrIndices.length > 0 ? rankingOrIndices : candidates.map((_, idx) => idx);
    fallbackIndices = [];
    hasStrictMatch = false;
  } else if (rankingOrIndices && typeof rankingOrIndices === 'object') {
    matchedIndices = Array.isArray(rankingOrIndices.matchedIndices)
      ? rankingOrIndices.matchedIndices
      : [];
    fallbackIndices = Array.isArray(rankingOrIndices.fallbackIndices)
      ? rankingOrIndices.fallbackIndices
      : [];
    hasStrictMatch = Boolean(rankingOrIndices.hasStrictMatch);
  } else {
    matchedIndices = candidates.map((_, idx) => idx);
    fallbackIndices = [];
    hasStrictMatch = false;
  }

  const excludeSet = new Set(
    (Array.isArray(excludeUrls) ? excludeUrls : [...(excludeUrls || [])]).filter(Boolean)
  );

  const tryDownloadPool = async (indices, fromMatchedPool) => {
    for (const passField of ['imageUrl', 'thumbnailUrl']) {
      for (const idx of indices) {
        const cand = candidates[idx];
        if (!cand) continue;
        const targetUrl = cand[passField];
        if (!targetUrl) continue;
        if (
          excludeSet.has(targetUrl) ||
          (cand.imageUrl && excludeSet.has(cand.imageUrl)) ||
          (cand.thumbnailUrl && excludeSet.has(cand.thumbnailUrl))
        ) {
          continue;
        }

        try {
          const maxBytes = passField === 'imageUrl' ? MAX_IMAGE_DOWNLOAD_BYTES : MAX_THUMBNAIL_BYTES;
          const timeoutMs = passField === 'imageUrl' ? 10000 : 5000;
          let referer = cand.pageUrl || '';
          if (!referer) {
            try {
              referer = `${new URL(targetUrl).origin}/`;
            } catch {
              referer = '';
            }
          }
          const { buffer } = await fetchBufferWithLimit(targetUrl, {
            maxBytes,
            timeoutMs,
            referer,
            fetchImpl,
          });
          const inspected = await inspectAndNormalizeRaster(buffer);
          return {
            ...inspected,
            title: cand.title,
            source: cand.source,
            provider: cand.provider,
            url: targetUrl,
            primaryUrl: cand.imageUrl || targetUrl,
            thumbnailUrl: cand.thumbnailUrl || '',
            matchedStrictly: Boolean(fromMatchedPool && hasStrictMatch),
          };
        } catch {
          // Lanjut ke kandidat/thumbnail berikutnya dalam pool ini
        }
      }
    }
    return null;
  };

  const matchedResult = await tryDownloadPool(matchedIndices, true);
  if (matchedResult) {
    return matchedResult;
  }

  const fallbackResult = await tryDownloadPool(fallbackIndices, false);
  if (fallbackResult) {
    return fallbackResult;
  }

  throw new ConversionError(
    'Semua sumber gambar gagal diunduh atau diblokir oleh situs asal. Coba pakai kata kunci atau detail yang lebih spesifik ya.'
  );
}

/**
 * Menyusun query cadangan otomatis (misal mengapit caption wajib dengan tanda kutip ganda).
 */
function buildAutoAltQuery(primaryQuery, altQuery = '', requiredText = '') {
  const cleanPrimary = String(primaryQuery || '').trim();
  const cleanAlt = String(altQuery || '').trim();
  if (cleanAlt && cleanAlt.toLowerCase() !== cleanPrimary.toLowerCase()) {
    return cleanAlt;
  }
  const cleanReq = String(requiredText || '').trim();
  if (cleanReq && !cleanPrimary.includes(`"${cleanReq}"`)) {
    const escapedReq = cleanReq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = cleanPrimary.replace(new RegExp(escapedReq, 'ig'), '').trim();
    return stripped ? `${stripped} "${cleanReq}"` : `meme "${cleanReq}"`;
  }
  return '';
}

/**
 * Menjalankan pencarian gambar/GIF internet -> Vision OCR -> retry alt_query otomatis bila perlu -> unduhan valid.
 */
async function searchAndDownloadWebImage({
  query,
  altQuery = '',
  visualDetail = '',
  requiredText = '',
  preferGif = false,
  excludeUrls = [],
  fetchImpl = fetch,
} = {}) {
  const cleanPrimary = String(query || '').trim();
  const excludeSet = new Set(
    (Array.isArray(excludeUrls) ? excludeUrls : [...(excludeUrls || [])]).filter(Boolean)
  );
  const filterExcluded = (list) =>
    list.filter((c) => {
      if (c.imageUrl && excludeSet.has(c.imageUrl)) return false;
      if (!c.imageUrl && c.thumbnailUrl && excludeSet.has(c.thumbnailUrl)) return false;
      return true;
    });

  const primaryRaw = await searchWebImageCandidates(cleanPrimary, {
    limit: 10,
    preferGif,
    fetchImpl,
  });
  const primaryCandidates = filterExcluded(primaryRaw);
  const primaryRanking = await rankCandidatesWithVision(primaryCandidates, {
    query: cleanPrimary,
    visualDetail,
    requiredText,
    fetchImpl,
  });

  let activeCandidates = primaryCandidates;
  let activeRanking = primaryRanking;

  const secondQuery = buildAutoAltQuery(cleanPrimary, altQuery, requiredText);
  if ((!primaryRanking.hasStrictMatch || primaryCandidates.length === 0) && secondQuery) {
    try {
      const altRaw = await searchWebImageCandidates(secondQuery, {
        limit: 10,
        preferGif,
        fetchImpl,
      });
      const altCandidates = filterExcluded(altRaw);
      if (altCandidates.length > 0) {
        const altRanking = await rankCandidatesWithVision(altCandidates, {
          query: secondQuery,
          visualDetail,
          requiredText,
          fetchImpl,
        });
        if (altRanking.hasStrictMatch || primaryCandidates.length === 0) {
          const seenAltUrls = new Set(altCandidates.map((c) => c.imageUrl || c.thumbnailUrl));
          const extraPrimary = primaryCandidates.filter(
            (c) => !seenAltUrls.has(c.imageUrl || c.thumbnailUrl)
          );
          const offsetFallback = altRanking.fallbackIndices.concat(
            extraPrimary.map((_, i) => altCandidates.length + i)
          );
          activeCandidates = [...altCandidates, ...extraPrimary];
          activeRanking = {
            matchedIndices: altRanking.matchedIndices,
            fallbackIndices: offsetFallback,
            hasStrictMatch: altRanking.hasStrictMatch,
          };
        }
      }
    } catch {
      // Pertahankan kandidat dari query utama bila alt_query gagal
    }
  }

  if (activeCandidates.length === 0) {
    throw new ConversionError(
      'Semua kandidat gambar yang tersedia sudah pernah dikirim. Coba deskripsi atau kata kunci baru ya.'
    );
  }

  const orderedAllIndices = [
    ...activeRanking.matchedIndices,
    ...activeRanking.fallbackIndices,
  ];
  const orderedCandidates = orderedAllIndices
    .map((idx) => activeCandidates[idx])
    .filter(Boolean);

  const downloaded = await downloadValidatedImage(activeCandidates, activeRanking, {
    excludeUrls,
    fetchImpl,
  });

  return {
    ...downloaded,
    candidates: orderedCandidates,
  };
}

export {
  isSafePublicHttpUrl,
  buildSearchBaseName,
  normalizeOutputFormat,
  searchWebImageCandidates,
  rankCandidatesWithVision,
  downloadValidatedImage,
  searchAndDownloadWebImage,
};
