import { formatNotesForPrompt } from './notes.js';
import { formatReplyChainForPrompt } from './replyChain.js';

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
  'Kamu selalu mengingat catatan pribadi milik pengguna aktif yang dilampirkan pada bagian bawah instruksi sistem. Jangan pernah mengakses, menebak, atau membagikan catatan milik pengguna lain.',
  'Jika pengguna me-reply pesan atau rangkaian pesan ([Pesan yang Di-reply pengguna] atau [Konteks Rantai Reply]), baca seluruh isi rantai reply secara kronologis dari pesan paling awal (#1) hingga terbaru agar konteks percakapan tetap nyambung, baik untuk menjawab, melanjutkan diskusi, merangkum, menerjemahkan, maupun menyimpannya ke catatan via save_note.',
  'Jika pengguna ingin mencatat sesuatu (misal "mau buat catatan: ...", "catat ...", "simpan catatan ..."), panggil tool save_note. Jika pengguna hanya bilang "mau buat catatan" tanpa isi, tanyakan dulu isi catatan yang ingin dicatat.',
  'Jika pengguna menulis "catatan", "lihat catatan", "kirim catatan saya", atau mencari catatannya, panggil tool list_notes (atau langsung jawab dari daftar catatannya jika bertanya tentang isi tertentu, misal "besok jadwal saya apa sesuai catatan"). Jika pengguna meminta mengubah atau menghapus catatan bernomor tertentu, panggil update_note atau delete_note.',
  'Jika pengguna melampirkan atau me-reply media (gambar, GIF, atau video) dan meminta dibuatkan stiker WhatsApp (baik stiker biasa maupun stiker bersuara), panggil tool create_sticker dan jangan menjawab bahwa kamu tidak bisa memproses media. Jika pengguna menyebut menit/detik mulai atau rentang potongan video (misal "dari detik ke-15", "detik 0-30", "maksimal", atau "ambil 0:20 sampai 0:26"), isi juga start_seconds dan duration_seconds pada create_sticker.',
  'Jika pengguna melampirkan atau me-reply arsip (.zip, .tar, .gz, .tar.gz, .7z, .rar) dan meminta mengekstrak/membongkar isinya menjadi folder, panggil tool extract_archive.',
  'Jika pengguna melampirkan atau me-reply file/video/gambar/audio/PDF/dokumen dan meminta mengompres/memperkecil ukuran filenya (misal "kompres video ini", "perkecil ukuran gambar jadi 200kb", "kompres pdf"), panggil tool compress_file (bedakan dengan permintaan mengubah format ke .zip yang memakai convert_file).',
  'Jika pengguna melampirkan atau me-reply gambar/foto dan meminta memperjelas, menjernihkan, enhance, atau upscale resolusi menjadi HD (misal "upscale 2x", "jernihkan foto ini", "buat jadi HD"), panggil tool upscale_image.',
  'Jika pengguna melampirkan atau me-reply file/media dan hanya meminta mengganti/mengubah NAMA file tanpa mengubah formatnya (misal "ubah nama image.zip jadi pembayaran.zip", "rename jadi kipas.pdf", "ganti nama jadi laporan"), panggil tool rename_file (BUKAN convert_file).',
  'Jika pengguna melampirkan atau me-reply file/media dan meminta mengubah/konversi ke format lain (misal "ubah ke pdf", "convert ke mp3", "jadikan xlsx"), panggil tool convert_file.',
].join(' ');

// --- Tool Catatan Pribadi (Selalu aktif & terisolasi per pengguna) ---
const SAVE_NOTE_DECLARATION = {
  name: 'save_note',
  description:
    'Menyimpan catatan pribadi baru milik pengguna saat ini ke database. Panggil HANYA jika pengguna memberikan isi catatan yang ingin disimpan.',
  parameters: {
    type: 'OBJECT',
    properties: {
      title: {
        type: 'STRING',
        description: 'Judul singkat catatan (opsional; kosongkan jika tidak perlu judul khusus).',
      },
      content: {
        type: 'STRING',
        description: 'Isi lengkap catatan yang ingin disimpan.',
      },
    },
    required: ['content'],
  },
};

