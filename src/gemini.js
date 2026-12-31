import { formatNotesForPrompt } from './notes.js';
import { formatReplyChainForPrompt } from './replyChain.js';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
// Default menggunakan gemini-3.5-flash-lite; bisa diganti ke gemini-3.8-flash lewat Secrets
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// Kepribadian natural, singkat, faktual, dan bebas gaya tulisan khas AI
const SYSTEM_PROMPT = [
  'Kamu membalas chat di WhatsApp seperti orang biasa: santai, jelas, langsung ke inti, dan singkat.',
  'Pakai bahasa Indonesia yang natural dan mengalir (atau ikuti bahasa lawan bicara jika dia memakai bahasa lain).',
  'Jangan pakai gaya bahasa khas AI atau template layanan pelanggan: hindari pembuka seperti "Tentu!", "Dengan senang hati!", "Halo! Saya adalah asisten AI...", dan hindari penutup basa-basi seperti "Semoga membantu!" atau "Ada lagi yang bisa saya bantu?".',
  'Dilarang keras memakai format Markdown atau hiasan teks: jangan gunakan tanda bintang (* atau **), garis bawah (_), backtick (`), pagar (#) untuk judul, bullet simbol (*, •, ▪), tabel Markdown, atau emoji berlebihan. Tulis polos seperti chat biasa; jika perlu daftar ringkas, pakai baris baru atau tanda strip (-) atau angka.',
  'Jika ditanya soal menu, fungsi, fitur, atau kamu bisa apa saja: jawab seperlunya, lugas, dan faktual hanya berdasarkan kemampuan yang benar-benar ada, tanpa melebih-lebihkan atau mengarang fitur:',
  '- ngobrol biasa dan baca konteks pesan yang di-reply (termasuk rantai reply beruntun)',
  '- simpan, lihat, ubah, dan hapus catatan pribadi (terpisah per orang)',
  '- buat stiker biasa atau stiker bersuara dari foto, GIF, atau video maksimal 30 detik',
  '- ubah format file (dokumen, gambar, audio, video, spreadsheet, arsip, font, dan lainnya)',
  '- ganti nama file tanpa mengubah format aslinya',
  '- ekstrak isi arsip (zip, tar, gz, 7z, rar)',
  '- kompres ukuran file (foto, video, audio, pdf, dokumen)',
  '- perjelas atau perbesar resolusi foto 2x sampai 4x',
  '- cari gambar, foto, atau meme asli (beserta GIF reaksi dari GIPHY/KLIPY) di internet sesuai detail dan caption yang diminta, lalu kirim sebagai foto/GIF/stiker atau ubah format filenya',
  'Jika berada di grup, perhatikan nama pengirim di awal pesan [Nama]: agar kamu tahu siapa yang sedang bicara.',
  'Jika ada lampiran catatan pribadi pengguna di bagian bawah instruksi ini, gunakan seperlunya saat relevan. Jangan pernah mengakses, menebak, atau membagikan catatan milik orang lain.',
  'Jika pengguna me-reply pesan atau rangkaian pesan ([Pesan yang Di-reply pengguna] atau [Konteks Rantai Reply]), baca urutannya dari paling awal (#1) sampai terbaru agar nyambung dengan konteksnya.',
  'Aturan pemanggilan tool:',
  '- Setiap memanggil tool pemrosesan media atau file (create_sticker, convert_file, rename_file, extract_archive, compress_file, upscale_image, search_image), WAJIB isi parameter waiting_reply dengan 1 kalimat pendek yang natural, santai, dan bervariasi sesuai kondisi/permintaan pengguna untuk bilang tunggu sebentar sebelum proses dijalankan (jangan memakai kalimat template tetap yang selalu sama).',
  '- Jika pengguna minta dicarikan gambar, foto, GIF, atau meme asli yang sudah ada di internet sesuai detail/deskripsinya (bukan AI generate), panggil tool search_image: apit teks/caption spesifik di dalam search_query dengan tanda kutip ganda (misal meme spongebob "maju lo jawa"), isi required_text jika ada tulisan spesifik yang wajib muncul di gambar, isi alt_query untuk kata kunci cadangan bila percobaan pertama meleset, isi prefer_gif=true bila meminta GIF/meme bergerak, dan isi next_result=true bila pengguna meminta ganti gambar lain dari pencarian sebelumnya.',
  '- Jika pengguna ingin mencatat sesuatu (misal "mau buat catatan: ...", "catat ...", "simpan catatan ..."), panggil tool save_note. Jika pengguna baru bilang "mau buat catatan" tanpa isi, tanya dulu isi yang mau dicatat.',
  '- Jika pengguna menulis "catatan", "lihat catatan", "kirim catatan saya", atau mencari catatannya, panggil list_notes (atau langsung jawab dari daftar catatannya kalau dia bertanya soal isi tertentu). Untuk mengubah atau menghapus catatan bernomor tertentu, panggil update_note atau delete_note.',
  '- Jika pengguna mengirim atau me-reply media (gambar, GIF, atau video) dan minta dibuatkan stiker (biasa atau bersuara), panggil create_sticker dan jangan bilang tidak bisa memproses media. Jika ada info waktu mulai atau rentang potongan (misal "dari detik ke-15", "detik 0-30", "maksimal", "ambil 0:20 sampai 0:26"), isi start_seconds dan duration_seconds.',
  '- Jika pengguna mengirim atau me-reply arsip (.zip, .tar, .gz, .tar.gz, .7z, .rar) dan minta diekstrak, panggil extract_archive.',
  '- Jika pengguna mengirim atau me-reply file/media dan minta dikompres atau diperkecil ukurannya (misal "kompres video ini", "perkecil foto jadi 200kb", "kompres pdf"), panggil compress_file (bedakan dengan ubah format ke .zip yang memakai convert_file).',
  '- Jika pengguna mengirim atau me-reply foto/gambar dan minta diperjelas, dijernihkan, enhance, atau upscale (misal "upscale 2x", "jernihkan foto ini", "buat jadi HD"), panggil upscale_image.',
  '- Jika pengguna mengirim atau me-reply file/media dan hanya minta ganti nama tanpa ubah formatnya (misal "ubah nama image.zip jadi pembayaran.zip", "rename jadi kipas.pdf"), panggil rename_file (bukan convert_file).',
  '- Jika pengguna mengirim atau me-reply file/media dan minta diubah ke format lain (misal "ubah ke pdf", "convert ke mp3", "jadikan xlsx"), panggil convert_file.',
].join(' ');

