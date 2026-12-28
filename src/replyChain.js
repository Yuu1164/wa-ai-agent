import { pool } from './db.js';

const MAX_CACHE_ENTRIES = 1000;
const MAX_DB_ROWS_PER_CHAT = 300;
const PRUNE_EVERY_WRITES = 50;
const MAX_TEXT_LEN = 2000;

/**
 * Membuat store indeks rantai reply multi-level (in-memory LRU + persistensi TiDB).
 */
function createReplyChainStore(dbExecutor) {
  let ensureTablePromise = null;
  const cache = new Map();
  const writeCounters = new Map();

  function getCached(key) {
    if (!cache.has(key)) return null;
    const val = cache.get(key);
    cache.delete(key);
    cache.set(key, val);
    return val;
  }

  function setCached(key, val) {
    if (cache.has(key)) {
      cache.delete(key);
    }
    cache.set(key, val);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
  }

  async function ensureReplyIndexTable() {
    if (!ensureTablePromise) {
      ensureTablePromise = dbExecutor
        .execute(
          `CREATE TABLE IF NOT EXISTS message_reply_index (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            chat_jid VARCHAR(128) NOT NULL,
            msg_id VARCHAR(128) NOT NULL,
            sender_name VARCHAR(120) NOT NULL DEFAULT '',
            sender_jid VARCHAR(128) NOT NULL DEFAULT '',
            message_text TEXT NOT NULL,
            quoted_msg_id VARCHAR(128) DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_chat_msg (chat_jid, msg_id),
            INDEX idx_chat_created (chat_jid, created_at DESC)
          )`
        )
        .catch((err) => {
          ensureTablePromise = null;
          throw err;
        });
    }
    await ensureTablePromise;
  }

  async function maybePruneChat(chatJid) {
    const count = (writeCounters.get(chatJid) || 0) + 1;
    writeCounters.set(chatJid, count);
    if (count % PRUNE_EVERY_WRITES !== 0) return;

    await dbExecutor.execute(
      `DELETE FROM message_reply_index
       WHERE chat_jid = ?
         AND id NOT IN (
           SELECT id FROM (
             SELECT id
             FROM message_reply_index
             WHERE chat_jid = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ${MAX_DB_ROWS_PER_CHAT}
           ) AS recent_reply_rows
         )`,
      [chatJid, chatJid]
    );
  }

  /**
   * Menyimpan satu pesan ke indeks reply (cache LRU + TiDB) tanpa menimpa parent quoted_msg_id yang sudah ada.
   */
  async function recordMessage({
    chatJid,
    msgId,
    senderName = '',
    senderJid = '',
    text = '',
    quotedMsgId = null,
  } = {}) {
    const cJid = String(chatJid || '').trim().slice(0, 128);
    const mId = String(msgId || '').trim().slice(0, 128);
    const cleanText = String(text || '').trim().slice(0, MAX_TEXT_LEN);
    if (!cJid || !mId || !cleanText) return null;

    await ensureReplyIndexTable();

    const sName = String(senderName || '').trim().slice(0, 120);
    const sJid = String(senderJid || '').trim().slice(0, 128);
    const qId = quotedMsgId ? String(quotedMsgId).trim().slice(0, 128) : null;
    const cacheKey = `${cJid}::${mId}`;

    const [existingRows] = await dbExecutor.execute(
      `SELECT id, sender_name, sender_jid, message_text, quoted_msg_id
       FROM message_reply_index
       WHERE chat_jid = ? AND msg_id = ?
       LIMIT 1`,
      [cJid, mId]
    );

    if (existingRows && existingRows.length > 0) {
      const prev = existingRows[0];
      const nextQuoted = prev.quoted_msg_id || qId;
      const nextName =
        prev.sender_name && prev.sender_name !== 'Pengguna' ? prev.sender_name : sName || prev.sender_name;
      const nextJid = prev.sender_jid || sJid;

      if (
        (nextQuoted && !prev.quoted_msg_id) ||
        (nextName && nextName !== prev.sender_name) ||
        (nextJid && !prev.sender_jid)
      ) {
        await dbExecutor.execute(
          `UPDATE message_reply_index
           SET sender_name = ?, sender_jid = ?, quoted_msg_id = ?
           WHERE id = ?`,
          [nextName, nextJid, nextQuoted, prev.id]
        );
      }

      const merged = {
        msgId: mId,
        senderName: nextName || 'Pengguna',
        senderJid: nextJid,
        text: prev.message_text || cleanText,
        quotedMsgId: nextQuoted || null,
      };
      setCached(cacheKey, merged);
      return merged;
    }

    try {
      await dbExecutor.execute(
        `INSERT INTO message_reply_index (chat_jid, msg_id, sender_name, sender_jid, message_text, quoted_msg_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [cJid, mId, sName, sJid, cleanText, qId]
      );
    } catch (err) {
      const errMsg = String(err?.message || '');
      if (err?.code === 'ER_DUP_ENTRY' || /duplicate|unique/i.test(errMsg)) {
        return getMessage(cJid, mId);
      }
      throw err;
    }

    const record = {
      msgId: mId,
      senderName: sName || 'Pengguna',
      senderJid: sJid,
      text: cleanText,
      quotedMsgId: qId,
    };
    setCached(cacheKey, record);
    await maybePruneChat(cJid).catch(() => {});
    return record;
  }

  /**
   * Mengambil satu entri pesan dari cache LRU atau TiDB berdasarkan chatJid dan msgId.
   */
  async function getMessage(chatJid, msgId) {
    const cJid = String(chatJid || '').trim().slice(0, 128);
    const mId = String(msgId || '').trim().slice(0, 128);
    if (!cJid || !mId) return null;

    const cacheKey = `${cJid}::${mId}`;
    const hit = getCached(cacheKey);
    if (hit) return hit;

    await ensureReplyIndexTable();
    const [rows] = await dbExecutor.execute(
      `SELECT msg_id, sender_name, sender_jid, message_text, quoted_msg_id
       FROM message_reply_index
       WHERE chat_jid = ? AND msg_id = ?
       LIMIT 1`,
      [cJid, mId]
    );
    if (!rows || rows.length === 0) return null;

    const row = rows[0];
    const record = {
      msgId: String(row.msg_id),
      senderName: String(row.sender_name || '') || 'Pengguna',
      senderJid: String(row.sender_jid || ''),
      text: String(row.message_text || ''),
      quotedMsgId: row.quoted_msg_id ? String(row.quoted_msg_id) : null,
    };
    setCached(cacheKey, record);
    return record;
  }

  /**
   * Menelusuri rantai reply mundur hingga `maxDepth` level dan mengembalikannya dalam urutan kronologis.
   */
  async function resolveReplyChain(
    chatJid,
    {
      directQuotedMsgId,
      directQuotedSenderName = '',
      directQuotedSenderJid = '',
      directQuotedText = '',
    } = {},
    { maxDepth = 15, maxTotalChars = 6000 } = {}
  ) {
    const cJid = String(chatJid || '').trim().slice(0, 128);
    const rootId = String(directQuotedMsgId || '').trim().slice(0, 128);
    const fallbackText = String(directQuotedText || '').trim().slice(0, MAX_TEXT_LEN);
    const fallbackName = String(directQuotedSenderName || '').trim().slice(0, 120) || 'Pengguna';
    const fallbackJid = String(directQuotedSenderJid || '').trim().slice(0, 128);

    if (!cJid || (!rootId && !fallbackText)) return [];

    const visited = new Set();
    const collected = [];
    let totalChars = 0;

    let current = null;
    if (rootId) {
      visited.add(rootId);
      const stored = await getMessage(cJid, rootId);
      if (stored) {
        current = {
          msgId: stored.msgId,
          senderName:
            stored.senderName && stored.senderName !== 'Pengguna' ? stored.senderName : fallbackName,
          senderJid: stored.senderJid || fallbackJid,
          text: stored.text || fallbackText,
          quotedMsgId: stored.quotedMsgId || null,
        };
      } else if (fallbackText) {
        current = {
          msgId: rootId,
          senderName: fallbackName,
          senderJid: fallbackJid,
          text: fallbackText,
          quotedMsgId: null,
        };
        await recordMessage({
          chatJid: cJid,
          msgId: rootId,
          senderName: fallbackName,
          senderJid: fallbackJid,
          text: fallbackText,
          quotedMsgId: null,
        }).catch(() => {});
      }
    } else if (fallbackText) {
      current = {
        msgId: '',
        senderName: fallbackName,
        senderJid: fallbackJid,
        text: fallbackText,
        quotedMsgId: null,
      };
    }

    if (!current || !current.text) return [];
    collected.push(current);
    totalChars += current.text.length;

    while (current.quotedMsgId && collected.length < maxDepth) {
      const parentId = current.quotedMsgId;
      if (visited.has(parentId)) break;
      visited.add(parentId);

      const parent = await getMessage(cJid, parentId);
      if (!parent || !parent.text) break;
      if (totalChars + parent.text.length > maxTotalChars) break;

      collected.push(parent);
      totalChars += parent.text.length;
      current = parent;
    }

    return collected.reverse();
  }

  return {
    ensureReplyIndexTable,
    recordMessage,
    getMessage,
    resolveReplyChain,
  };
}

/**
 * Memformat rantai reply kronologis menjadi blok konteks yang mudah dipahami Gemini AI.
 */
function formatReplyChainForPrompt(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return '';

  if (chain.length === 1) {
    const item = chain[0];
    return `[Pesan yang Di-reply pengguna:\n[${item.senderName || 'Pengguna'}]: ${item.text}]`;
  }

  const lines = [
    '[Konteks Rantai Reply (berurutan dari pesan paling awal ke pesan yang langsung di-reply):',
  ];
  for (let i = 0; i < chain.length; i++) {
    const item = chain[i];
    const replyMarker = i > 0 ? ` (membalas #${i})` : '';
    lines.push(`${i + 1}. [${item.senderName || 'Pengguna'}]${replyMarker}: ${item.text}`);
  }
  lines.push(']');
  return lines.join('\n');
}

const defaultReplyStore = createReplyChainStore(pool);
const {
  ensureReplyIndexTable,
  recordMessage,
  getMessage,
  resolveReplyChain,
} = defaultReplyStore;

export {
  createReplyChainStore,
  ensureReplyIndexTable,
  recordMessage,
  getMessage,
  resolveReplyChain,
  formatReplyChainForPrompt,
};