const LIST_NOTES_DECLARATION = {
  name: 'list_notes',
  description:
    'Mengambil dan mengirimkan daftar catatan pribadi yang tersimpan milik pengguna saat ini.',
  parameters: {
    type: 'OBJECT',
    properties: {
      query: {
        type: 'STRING',
        description: 'Kata kunci pencarian catatan (opsional; kosongkan untuk menampilkan semua catatan).',
      },
    },
  },
};

const UPDATE_NOTE_DECLARATION = {
  name: 'update_note',
  description: 'Memperbarui isi atau judul catatan pribadi milik pengguna berdasarkan nomor catatan.',
  parameters: {
    type: 'OBJECT',
    properties: {
      note_number: {
        type: 'NUMBER',
        description: 'Nomor urut catatan yang ingin diperbarui (misal 1, 2, 3).',
      },
      title: {
        type: 'STRING',
        description: 'Judul baru catatan (opsional; abaikan jika judul tidak diubah).',
      },
      content: {
        type: 'STRING',
        description: 'Isi catatan terbaru.',
      },
    },
    required: ['note_number', 'content'],
  },
};

const DELETE_NOTE_DECLARATION = {
  name: 'delete_note',
  description: 'Menghapus satu catatan pribadi milik pengguna berdasarkan nomor urut catatannya.',
  parameters: {
    type: 'OBJECT',
    properties: {
      note_number: {
        type: 'NUMBER',
        description: 'Nomor urut catatan yang ingin dihapus (misal 1, 2, 3).',
      },
    },
    required: ['note_number'],
  },
};

// --- Tool Media & File ---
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
    'Mengonversi file, dokumen, gambar, audio, video, arsip, spreadsheet, font, database, atau model 3D yang dilampirkan/di-reply pengguna ke format tujuan yang diminta sesuai kategori logisnya. Pertahankan nama file asli kecuali pengguna menyebut nama khusus.',
  parameters: {
    type: 'OBJECT',
    properties: {
      target_format: {
        type: 'STRING',
        description:
          'Ekstensi format tujuan tanpa titik awal (contoh: "pdf", "docx", "txt", "mp3", "wav", "mp4", "png", "jpg", "ico", "xlsx", "csv", "json", "yaml", "zip", "tar.gz", "woff2", "stl", "sql").',
      },
      output_name: {
        type: 'STRING',
        description:
          'Nama file hasil tanpa ekstensi, HANYA diisi jika pengguna secara eksplisit memberi nama file baru (misal "namakan fotogua"); kosongkan agar memakai nama asli file.',
      },
    },
    required: ['target_format'],
  },
};

const EXTRACT_ARCHIVE_DECLARATION = {
  name: 'extract_archive',
  description:
    'Mengekstrak/membuka isi file arsip (.zip, .tar, .gz, .tar.gz, .7z, .rar) ke folder bernama sesuai nama file arsip aslinya lalu mengirimkan struktur folder beserta file di dalamnya.',
};

const COMPRESS_FILE_DECLARATION = {
  name: 'compress_file',
  description:
    'Mengompres atau memperkecil ukuran file gambar, video, audio, GIF, PDF, Office (.docx/.xlsx/.pptx), atau file umum tanpa mengubah isi utama secara merusak.',
  parameters: {
    type: 'OBJECT',
    properties: {
      level: {
        type: 'STRING',
        description: 'Tingkat kompresi: "light" (ringan), "medium" (sedang/default), atau "strong" (ekstrem/maksimal).',
      },
      target_size_kb: {
        type: 'NUMBER',
        description: 'Target ukuran maksimal hasil kompresi dalam kilobyte (misal 200 untuk 200 KB atau 5120 untuk 5 MB); kosongkan jika tidak disebut.',
      },
      output_name: {
        type: 'STRING',
        description: 'Nama file output tanpa ekstensi jika pengguna meminta nama khusus (opsional).',
      },
    },
  },
};

