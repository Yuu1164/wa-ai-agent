import { pool } from './db.js';

const MAX_NOTES_PER_USER = 200;
const MAX_NOTE_CONTENT_LEN = 4000;
const MAX_NOTE_TITLE_LEN = 200;
const MAX_PROMPT_NOTES = 50;
const MAX_PROMPT_CHARS = 6000;

/**
 * Memastikan `userId` selalu terisi sebelum menjalankan query catatan (menjamin isolasi antar pengguna).
 */
function requireUserId(userId) {
  const clean = String(userId || '').trim();
  if (!clean) {
    throw new Error('[NOTES] userId wajib diisi untuk menjaga isolasi catatan antar pengguna.');
  }
  return clean.slice(0, 128);
}

/**
 * Memformat tanggal catatan ke zona waktu WIB (Asia/Jakarta).
 */
function formatNoteDateWib(dateVal) {
  if (!dateVal) return '';
  try {
    const dt = dateVal instanceof Date ? dateVal : new Date(dateVal);
    if (Number.isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(dt);
  } catch {
    return '';
  }
}

/**
 * Membuat store catatan pribadi per pengguna di atas executor SQL (`pool` TiDB atau adapter tes).
 */
function createNotesStore(dbExecutor) {
  let ensureTablePromise = null;

  async function ensureNotesTable() {
    if (!ensureTablePromise) {
      ensureTablePromise = dbExecutor
        .execute(
          `CREATE TABLE IF NOT EXISTS user_notes (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            user_id VARCHAR(128) NOT NULL,
            note_number INT NOT NULL,
            user_name VARCHAR(120) NOT NULL DEFAULT '',
            title VARCHAR(200) NOT NULL DEFAULT '',
            content TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_user_note_number (user_id, note_number),
            INDEX idx_user_notes_user_num (user_id, note_number)
          )`
        )
        .catch((err) => {
          ensureTablePromise = null;
          throw err;
        });
    }
    await ensureTablePromise;
  }

  async function listUserNotes(userId, { query = '', limit = 50 } = {}) {
    const uid = requireUserId(userId);
    await ensureNotesTable();

    const safeLimit = Math.max(1, Math.min(MAX_NOTES_PER_USER, parseInt(limit, 10) || 50));
    const cleanQuery = String(query || '').trim();

    if (cleanQuery) {
      const pattern = `%${cleanQuery}%`;
      const [rows] = await dbExecutor.execute(
        `SELECT note_number, title, content, created_at, updated_at
         FROM user_notes
         WHERE user_id = ? AND (title LIKE ? OR content LIKE ?)
         ORDER BY note_number ASC
         LIMIT ${safeLimit}`,
        [uid, pattern, pattern]
      );
      return rows;
    }

    const [rows] = await dbExecutor.execute(
      `SELECT note_number, title, content, created_at, updated_at
       FROM user_notes
       WHERE user_id = ?
       ORDER BY note_number ASC
       LIMIT ${safeLimit}`,
      [uid]
    );
    return rows;
  }

  async function createUserNote(userId, { userName = '', title = '', content } = {}) {
    const uid = requireUserId(userId);
    await ensureNotesTable();

    const cleanContent = String(content || '').trim();
    if (!cleanContent) {
      throw new Error('Isi catatan tidak boleh kosong.');
    }
    const finalContent = cleanContent.slice(0, MAX_NOTE_CONTENT_LEN);
    const cleanTitle = String(title || '').trim().slice(0, MAX_NOTE_TITLE_LEN);
    const cleanUserName = String(userName || '').trim().slice(0, 120);

    const [countRows] = await dbExecutor.execute(
      `SELECT COUNT(*) AS total FROM user_notes WHERE user_id = ?`,
      [uid]
    );
    const total = Number(countRows[0]?.total || 0);
    if (total >= MAX_NOTES_PER_USER) {
      throw new Error(
        `Batas maksimal ${MAX_NOTES_PER_USER} catatan pribadi tercapai. Hapus catatan lama dengan /catatan hapus <nomor> terlebih dahulu.`
      );
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const [maxRows] = await dbExecutor.execute(
        `SELECT COALESCE(MAX(note_number), 0) AS max_num FROM user_notes WHERE user_id = ?`,
        [uid]
      );
      const nextNum = Number(maxRows[0]?.max_num || 0) + 1;

      try {
        await dbExecutor.execute(
          `INSERT INTO user_notes (user_id, note_number, user_name, title, content)
           VALUES (?, ?, ?, ?, ?)`,
          [uid, nextNum, cleanUserName, cleanTitle, finalContent]
        );
        return {
          noteNumber: nextNum,
          title: cleanTitle,
          content: finalContent,
        };
      } catch (err) {
        const msg = String(err?.message || '');
        const isDuplicate =
          err?.code === 'ER_DUP_ENTRY' || /duplicate|unique/i.test(msg);
        if (isDuplicate && attempt === 0) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Gagal menyimpan catatan baru. Silakan coba lagi.');
  }

  async function updateUserNote(userId, noteNumber, { title = undefined, content } = {}) {
    const uid = requireUserId(userId);
    await ensureNotesTable();

    const num = parseInt(noteNumber, 10);
    if (!Number.isFinite(num) || num <= 0) {
      return null;
    }

    const cleanContent = String(content || '').trim();
    if (!cleanContent) {
      throw new Error('Isi catatan baru tidak boleh kosong.');
    }
    const finalContent = cleanContent.slice(0, MAX_NOTE_CONTENT_LEN);

    const [existingRows] = await dbExecutor.execute(
      `SELECT note_number, title, content FROM user_notes WHERE user_id = ? AND note_number = ?`,
      [uid, num]
    );
    if (!existingRows || existingRows.length === 0) {
      return null;
    }

    const nextTitle =
      title !== undefined
        ? String(title || '').trim().slice(0, MAX_NOTE_TITLE_LEN)
        : String(existingRows[0].title || '');

    await dbExecutor.execute(
      `UPDATE user_notes SET title = ?, content = ? WHERE user_id = ? AND note_number = ?`,
      [nextTitle, finalContent, uid, num]
    );

    return {
      noteNumber: num,
      title: nextTitle,
      content: finalContent,
    };
  }

  async function deleteUserNote(userId, noteNumber) {
    const uid = requireUserId(userId);
    await ensureNotesTable();

    const num = parseInt(noteNumber, 10);
    if (!Number.isFinite(num) || num <= 0) {
      return null;
    }

    const [existingRows] = await dbExecutor.execute(
      `SELECT note_number, title, content FROM user_notes WHERE user_id = ? AND note_number = ?`,
      [uid, num]
    );
    if (!existingRows || existingRows.length === 0) {
      return null;
    }

    await dbExecutor.execute(
      `DELETE FROM user_notes WHERE user_id = ? AND note_number = ?`,
      [uid, num]
    );

    return {
      noteNumber: existingRows[0].note_number,
      title: existingRows[0].title,
      content: existingRows[0].content,
    };
  }

  async function clearUserNotes(userId) {
    const uid = requireUserId(userId);
    await ensureNotesTable();

    const [res] = await dbExecutor.execute(
      `DELETE FROM user_notes WHERE user_id = ?`,
      [uid]
    );
    return Number(res?.affectedRows ?? res?.changes ?? 0);
  }

  return {
    ensureNotesTable,
    listUserNotes,
    createUserNote,
    updateUserNote,
    deleteUserNote,
    clearUserNotes,
  };
}

/**
 * Memformat daftar catatan pribadi untuk ditampilkan di chat WhatsApp.
 */
function formatNotesList(notes, senderName = '', query = '') {
  const cleanName = String(senderName || '').trim();
  const cleanQuery = String(query || '').trim();

  if (!Array.isArray(notes) || notes.length === 0) {
    if (cleanQuery) {
      return `Tidak ditemukan catatanmu yang cocok dengan kata kunci *"${cleanQuery}"*.`;
    }
    return (
      'Kamu belum memiliki catatan tersimpan.\n\n' +
      '_Cara buat catatan:_\n' +
      '• Ketik `/catat <isi catatan>` atau `/catatan tambah <isi>`, *atau*\n' +
      '• Langsung chat AI: _"mau buat catatan: jadwal meeting besok jam 10"_'
    );
  }

  const headerName = cleanName ? ` (${cleanName})` : '';
  const headerFilter = cleanQuery ? ` — Pencarian: "${cleanQuery}"` : '';
  const lines = [`*Catatan Pribadi${headerName}${headerFilter}*\n`];

  for (const note of notes) {
    const titlePart = note.title ? ` *${note.title}* —` : '';
    const datePart = formatNoteDateWib(note.updated_at || note.created_at);
    const timeSuffix = datePart ? `\n  _${datePart} WIB_` : '';
    lines.push(`*#${note.note_number}*${titlePart} ${note.content}${timeSuffix}`);
  }

  lines.push(
    '\n_Kelola:_ `/catat <isi>` • `/catatan edit <no> <isi baru>` • `/catatan hapus <no>`'
  );

  return lines.join('\n');
}

/**
 * Menyusun catatan milik pengguna aktif sebagai konteks sistem Gemini (terisolasi per user).
 */
function formatNotesForPrompt(notes) {
  const header =
    'CATATAN TERSIMPAN MILIK PENGGUNA SAAT INI (PRIBADI — JANGAN PERNAH BAGIKAN KE PENGGUNA LAIN):';

  if (!Array.isArray(notes) || notes.length === 0) {
    return `${header}\n(Pengguna ini belum memiliki catatan tersimpan.)`;
  }

  const lines = [header];
  let totalChars = header.length;

  for (const note of notes.slice(0, MAX_PROMPT_NOTES)) {
    const titleTag = note.title ? ` [${note.title}]` : '';
    const line = `- #${note.note_number}${titleTag}: ${note.content}`;
    if (totalChars + line.length + 1 > MAX_PROMPT_CHARS) {
      lines.push('... (sebagian catatan dipotong karena batas panjang konteks)');
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  return lines.join('\n');
}

const defaultStore = createNotesStore(pool);
const {
  ensureNotesTable,
  listUserNotes,
  createUserNote,
  updateUserNote,
  deleteUserNote,
  clearUserNotes,
} = defaultStore;

export {
  createNotesStore,
  ensureNotesTable,
  listUserNotes,
  createUserNote,
  updateUserNote,
  deleteUserNote,
  clearUserNotes,
  formatNotesList,
  formatNotesForPrompt,
};
