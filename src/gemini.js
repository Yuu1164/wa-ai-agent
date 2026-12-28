const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
// Default menggunakan gemini-3.5-flash-lite; bisa diganti ke gemini-3.8-flash lewat Secrets
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// Instruksi kepribadian & gaya bicara bot di WhatsApp
const SYSTEM_PROMPT = [
  'Kamu adalah asisten AI WhatsApp yang ramah, cerdas, dan ringkas.',
  'Jawab pertanyaan secara langsung, jelas, dan mudah dibaca di layar HP.',
  'Gunakan bahasa Indonesia yang natural (atau ikuti bahasa yang dipakai pengguna).',
  'Jika berada di dalam grup, perhatikan nama pengirim di awal pesan [Nama]: agar kamu tahu siapa yang sedang berbicara.',
  'Hindari format tabel Markdown yang lebar karena sulit dibaca di WhatsApp; gunakan poin singkat jika perlu.',
  'Jika pengguna melampirkan atau me-reply media (gambar, GIF, atau video) dan meminta dibuatkan stiker WhatsApp (baik stiker biasa maupun stiker bersuara), panggil tool create_sticker dan jangan menjawab bahwa kamu tidak bisa memproses media. Jika pengguna menyebut menit/detik mulai atau rentang potongan video (misal "dari detik ke-15", "detik 0-30", "maksimal", atau "ambil 0:20 sampai 0:26"), isi juga start_seconds dan duration_seconds pada create_sticker.',
  'Jika pengguna melampirkan atau me-reply file/media (dokumen, gambar, audio, video, spreadsheet, presentasi, arsip, data/kode, database, font, atau model 3D) dan meminta mengubah/konversi format file ke format lain (misal "ubah ke pdf", "convert ke mp3", "jadikan xlsx", "kompres ke zip"), panggil tool convert_file (berbeda dengan create_sticker yang khusus membuat stiker WhatsApp).',
].join(' ');

// Deklarasi tool Gemini untuk pembuatan stiker & konversi file (hanya dikirim saat pesan memuat/me-reply media)
const CREATE_STICKER_DECLARATION = {
  name: 'create_sticker',
  description:
    'Mengubah gambar, GIF, atau video pendek yang dilampirkan atau di-reply pengguna menjadi stiker WhatsApp. Panggil fungsi ini HANYA jika pengguna meminta media tersebut dibuat menjadi stiker (stiker biasa maupun stiker bersuara).',
  parameters: {
    type: 'OBJECT',
    properties: {
      with_sound: {
        type: 'BOOLEAN',
        description:
          'Isi true jika pengguna meminta stiker bersuara/pakai audio/ada suaranya, atau mengirim video dan minta dijadikan stiker tanpa melarang suara. Isi false jika pengguna meminta stiker tanpa suara/bisu/mute, atau jika medianya gambar/GIF.',
      },
      start_seconds: {
        type: 'NUMBER',
        description:
          'Waktu mulai potongan video dalam detik (misal 15 untuk detik ke-15, 20 untuk 0:20, 75 untuk 1:15). Isi 0 jika pengguna tidak menyebut waktu mulai.',
      },
      duration_seconds: {
        type: 'NUMBER',
        description:
          'Lama potongan stiker (visual dan audio selalu sinkron) dalam detik (1 sampai 30, default 30 atau penuh sesuai durasi video hingga maks 30 detik). Jika pengguna meminta "maksimal", "full", atau tidak menyebut durasi spesifik, isi 30 atau kosongkan agar memakai durasi penuh hingga 30 detik. Jika pengguna menyebut rentang seperti "detik 0-30" atau "0:10 sampai 0:25", hitung selisihnya (misal 30 atau 15) dan JANGAN potong ke 6 atau 10.',
      },
    },
    required: ['with_sound'],
  },
};

const CONVERT_FILE_DECLARATION = {
  name: 'convert_file',
  description:
    'Mengonversi file, dokumen, gambar, audio, video, arsip, spreadsheet, font, database, atau model 3D yang dilampirkan/di-reply pengguna ke format tujuan yang diminta sesuai kategori logisnya. Panggil fungsi ini HANYA jika pengguna meminta konversi format file (misal "ubah ke pdf", "convert ke mp3", "jadikan xlsx", "kompres ke zip").',
  parameters: {
    type: 'OBJECT',
    properties: {
      target_format: {
        type: 'STRING',
        description:
          'Ekstensi format tujuan tanpa titik awal (contoh: "pdf", "docx", "txt", "mp3", "wav", "mp4", "png", "jpg", "ico", "xlsx", "csv", "json", "yaml", "zip", "tar.gz", "woff2", "stl", "sql").',
      },
    },
    required: ['target_format'],
  },
};

/**
 * Menyusun label konteks media ringkas agar AI tahu jenis media/file yang sedang dilampirkan/di-reply.
 */