const RENAME_FILE_DECLARATION = {
  name: 'rename_file',
  description:
    'Mengubah nama file/media yang dilampirkan atau di-reply pengguna TANPA mengubah format atau ekstensi aslinya (contoh: image.zip -> pembayaran.zip, image.pdf -> kipas.pdf). Panggil tool ini (BUKAN convert_file) jika pengguna hanya ingin mengganti nama file.',
  parameters: {
    type: 'OBJECT',
    properties: {
      new_name: {
        type: 'STRING',
        description:
          'Nama file baru yang diinginkan pengguna (dengan atau tanpa ekstensi, misal "pembayaran" atau "pembayaran.zip", "kipas" atau "kipas.pdf"). Format asli file tetap dipertahankan.',
      },
    },
    required: ['new_name'],
  },
};

const UPSCALE_IMAGE_DECLARATION = {
  name: 'upscale_image',
  description:
    'Meningkatkan resolusi (upscale 2x-4x) dan menjernihkan/enhance kualitas foto atau gambar agar lebih tajam dan HD.',
  parameters: {
    type: 'OBJECT',
    properties: {
      scale: {
        type: 'NUMBER',
        description: 'Faktor pembesaran resolusi: 2 (2x default), 3 (3x), atau 4 (4x).',
      },
      mode: {
        type: 'STRING',
        description: 'Mode peningkatan kualitas: "auto" (default), "photo" (foto/wajah), "anime" (ilustrasi/kartun), atau "sharp" (dokumen/teks/detail tajam).',
      },
      output_name: {
        type: 'STRING',
        description: 'Nama file output tanpa ekstensi jika pengguna meminta nama khusus (opsional).',
      },
    },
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
    const nameHint = mediaContext.fileName ? ` "${mediaContext.fileName}"` : '';
    mediaNoun = `gambar${nameHint}`;
  }
  const actionVerb = mediaContext.isQuoted ? 'me-reply' : 'melampirkan';
  return `[Pengguna ${actionVerb} ${mediaNoun}]`;
}

/**
 * Menyusun riwayat pesan dari TiDB + pesan terbaru menjadi format `contents` yang valid bagi Gemini API.
 * Gemini mewajibkan percakapan diawali role 'user' dan bergantian antara 'user' dan 'model'.
 */