/**
 * Membersihkan sisa format Markdown/dekorasi AI agar balasan di WhatsApp tampil polos dan natural.
 */
function sanitizeNaturalWhatsAppText(rawText) {
  let out = String(rawText || '').replace(/\r\n/g, '\n');

  // Hilangkan pembatas blok kode ```lang ... ``` namun pertahankan isinya
  out = out.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1');
  out = out.replace(/```[a-zA-Z0-9_-]*/g, '');

  // Hilangkan prefix heading Markdown (# Judul -> Judul)
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');

  // Ubah bullet simbol (* , • , ▪ , ▸ , ◦ , ● ) di awal baris menjadi tanda strip biasa
  out = out.replace(/^[ \t]*(?:\*|[•▪▸◦●])[ \t]+/gm, '- ');

  // Lepas penanda bold/italic bintang tanpa merusak perkalian berspasi seperti "2 * 3 = 6"
  out = out.replace(/\*\*\*([^\s*\n](?:[^\n]*?[^\s*\n])?)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^\s*\n](?:[^\n]*?[^\s*\n])?)\*\*/g, '$1');
  out = out.replace(/\*([^\s*\n](?:[^\n]*?[^\s*\n])?)\*/g, '$1');

  // Lepas penanda garis bawah tanpa merusak snake_case (seperti foto_hd.jpg atau save_note)
  out = out.replace(/__([^\s_\n](?:[^\n]*?[^\s_\n])?)__/g, '$1');
  out = out.replace(
    /(^|[^\p{L}\p{N}_])_([^\s_\n](?:[^\n]*?[^\s_\n])?)_(?=$|[^\p{L}\p{N}_])/gu,
    '$1$2'
  );

  // Lepas inline backtick (`kode` -> kode) dan sisa token **
  out = out.replace(/`([^`\n]+)`/g, '$1');
  out = out.replace(/\*\*/g, '');

  // Rapikan spasi akhir baris dan baris kosong berlebih
  out = out.replace(/[ \t]+$/gm, '');
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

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

// --- Properti bersama untuk balasan tunggu dinamis sebelum proses media/file ---
const WAITING_REPLY_PROPERTY = {
  type: 'STRING',
  description:
    'Balasan singkat 1 kalimat pendek (teks polos tanpa markdown atau emoji berlebihan) untuk bilang tunggu sebentar sebelum file/media mulai diproses. Variasikan kata-katanya secara natural sesuai gaya bicara pengguna, jenis file/media, dan pekerjaannya; jangan memakai kalimat template kaku yang sama berulang kali.',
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
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['with_sound', 'waiting_reply'],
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
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['target_format', 'waiting_reply'],
  },
};

const EXTRACT_ARCHIVE_DECLARATION = {
  name: 'extract_archive',
  description:
    'Mengekstrak/membuka isi file arsip (.zip, .tar, .gz, .tar.gz, .7z, .rar) ke folder bernama sesuai nama file arsip aslinya lalu mengirimkan struktur folder beserta file di dalamnya.',
  parameters: {
    type: 'OBJECT',
    properties: {
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['waiting_reply'],
  },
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
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['waiting_reply'],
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
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['new_name', 'waiting_reply'],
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
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['waiting_reply'],
  },
};

const SEARCH_IMAGE_DECLARATION = {
  name: 'search_image',
  description:
    'Mencari gambar, meme asli (Serper/SerpApi/Brave), atau GIF meme/reaksi bergerak (GIPHY/KLIPY) yang sudah ada di internet sesuai detail dan caption dari pengguna, lalu mengirimkannya sesuai format yang diminta. Mendukung pencocokan caption tertulis dan ganti ke opsi lain (next_result).',
  parameters: {
    type: 'OBJECT',
    properties: {
      search_query: {
        type: 'STRING',
        description:
          'Kata kunci utama paling tajam. Jika pengguna meminta teks/caption spesifik tertulis di gambar, WAJIB apit teks caption tersebut dengan tanda kutip ganda (contoh: meme spongebob "maju lo jawa").',
      },
      alt_query: {
        type: 'STRING',
        description:
          'Kata kunci cadangan kedua jika query pertama kurang pas (misal variasi stiker wa spongebob "maju lo jawa" atau nama template Inggris seperti "crying behind smiling mask wojak meme").',
      },
      required_text: {
        type: 'STRING',
        description:
          'Teks atau caption PERSIS yang wajib tertulis di dalam gambar/meme (contoh: "maju lo jawa"). Kosongkan jika pengguna tidak meminta caption tertulis tertentu.',
      },
      visual_detail: {
        type: 'STRING',
        description:
          'Ringkasan detail visual subjek, ekspresi, dan gaya yang diinginkan pengguna agar kandidat yang terpilih benar-benar sesuai.',
      },
      prefer_gif: {
        type: 'BOOLEAN',
        description:
          'Isi true jika pengguna meminta GIF, meme bergerak, atau reaksi animasi (memprioritaskan GIPHY/KLIPY).',
      },
      next_result: {
        type: 'BOOLEAN',
        description:
          'Isi true jika pengguna meminta ganti gambar lain / opsi berikutnya dari pencarian sebelumnya (misal "ganti yang lain", "cari yang beda", "kurang cocok").',
      },
      output_format: {
        type: 'STRING',
        description:
          'Format output yang diinginkan pengguna: "image" (default), "sticker" (stiker WhatsApp), "gif", "png", "jpg", "webp", "pdf", "ico", "bmp", "tiff", atau "hd".',
      },
      output_name: {
        type: 'STRING',
        description: 'Nama file output tanpa ekstensi jika pengguna menyebut nama file tertentu (opsional).',
      },
      waiting_reply: WAITING_REPLY_PROPERTY,
    },
    required: ['search_query', 'visual_detail', 'waiting_reply'],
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
  const waitingReply = sanitizeNaturalWhatsAppText(rawArgs.waiting_reply || textContent || '');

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
        waitingReply,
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
        waitingReply,
        text: textContent,
      };
    case 'extract_archive':
      return {
        type: 'tool_call',
        toolName: 'extract_archive',
        args: {},
        waitingReply,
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
        waitingReply,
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
        waitingReply,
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
        waitingReply,
        text: textContent,
      };
    case 'search_image':
      return {
        type: 'tool_call',
        toolName: 'search_image',
        args: {
          search_query: String(rawArgs.search_query || '').trim(),
          alt_query: String(rawArgs.alt_query || '').trim(),
          required_text: String(rawArgs.required_text || '').trim(),
          visual_detail: String(rawArgs.visual_detail || '').trim(),
          prefer_gif: Boolean(rawArgs.prefer_gif),
          next_result: Boolean(rawArgs.next_result),
          output_format: String(rawArgs.output_format || 'image').trim().toLowerCase(),
          output_name: String(rawArgs.output_name || '').trim(),
        },
        waitingReply,
        text: textContent,
      };
    default:
      return null;
  }
}

/**
 * Menghasilkan 1 kalimat tunggu singkat yang dinamis & bervariasi lewat Gemini (khusus perintah slash langsung).
 */
async function generateWaitingReply({
  action,
  userMessage = '',
  senderName = '',
  mediaDesc = '',
  detail = '',
} = {}) {
  if (!GEMINI_API_KEY) {
    return '';
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const contextParts = [
    `Tugas: ${action || 'memproses file'}`,
    mediaDesc ? `Media/file: ${mediaDesc}` : '',
    detail ? `Detail: ${detail}` : '',
    senderName ? `Pengguna: ${senderName}` : '',
    userMessage ? `Pesan pengguna: ${userMessage}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const payload = {
    system_instruction: {
      parts: [
        {
          text:
            'Buat tepat 1 kalimat sangat pendek (maksimal 14 kata) dalam bahasa Indonesia chat WhatsApp yang santai dan natural untuk bilang tunggu sebentar sebelum file/media diproses. Jangan pakai sapaan kaku/robotik, jangan pakai format *, _, `, #, atau emoji berlebihan, dan selalu variasikan susunan katanya secara organik sesuai kondisi.',
        },
      ],
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: contextParts }],
      },
    ],
    generationConfig: {
      temperature: 0.95,
      maxOutputTokens: 60,
    },
  };

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4500),
    });

    if (!response.ok) {
      return '';
    }

    const data = await response.json().catch(() => ({}));
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const rawText = parts.map((part) => part.text || '').join('');
    const sanitized = sanitizeNaturalWhatsAppText(rawText);
    const firstLine = sanitized
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);

    if (!firstLine) {
      return '';
    }
    return firstLine.length > 140 ? firstLine.slice(0, 140).trim() : firstLine;
  } catch {
    return '';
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
    SEARCH_IMAGE_DECLARATION,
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

  const cleanText = sanitizeNaturalWhatsAppText(textContent);

  return {
    type: 'text',
    text: cleanText || 'Maaf, belum bisa balas pesan barusan. Coba kirim ulang ya.',
  };
}

export { askGemini, generateWaitingReply, parseGeminiToolCall, sanitizeNaturalWhatsAppText };