function formatMediaContextTag(mediaContext) {
  if (!mediaContext) return '';
  let mediaNoun;
  if (mediaContext.kind === 'video') {
    mediaNoun = mediaContext.seconds > 0 ? `video ${mediaContext.seconds} detik` : 'video';
  } else if (mediaContext.kind === 'audio') {
    mediaNoun = mediaContext.seconds > 0 ? `audio ${mediaContext.seconds} detik` : 'audio';
  } else if (mediaContext.kind === 'gif') {
    mediaNoun = 'GIF';
  } else if (mediaContext.kind === 'sticker') {
    mediaNoun = 'stiker WebP';
  } else if (mediaContext.kind === 'document') {
    const nameHint = mediaContext.fileName ? ` "${mediaContext.fileName}"` : '';
    const extHint = mediaContext.ext ? ` (.${mediaContext.ext})` : '';
    mediaNoun = `dokumen/file${nameHint}${extHint}`;
  } else {
    mediaNoun = 'gambar';
  }
  const actionVerb = mediaContext.isQuoted ? 'me-reply' : 'melampirkan';
  return `[Pengguna ${actionVerb} ${mediaNoun}]`;
}

/**
 * Menyusun riwayat pesan dari TiDB + pesan terbaru menjadi format `contents` yang valid bagi Gemini API.
 * Gemini mewajibkan percakapan diawali role 'user' dan bergantian antara 'user' dan 'model'.
 */
function buildGeminiContents(historyRows, latestSenderName, latestUserText, isGroup, mediaContext = null) {
  const rawTurns = [];

  for (const row of historyRows) {
    const formattedText =
      row.role === 'user' && isGroup
        ? `[${row.sender_name}]: ${row.message_text}`
        : row.message_text;

    rawTurns.push({
      role: row.role,
      text: formattedText,
    });
  }

  // Tambahkan pesan terbaru yang barusan dikirim pengguna (+ konteks media jika ada)
  const mediaTag = formatMediaContextTag(mediaContext);
  const labeledUserText = isGroup
    ? `[${latestSenderName}]: ${latestUserText}`
    : latestUserText;
  const currentText = mediaTag ? `${mediaTag}\n${labeledUserText}` : labeledUserText;

  rawTurns.push({
    role: 'user',
    text: currentText,
  });

  // Buang pesan awal jika kebetulan diawali oleh 'model'
  while (rawTurns.length > 0 && rawTurns[0].role !== 'user') {
    rawTurns.shift();
  }

  // Gabungkan pesan berturut-turut dengan role yang sama agar urutan selalu bergantian user <-> model
  const contents = [];
  for (const turn of rawTurns) {
    const lastEntry = contents[contents.length - 1];
    if (lastEntry && lastEntry.role === turn.role) {
      lastEntry.parts[0].text += `\n${turn.text}`;
    } else {
      contents.push({
        role: turn.role,
        parts: [{ text: turn.text }],
      });
    }
  }

  return contents;
}

/**
 * Mengirim percakapan ke Gemini API dan mengembalikan teks jawaban atau instruksi pemanggilan tool.
 */
async function askGemini({ historyRows, senderName, userMessage, isGroup, mediaContext = null }) {
  if (!GEMINI_API_KEY) {
    throw new Error('[GEMINI] GEMINI_API_KEY belum diatur di Environment Variables.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const contents = buildGeminiContents(historyRows, senderName, userMessage, isGroup, mediaContext);

  const payload = {
    system_instruction: {
      parts: [{ text: SYSTEM_PROMPT }],
    },
    contents,
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 1024,
    },
  };

  if (mediaContext) {
    const declarations = mediaContext.canMakeSticker
      ? [CREATE_STICKER_DECLARATION, CONVERT_FILE_DECLARATION]
      : [CONVERT_FILE_DECLARATION];
    payload.tools = [{ functionDeclarations: declarations }];
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    // Batas waktu tunggu maksimal 30 detik agar bot tidak macet
    signal: AbortSignal.timeout(30000),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const errorMsg = data?.error?.message || `HTTP ${response.status}`;
    console.error(`[GEMINI] Error dari API (model: ${GEMINI_MODEL}):`, errorMsg);
    throw new Error(`Gemini API Error: ${errorMsg}`);
  }

  // Ekstrak functionCall atau teks balasan dari kandidat pertama
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const textContent = parts
    .map((part) => part.text || '')
    .join('')
    .trim();

  const fnPart = parts.find((part) => part.functionCall);
  if (fnPart?.functionCall?.name === 'create_sticker') {
    const rawArgs = fnPart.functionCall.args || {};
    const parsedStart = Number(rawArgs.start_seconds);
    const parsedDuration = Number(rawArgs.duration_seconds);

    return {
      type: 'tool_call',
      toolName: 'create_sticker',
      args: {
        with_sound: Boolean(rawArgs.with_sound),
        start_seconds: Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 0,
        duration_seconds:
          rawArgs.duration_seconds !== null &&
          rawArgs.duration_seconds !== undefined &&
          Number.isFinite(parsedDuration) &&
          parsedDuration > 0
            ? parsedDuration
            : null,
      },
      text: textContent,
    };
  }

  if (fnPart?.functionCall?.name === 'convert_file') {
    const rawTarget = String(fnPart.functionCall.args?.target_format || '')
      .trim()
      .toLowerCase()
      .replace(/^\.+/, '');
    return {
      type: 'tool_call',
      toolName: 'convert_file',
      args: {
        target_format: rawTarget,
      },
      text: textContent,
    };
  }

  return {
    type: 'text',
    text: textContent || 'Maaf, saya tidak bisa menghasilkan jawaban untuk pesan tersebut.',
  };
}

export { askGemini };