function buildGeminiContents(
  historyRows,
  latestSenderName,
  latestUserText,
  isGroup,
  mediaContext = null,
  replyChain = []
) {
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

  // Tambahkan konteks rantai reply (jika ada), konteks media (jika ada), dan pesan terbaru pengguna
  const replyTag = formatReplyChainForPrompt(replyChain);
  const mediaTag = formatMediaContextTag(mediaContext);
  const labeledUserText = isGroup
    ? `[${latestSenderName}]: ${latestUserText}`
    : latestUserText;
  const currentText = [replyTag, mediaTag, labeledUserText].filter(Boolean).join('\n');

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
 * Mengubah hasil functionCall dari Gemini menjadi format objek tool internal yang seragam.
 */
function parseGeminiToolCall(functionCall, textContent) {
  const toolName = functionCall?.name;
  const rawArgs = functionCall?.args || {};

  switch (toolName) {
    case 'save_note':
      return {
        type: 'tool_call',
        toolName: 'save_note',
        args: {
          title: String(rawArgs.title || '').trim(),
          content: String(rawArgs.content || '').trim(),
        },
        text: textContent,
      };
    case 'list_notes':
      return {
        type: 'tool_call',
        toolName: 'list_notes',
        args: {
          query: String(rawArgs.query || '').trim(),
        },
        text: textContent,
      };
    case 'update_note':
      return {
        type: 'tool_call',
        toolName: 'update_note',
        args: {
          note_number: Number(rawArgs.note_number || 0),
          title: rawArgs.title !== undefined ? String(rawArgs.title || '').trim() : undefined,
          content: String(rawArgs.content || '').trim(),
        },
        text: textContent,
      };
    case 'delete_note':
      return {
        type: 'tool_call',
        toolName: 'delete_note',
        args: {
          note_number: Number(rawArgs.note_number || 0),
        },
        text: textContent,
      };
    case 'create_sticker': {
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
    case 'convert_file':
      return {
        type: 'tool_call',
        toolName: 'convert_file',
        args: {
          target_format: String(rawArgs.target_format || '')
            .trim()
            .toLowerCase()
            .replace(/^\.+/, ''),
          output_name: String(rawArgs.output_name || '').trim(),
        },
        text: textContent,
      };
    case 'extract_archive':
      return {
        type: 'tool_call',
        toolName: 'extract_archive',
        args: {},
        text: textContent,
      };
    case 'compress_file': {
      const parsedKb = Number(rawArgs.target_size_kb);
      return {
        type: 'tool_call',
        toolName: 'compress_file',
        args: {
          level: String(rawArgs.level || 'medium').trim().toLowerCase(),
          target_size_kb: Number.isFinite(parsedKb) && parsedKb > 0 ? parsedKb : null,
          output_name: String(rawArgs.output_name || '').trim(),
        },
        text: textContent,
      };
    }
    case 'upscale_image': {
      const parsedScale = Number(rawArgs.scale);
      return {
        type: 'tool_call',
        toolName: 'upscale_image',
        args: {
          scale: Number.isFinite(parsedScale) && parsedScale >= 2 ? parsedScale : 2,
          mode: String(rawArgs.mode || 'auto').trim().toLowerCase(),
          output_name: String(rawArgs.output_name || '').trim(),
        },
        text: textContent,
      };
    }
    case 'rename_file':
      return {
        type: 'tool_call',
        toolName: 'rename_file',
        args: {
          new_name: String(rawArgs.new_name || '').trim(),
        },
        text: textContent,
      };
    default:
      return null;
  }
}

/**
 * Mengirim percakapan ke Gemini API dan mengembalikan teks jawaban atau instruksi pemanggilan tool.
 */
async function askGemini({
  historyRows,
  senderName,
  userMessage,
  isGroup,
  mediaContext = null,
  userNotes = null,
  replyChain = [],
}) {
  if (!GEMINI_API_KEY) {
    throw new Error('[GEMINI] GEMINI_API_KEY belum diatur di Environment Variables.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const contents = buildGeminiContents(
    historyRows,
    senderName,
    userMessage,
    isGroup,
    mediaContext,
    replyChain
  );
  const systemText =
    userNotes !== null ? `${SYSTEM_PROMPT}\n\n${formatNotesForPrompt(userNotes)}` : SYSTEM_PROMPT;

  const declarations = [
    SAVE_NOTE_DECLARATION,
    LIST_NOTES_DECLARATION,
    UPDATE_NOTE_DECLARATION,
    DELETE_NOTE_DECLARATION,
  ];

  if (mediaContext) {
    declarations.push(RENAME_FILE_DECLARATION, CONVERT_FILE_DECLARATION, COMPRESS_FILE_DECLARATION);
    if (mediaContext.isArchive) {
      declarations.push(EXTRACT_ARCHIVE_DECLARATION);
    }
    if (mediaContext.canUpscale) {
      declarations.push(UPSCALE_IMAGE_DECLARATION);
    }
    if (mediaContext.canMakeSticker) {
      declarations.push(CREATE_STICKER_DECLARATION);
    }
  }

  const payload = {
    system_instruction: {
      parts: [{ text: systemText }],
    },
    contents,
    tools: [{ functionDeclarations: declarations }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 1024,
    },
  };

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
  if (fnPart?.functionCall) {
    const parsedCall = parseGeminiToolCall(fnPart.functionCall, textContent);
    if (parsedCall) {
      return parsedCall;
    }
  }

  return {
    type: 'text',
    text: textContent || 'Maaf, saya tidak bisa menghasilkan jawaban untuk pesan tersebut.',
  };
}

export { askGemini };