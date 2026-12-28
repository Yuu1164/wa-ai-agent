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
  'Jika pengguna melampirkan atau me-reply media (gambar, GIF, atau video) dan meminta dibuatkan stiker WhatsApp (baik stiker biasa maupun stiker bersuara), panggil tool create_sticker dan jangan menjawab bahwa kamu tidak bisa memproses media. Jika pengguna menyebut menit/detik mulai atau rentang potongan video (misal "dari detik ke-15" atau "ambil 0:20 sampai 0:26"), isi juga start_seconds dan duration_seconds pada create_sticker.',
].join(' ');

// Deklarasi tool Gemini untuk pembuatan stiker (hanya dikirim saat pesan memuat/me-reply media)
const STICKER_TOOL_DECLARATION = {
  functionDeclarations: [
    {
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
              'Lama potongan stiker dalam detik (1 sampai 10, default 6). Jika pengguna menyebut rentang seperti "0:20 sampai 0:26", hitung selisihnya (6). Kosongkan atau isi 6 jika tidak disebutkan.',
          },
        },
        required: ['with_sound'],
      },
    },
  ],
};

/**
 * Menyusun label konteks media ringkas agar AI tahu jenis media yang sedang dilampirkan/di-reply.
 */
function formatMediaContextTag(mediaContext) {
  if (!mediaContext) return '';
  const mediaNoun =
    mediaContext.kind === 'video'
      ? mediaContext.seconds > 0
        ? `video ${mediaContext.seconds} detik`
        : 'video'
      : mediaContext.kind === 'gif'
      ? 'GIF'
      : 'gambar';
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
    payload.tools = [STICKER_TOOL_DECLARATION];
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

  return {
    type: 'text',
    text: textContent || 'Maaf, saya tidak bisa menghasilkan jawaban untuk pesan tersebut.',
  };
}

export { askGemini };