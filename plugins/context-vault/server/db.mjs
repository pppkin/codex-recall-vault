import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ensureDataDir, resolveDataDir } from "./paths.mjs";
import {
  KIND_VALUES,
  ROLE_VALUES,
  clampInt,
  estimateTokens,
  firstLines,
  likePattern,
  nowIso,
  safeJson,
  sha256,
  validateQuery,
  validateRef,
  validateThreadId,
} from "./util.mjs";

const SCHEMA_VERSION = 1;

function asOptionalString(value) {
  if (value == null) return null;
  return String(value);
}

function placeholders(count) {
  return Array.from({ length: count }, () => "?").join(", ");
}

function ftsQuoteToken(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function buildFtsQuery(query) {
  const tokens = query
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .slice(0, 10);
  const usable = tokens.filter((token) => [...token].length >= 3);
  if (usable.length === 0) return null;
  return usable.map(ftsQuoteToken).join(" AND ");
}

function buildLikeTerms(query) {
  const tokens = query
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .slice(0, 10);
  return tokens.length ? tokens : [query];
}

function snippet(content, query, maxChars = 520) {
  const text = String(content ?? "");
  if (text.length <= maxChars) return text;
  const terms = String(query)
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .slice(0, 4);
  let at = -1;
  for (const term of terms) {
    const index = text.toLowerCase().indexOf(term.toLowerCase());
    if (index >= 0 && (at < 0 || index < at)) at = index;
  }
  if (at < 0) return text.slice(0, maxChars).trimEnd() + "…";
  const start = Math.max(0, at - Math.floor(maxChars / 3));
  const end = Math.min(text.length, start + maxChars);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trimEnd()}${end < text.length ? "…" : ""}`;
}

export class Vault {
  constructor(options = {}) {
    this.dataDir = path.resolve(options.dataDir || resolveDataDir());
    ensureDataDir(this.dataDir);
    this.dbPath =
      options.dbPath === ":memory:"
        ? ":memory:"
        : path.resolve(options.dbPath || path.join(this.dataDir, "vault.sqlite"));
    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
    `);
    if (this.dbPath !== ":memory:") {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
      } catch {
        // Some read-only/odd filesystems do not support WAL. Rollback mode is fine.
      }
    }
    this.migrate();
    if (this.dbPath !== ":memory:") {
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {
        // Best effort.
      }
    }
  }

  close() {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  exec(sql) {
    return this.db.exec(sql);
  }

  get(sql, ...params) {
    return this.db.prepare(sql).get(...params);
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  run(sql, ...params) {
    return this.db.prepare(sql).run(...params);
  }

  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    }
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        session_id TEXT,
        transcript_path TEXT,
        cwd TEXT,
        source TEXT,
        model TEXT,
        model_provider TEXT,
        cli_version TEXT,
        created_at TEXT,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_context_tokens INTEGER,
        last_total_tokens INTEGER,
        model_context_window INTEGER,
        last_token_at TEXT,
        last_compacted_at TEXT,
        metadata_json TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ref TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        source_key TEXT NOT NULL UNIQUE,
        item_id TEXT,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        timestamp TEXT,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        transcript_path TEXT,
        raw_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS messages_thread_seq_idx
        ON messages(thread_id, seq);
      CREATE INDEX IF NOT EXISTS messages_thread_time_idx
        ON messages(thread_id, timestamp);
      CREATE INDEX IF NOT EXISTS messages_kind_idx
        ON messages(kind);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
          VALUES ('delete', old.id, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
          VALUES ('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TABLE IF NOT EXISTS checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ref TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        trigger TEXT,
        reason TEXT,
        focus TEXT,
        manifest TEXT NOT NULL,
        summary TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        first_ref TEXT,
        last_ref TEXT,
        last_seq INTEGER,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS checkpoints_thread_idx
        ON checkpoints(thread_id, created_at);

      CREATE TABLE IF NOT EXISTS transcript_offsets (
        path TEXT PRIMARY KEY,
        thread_id TEXT,
        offset INTEGER NOT NULL DEFAULT 0,
        size INTEGER NOT NULL DEFAULT 0,
        mtime REAL NOT NULL DEFAULT 0,
        inode TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS compact_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT,
        focus TEXT,
        requested_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        worker_pid INTEGER,
        last_error TEXT,
        checkpoint_ref TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS compact_queue_one_active_idx
        ON compact_queue(thread_id)
        WHERE status IN ('pending', 'running');
      CREATE INDEX IF NOT EXISTS compact_queue_status_idx
        ON compact_queue(status, requested_at);

      CREATE TABLE IF NOT EXISTS compact_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        queue_id INTEGER,
        trigger TEXT,
        status TEXT NOT NULL,
        error TEXT,
        checkpoint_ref TEXT,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS compact_events_thread_idx
        ON compact_events(thread_id, id);
    `);
    const version = Number(this.get("PRAGMA user_version")?.user_version || 0);
    if (version < SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
  }

  nextRef(stateKey, prefix, padding) {
    const row = this.get("SELECT value FROM state WHERE key = ?", stateKey);
    const next = Number(row?.value || 0) + 1;
    this.run(
      `INSERT INTO state(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      stateKey,
      String(next),
    );
    return `${prefix}${String(next).padStart(padding, "0")}`;
  }

  upsertThread(info = {}) {
    const threadId = validateThreadId(info.threadId || info.thread_id || info.sessionId);
    if (!threadId) return null;
    const now = nowIso();
    this.run(
      `INSERT INTO threads(
         thread_id, session_id, transcript_path, cwd, source, model, model_provider,
         cli_version, created_at, updated_at, last_seen_at, last_context_tokens,
         last_total_tokens, model_context_window, last_token_at, last_compacted_at,
         metadata_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         session_id = COALESCE(excluded.session_id, threads.session_id),
         transcript_path = COALESCE(excluded.transcript_path, threads.transcript_path),
         cwd = COALESCE(excluded.cwd, threads.cwd),
         source = COALESCE(excluded.source, threads.source),
         model = COALESCE(excluded.model, threads.model),
         model_provider = COALESCE(excluded.model_provider, threads.model_provider),
         cli_version = COALESCE(excluded.cli_version, threads.cli_version),
         created_at = COALESCE(threads.created_at, excluded.created_at),
         updated_at = excluded.updated_at,
         last_seen_at = excluded.last_seen_at,
         last_context_tokens = COALESCE(excluded.last_context_tokens, threads.last_context_tokens),
         last_total_tokens = COALESCE(excluded.last_total_tokens, threads.last_total_tokens),
         model_context_window = COALESCE(excluded.model_context_window, threads.model_context_window),
         last_token_at = COALESCE(excluded.last_token_at, threads.last_token_at),
         last_compacted_at = COALESCE(excluded.last_compacted_at, threads.last_compacted_at),
         metadata_json = COALESCE(excluded.metadata_json, threads.metadata_json)`,
      threadId,
      asOptionalString(info.sessionId),
      asOptionalString(info.transcriptPath),
      asOptionalString(info.cwd),
      asOptionalString(info.source),
      asOptionalString(info.model),
      asOptionalString(info.modelProvider),
      asOptionalString(info.cliVersion),
      asOptionalString(info.createdAt) || now,
      now,
      now,
      info.lastContextTokens == null ? null : Number(info.lastContextTokens),
      info.lastTotalTokens == null ? null : Number(info.lastTotalTokens),
      info.modelContextWindow == null ? null : Number(info.modelContextWindow),
      asOptionalString(info.lastTokenAt),
      asOptionalString(info.lastCompactedAt),
      info.metadata == null ? null : JSON.stringify(info.metadata),
    );
    return this.getThread(threadId);
  }

  touchThread(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return;
    this.run("UPDATE threads SET last_seen_at = ?, updated_at = ? WHERE thread_id = ?", nowIso(), nowIso(), id);
  }

  getThread(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return null;
    return this.get("SELECT * FROM threads WHERE thread_id = ?", id) || null;
  }

  findThreadByTranscript(transcriptPath) {
    if (!transcriptPath) return null;
    return this.get("SELECT * FROM threads WHERE transcript_path = ?", String(transcriptPath)) || null;
  }

  recentThread(maxAgeMs = 24 * 60 * 60 * 1000) {
    const row = this.get("SELECT * FROM threads ORDER BY last_seen_at DESC LIMIT 1");
    if (!row) return null;
    if (maxAgeMs > 0) {
      const seen = Date.parse(row.last_seen_at || row.updated_at || "");
      if (Number.isFinite(seen) && Date.now() - seen > maxAgeMs) return null;
    }
    return row;
  }

  listThreads(limit = 10) {
    return this.all(
      "SELECT * FROM threads ORDER BY last_seen_at DESC LIMIT ?",
      clampInt(limit, 1, 50, 10),
    );
  }

  updateThreadTokens(threadId, info = {}) {
    const id = validateThreadId(threadId);
    if (!id) return;
    this.run(
      `UPDATE threads SET
         last_context_tokens = COALESCE(?, last_context_tokens),
         last_total_tokens = COALESCE(?, last_total_tokens),
         model_context_window = COALESCE(?, model_context_window),
         last_token_at = COALESCE(?, last_token_at),
         last_compacted_at = COALESCE(?, last_compacted_at),
         last_seen_at = ?,
         updated_at = ?
       WHERE thread_id = ?`,
      info.lastContextTokens == null ? null : Number(info.lastContextTokens),
      info.lastTotalTokens == null ? null : Number(info.lastTotalTokens),
      info.modelContextWindow == null ? null : Number(info.modelContextWindow),
      asOptionalString(info.lastTokenAt),
      asOptionalString(info.lastCompactedAt),
      nowIso(),
      nowIso(),
      id,
    );
  }

  insertMessages(records) {
    if (!Array.isArray(records) || records.length === 0) return { inserted: 0, refs: [] };
    return this.tx(() => {
      let inserted = 0;
      const refs = [];
      for (const record of records) {
        const result = this._insertOne(record);
        if (result.inserted) inserted += 1;
        if (result.ref) refs.push(result.ref);
      }
      return { inserted, refs };
    });
  }

  insertMessage(record) {
    return this.tx(() => this._insertOne(record));
  }

  _insertOne(record) {
    const threadId = validateThreadId(record.threadId);
    if (!threadId) return { inserted: false, ref: null };
    const content = String(record.content ?? "");
    if (content.trim() === "") return { inserted: false, ref: null };
    const sourceKey = String(record.sourceKey || "");
    if (!sourceKey) return { inserted: false, ref: null };

    const existing = this.get(
      "SELECT ref, thread_id FROM messages WHERE source_key = ?",
      sourceKey,
    );
    if (existing) return { inserted: false, ref: existing.ref, threadId: existing.thread_id };

    const role = ROLE_VALUES.has(record.role) ? record.role : "assistant";
    const kind = KIND_VALUES.has(record.kind) ? record.kind : "unknown";
    const ref = this.nextRef("message_seq", "m", 6);
    const row = this.get(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE thread_id = ?",
      threadId,
    );
    const seq = Number(row?.seq || 0) + 1;
    try {
      this.run(
        `INSERT INTO messages(
           ref, thread_id, seq, source_key, item_id, role, kind, timestamp,
           content, content_hash, transcript_path, raw_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ref,
        threadId,
        seq,
        sourceKey,
        asOptionalString(record.itemId),
        role,
        kind,
        asOptionalString(record.timestamp),
        content,
        sha256(content),
        asOptionalString(record.transcriptPath),
        record.raw == null ? null : String(record.raw),
        nowIso(),
      );
      return { inserted: true, ref, threadId, seq };
    } catch (error) {
      if (String(error.message).includes("UNIQUE")) {
        const raced = this.get(
          "SELECT ref, thread_id FROM messages WHERE source_key = ?",
          sourceKey,
        );
        return { inserted: false, ref: raced?.ref || null, threadId: raced?.thread_id || threadId };
      }
      throw error;
    }
  }

  messageCount(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return 0;
    return Number(this.get("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?", id)?.n || 0);
  }

  checkpointCount(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return 0;
    return Number(this.get("SELECT COUNT(*) AS n FROM checkpoints WHERE thread_id = ?", id)?.n || 0);
  }

  recentMessages(threadId, limit = 20) {
    const id = validateThreadId(threadId);
    if (!id) return [];
    return this.all(
      `SELECT * FROM messages WHERE thread_id = ?
       ORDER BY seq DESC LIMIT ?`,
      id,
      clampInt(limit, 1, 200, 20),
    ).reverse();
  }

  getMessagesByRefs(refs, threadId) {
    const validRefs = [...new Set((Array.isArray(refs) ? refs : []).map(validateRef).filter(Boolean))];
    if (validRefs.length === 0) return [];
    const id = validateThreadId(threadId);
    const sql = `SELECT * FROM messages WHERE ref IN (${placeholders(validRefs.length)})${
      id ? " AND thread_id = ?" : ""
    }`;
    const params = id ? [...validRefs, id] : validRefs;
    const rows = this.all(sql, ...params);
    const byRef = new Map(rows.map((row) => [row.ref, row]));
    return validRefs.map((ref) => byRef.get(ref)).filter(Boolean);
  }

  getMessageByRef(ref, threadId = null) {
    const valid = validateRef(ref);
    if (!valid || !valid.startsWith("m")) return null;
    const id = validateThreadId(threadId);
    return this.get(
      `SELECT * FROM messages WHERE ref = ?${id ? " AND thread_id = ?" : ""}`,
      ...(id ? [valid, id] : [valid]),
    ) || null;
  }

  getMessagesBySeqRange(threadId, startSeq, endSeq, options = {}) {
    const id = validateThreadId(threadId);
    const start = Number.parseInt(String(startSeq ?? ""), 10);
    const end = Number.parseInt(String(endSeq ?? ""), 10);
    if (!id || !Number.isFinite(start) || !Number.isFinite(end) || start > end) {
      return { rows: [], truncated: false };
    }
    const limit = clampInt(options.limit, 1, 5000, 2000);
    const rows = this.all(
      `SELECT * FROM messages
       WHERE thread_id = ? AND seq >= ? AND seq <= ?
       ORDER BY seq ASC LIMIT ?`,
      id,
      start,
      end,
      limit + 1,
    );
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }

  checkpointRangeStart(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return null;
    const previous = this.latestCheckpoint(id);
    const previousSeq = Number(previous?.last_seq || 0);
    if (previousSeq > 0) {
      return this.get(
        `SELECT ref, seq FROM messages
         WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT 1`,
        id,
        previousSeq,
      ) || this.get(
        "SELECT ref, seq FROM messages WHERE thread_id = ? AND seq = ? LIMIT 1",
        id,
        previousSeq,
      );
    }
    return this.get(
      "SELECT ref, seq FROM messages WHERE thread_id = ? ORDER BY seq ASC LIMIT 1",
      id,
    );
  }

  getCheckpointRange(checkpointOrRef, threadId = null) {
    const checkpoint =
      typeof checkpointOrRef === "string"
        ? this.getCheckpointByRef(checkpointOrRef)
        : checkpointOrRef;
    if (!checkpoint) return null;
    const id = validateThreadId(threadId);
    if (id && checkpoint.thread_id !== id) return null;

    const first = checkpoint.first_ref
      ? this.getMessageByRef(checkpoint.first_ref, checkpoint.thread_id)
      : null;
    const last = checkpoint.last_ref
      ? this.getMessageByRef(checkpoint.last_ref, checkpoint.thread_id)
      : null;
    const firstSeq = Number(first?.seq || 1);
    const lastSeq = Number(checkpoint.last_seq || last?.seq || 0);
    if (!lastSeq || firstSeq > lastSeq) {
      return {
        checkpoint,
        first_seq: null,
        last_seq: null,
        messages: 0,
        bytes: 0,
        estimated_tokens: 0,
      };
    }
    const aggregate = this.get(
      `SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(content)), 0) AS bytes
       FROM messages WHERE thread_id = ? AND seq >= ? AND seq <= ?`,
      checkpoint.thread_id,
      firstSeq,
      lastSeq,
    );
    const bytes = Number(aggregate?.bytes || 0);
    return {
      checkpoint,
      first_seq: firstSeq,
      last_seq: lastSeq,
      messages: Number(aggregate?.messages || 0),
      bytes,
      // Byte-based approximation for status output. Exact recall still enforces
      // the token budget against the original text.
      estimated_tokens: Math.ceil(bytes / 3),
    };
  }

  listCheckpointRanges(threadId, limit = 10) {
    return this.listCheckpoints(threadId, limit)
      .map((checkpoint) => this.getCheckpointRange(checkpoint, threadId))
      .filter(Boolean);
  }

  checkpointAtSeq(threadId, seq) {
    const id = validateThreadId(threadId);
    const value = Number(seq);
    if (!id || !Number.isFinite(value)) return null;
    return this.get(
      `SELECT c.* FROM checkpoints c
       LEFT JOIN messages first_message
         ON first_message.ref = c.first_ref AND first_message.thread_id = c.thread_id
       LEFT JOIN messages last_message
         ON last_message.ref = c.last_ref AND last_message.thread_id = c.thread_id
       WHERE c.thread_id = ?
         AND COALESCE(last_message.seq, c.last_seq, 0) >= ?
         AND COALESCE(first_message.seq, 1) <= ?
       ORDER BY COALESCE(last_message.seq, c.last_seq, 0) ASC
       LIMIT 1`,
      id,
      value,
      value,
    ) || null;
  }

  findToolPairs(rows, threadId) {
    const id = validateThreadId(threadId);
    const source = (Array.isArray(rows) ? rows : []).filter(
      (row) =>
        row &&
        (!id || row.thread_id === id) &&
        row.item_id &&
        (row.kind === "tool_call" || row.kind === "tool_output"),
    );
    if (!id || source.length === 0) return new Map();
    const itemIds = [...new Set(source.map((row) => String(row.item_id)))].slice(0, 200);
    if (itemIds.length === 0) return new Map();
    const candidates = this.all(
      `SELECT * FROM messages
       WHERE thread_id = ?
         AND item_id IN (${placeholders(itemIds.length)})
         AND kind IN ('tool_call', 'tool_output')
       ORDER BY seq ASC`,
      id,
      ...itemIds,
    );
    const byItem = new Map();
    for (const candidate of candidates) {
      const key = String(candidate.item_id);
      if (!byItem.has(key)) byItem.set(key, []);
      byItem.get(key).push(candidate);
    }
    const pairs = new Map();
    for (const row of source) {
      const opposite = (byItem.get(String(row.item_id)) || []).find(
        (candidate) => candidate.ref !== row.ref && candidate.kind !== row.kind,
      );
      if (opposite) pairs.set(row.ref, opposite);
    }
    return pairs;
  }

  getCheckpointByRef(ref) {
    const valid = validateRef(ref);
    if (!valid || !valid.startsWith("ckpt_")) return null;
    return this.get("SELECT * FROM checkpoints WHERE ref = ?", valid) || null;
  }

  listCheckpoints(threadId, limit = 10) {
    const id = validateThreadId(threadId);
    if (!id) return [];
    return this.all(
      "SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY id DESC LIMIT ?",
      id,
      clampInt(limit, 1, 50, 10),
    );
  }

  latestCheckpoint(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return null;
    return this.get(
      "SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY id DESC LIMIT 1",
      id,
    ) || null;
  }

  createCheckpoint(input = {}) {
    const threadId = validateThreadId(input.threadId);
    if (!threadId) throw new Error("createCheckpoint requires a valid threadId");
    return this.tx(() => {
      const ref = this.nextRef("checkpoint_seq", "ckpt_", 6);
      this.run(
        `INSERT INTO checkpoints(
           ref, thread_id, trigger, reason, focus, manifest, summary,
           message_count, first_ref, last_ref, last_seq, created_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ref,
        threadId,
        asOptionalString(input.trigger),
        asOptionalString(input.reason),
        asOptionalString(input.focus),
        String(input.manifest ?? ""),
        asOptionalString(input.summary),
        Number(input.messageCount || 0),
        asOptionalString(input.firstRef),
        asOptionalString(input.lastRef),
        input.lastSeq == null ? null : Number(input.lastSeq),
        nowIso(),
        asOptionalString(input.completedAt),
      );
      return this.get("SELECT * FROM checkpoints WHERE ref = ?", ref);
    });
  }

  updateCheckpoint(id, fields = {}) {
    const allowed = ["manifest", "summary", "completed_at", "focus", "reason"];
    const sets = [];
    const params = [];
    for (const key of allowed) {
      if (!(key in fields)) continue;
      sets.push(`${key} = ?`);
      params.push(fields[key] == null ? null : String(fields[key]));
    }
    if (sets.length === 0) return;
    params.push(id);
    this.run(`UPDATE checkpoints SET ${sets.join(", ")} WHERE id = ?`, ...params);
  }

  searchMessages(query, options = {}) {
    const q = validateQuery(query, 1000);
    if (!q) return [];
    const threadId = validateThreadId(options.threadId);
    const limit = clampInt(options.limit, 1, 50, 10);
    const roles = Array.isArray(options.roles)
      ? options.roles.filter((role) => ROLE_VALUES.has(role))
      : [];
    const kinds = Array.isArray(options.kinds)
      ? options.kinds.filter((kind) => KIND_VALUES.has(kind))
      : [];

    const filters = [];
    const filterParams = [];
    if (threadId) {
      filters.push("m.thread_id = ?");
      filterParams.push(threadId);
    }
    if (roles.length) {
      filters.push(`m.role IN (${placeholders(roles.length)})`);
      filterParams.push(...roles);
    }
    if (kinds.length) {
      filters.push(`m.kind IN (${placeholders(kinds.length)})`);
      filterParams.push(...kinds);
    }
    const where = filters.length ? ` AND ${filters.join(" AND ")}` : "";
    const fts = buildFtsQuery(q);
    if (fts) {
      try {
        const rows = this.all(
          `SELECT m.*, bm25(messages_fts) AS rank
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.rowid
           WHERE messages_fts MATCH ?${where}
           ORDER BY rank LIMIT ?`,
          fts,
          ...filterParams,
          limit,
        );
        if (rows.length) return rows.map((row) => this._withSnippet(row, q));
      } catch {
        // Punctuation and very short tokens are handled by the LIKE fallback.
      }
    }

    const terms = buildLikeTerms(q);
    const patterns = terms.map((term) => likePattern(term));
    const likeSql = (operator) =>
      `SELECT m.* FROM messages m
       WHERE ${terms.map(() => "m.content LIKE ? ESCAPE '\\'").join(` ${operator} `)}${where}
       ORDER BY m.timestamp DESC, m.id DESC LIMIT ?`;
    let rows = [];
    if (patterns.length > 1) {
      rows = this.all(likeSql("AND"), ...patterns, ...filterParams, limit);
    }
    if (rows.length === 0) {
      rows = this.all(likeSql("OR"), ...patterns, ...filterParams, limit);
    }
    return rows.map((row) => this._withSnippet(row, q));
  }

  _withSnippet(row, query) {
    return {
      ...row,
      snippet: snippet(row.content, query),
      token_estimate: estimateTokens(row.content),
    };
  }

  searchCheckpoints(query, options = {}) {
    const q = validateQuery(query, 1000);
    if (!q) return [];
    const threadId = validateThreadId(options.threadId);
    const limit = clampInt(options.limit, 1, 20, 5);
    const terms = buildLikeTerms(q);
    const patterns = terms.map((term) => likePattern(term));
    const threadFilter = threadId ? "thread_id = ? AND " : "";
    const threadParams = threadId ? [threadId] : [];
    const searchSql = (operator) =>
      `SELECT * FROM checkpoints
       WHERE ${threadFilter}${patterns
         .map(
           () =>
             "(manifest LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\')",
         )
         .join(` ${operator} `)}
       ORDER BY id DESC LIMIT ?`;
    const paramsFor = () => {
      const params = [...threadParams];
      for (const pattern of patterns) {
        params.push(pattern, pattern);
      }
      params.push(limit);
      return params;
    };
    let rows = [];
    if (patterns.length > 1) {
      rows = this.all(searchSql("AND"), ...paramsFor());
    }
    if (rows.length === 0) {
      rows = this.all(searchSql("OR"), ...paramsFor());
    }
    return rows;
  }

  queueCompact(input = {}) {
    const threadId = validateThreadId(input.threadId);
    if (!threadId) throw new Error("queueCompact requires a valid threadId");
    return this.tx(() => {
      const active = this.get(
        `SELECT * FROM compact_queue
         WHERE thread_id = ? AND status IN ('pending', 'running')
         ORDER BY id DESC LIMIT 1`,
        threadId,
      );
      if (active) return active;
      this.run(
        `INSERT INTO compact_queue(
           thread_id, status, reason, focus, requested_at, checkpoint_ref
         ) VALUES (?, 'pending', ?, ?, ?, ?)`,
        threadId,
        asOptionalString(input.reason),
        asOptionalString(input.focus),
        nowIso(),
        asOptionalString(input.checkpointRef),
      );
      return this.get(
        "SELECT * FROM compact_queue WHERE thread_id = ? ORDER BY id DESC LIMIT 1",
        threadId,
      );
    });
  }

  getQueue(id) {
    return this.get("SELECT * FROM compact_queue WHERE id = ?", Number(id)) || null;
  }

  pendingQueue(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return null;
    return this.get(
      `SELECT * FROM compact_queue
       WHERE thread_id = ? AND status IN ('pending', 'running')
       ORDER BY id DESC LIMIT 1`,
      id,
    ) || null;
  }

  claimQueue(id) {
    const result = this.run(
      `UPDATE compact_queue SET
         status = 'running',
         started_at = COALESCE(started_at, ?),
         attempts = attempts + 1,
         worker_pid = ?,
         last_error = NULL
       WHERE id = ? AND status = 'pending'`,
      nowIso(),
      process.pid,
      Number(id),
    );
    return Number(result.changes || 0) > 0 ? this.getQueue(id) : null;
  }

  finishQueue(id, status, error = null) {
    this.run(
      `UPDATE compact_queue SET
         status = ?,
         finished_at = ?,
         last_error = ?,
         worker_pid = NULL
       WHERE id = ?`,
      String(status),
      nowIso(),
      error == null ? null : String(error).slice(0, 4000),
      Number(id),
    );
  }

  recoverStaleQueue(maxAgeMs = 5 * 60 * 1000) {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    this.run(
      `UPDATE compact_queue SET
         status = 'failed',
         finished_at = ?,
         last_error = COALESCE(last_error, 'worker stale'),
         worker_pid = NULL
       WHERE status = 'running' AND COALESCE(started_at, requested_at) < ?`,
      nowIso(),
      cutoff,
    );
  }

  recordCompactEvent(event = {}) {
    this.run(
      `INSERT INTO compact_events(
         thread_id, queue_id, trigger, status, error, checkpoint_ref, started_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      String(event.threadId || ""),
      event.queueId == null ? null : Number(event.queueId),
      asOptionalString(event.trigger),
      String(event.status || "unknown"),
      event.error == null ? null : String(event.error).slice(0, 4000),
      asOptionalString(event.checkpointRef),
      asOptionalString(event.startedAt) || nowIso(),
      asOptionalString(event.finishedAt) || nowIso(),
    );
  }

  latestCompactEvent(threadId) {
    const id = validateThreadId(threadId);
    if (!id) return null;
    return this.get(
      "SELECT * FROM compact_events WHERE thread_id = ? ORDER BY id DESC LIMIT 1",
      id,
    ) || null;
  }

  transcriptOffset(transcriptPath) {
    if (!transcriptPath) return null;
    return this.get("SELECT * FROM transcript_offsets WHERE path = ?", String(transcriptPath)) || null;
  }

  setTranscriptOffset(transcriptPath, info = {}) {
    if (!transcriptPath) return;
    this.run(
      `INSERT INTO transcript_offsets(path, thread_id, offset, size, mtime, inode, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         thread_id = COALESCE(excluded.thread_id, transcript_offsets.thread_id),
         offset = excluded.offset,
         size = excluded.size,
         mtime = excluded.mtime,
         inode = excluded.inode,
         updated_at = excluded.updated_at`,
      String(transcriptPath),
      asOptionalString(info.threadId),
      Number(info.offset || 0),
      Number(info.size || 0),
      Number(info.mtime || 0),
      asOptionalString(info.inode),
      nowIso(),
    );
  }

  stateGet(key) {
    return this.get("SELECT value FROM state WHERE key = ?", String(key))?.value ?? null;
  }

  stateSet(key, value) {
    this.run(
      `INSERT INTO state(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      String(key),
      String(value),
    );
  }

  stats(threadId) {
    const id = validateThreadId(threadId);
    const thread = id ? this.getThread(id) : null;
    const messageWhere = id ? "WHERE thread_id = ?" : "";
    const messageParams = id ? [id] : [];
    const counts = this.get(
      `SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(content)), 0) AS bytes
       FROM messages ${messageWhere}`,
      ...messageParams,
    );
    const checkpoints = this.get(
      `SELECT COUNT(*) AS n FROM checkpoints ${messageWhere}`,
      ...messageParams,
    );
    const compactionMessages = this.get(
      `SELECT COUNT(*) AS n FROM messages ${messageWhere ? `${messageWhere} AND` : "WHERE"} kind = 'compaction'`,
      ...messageParams,
    );
    const queue = this.get(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
         SUM(CASE WHEN status = 'started' THEN 1 ELSE 0 END) AS started,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM compact_queue ${messageWhere}`,
      ...messageParams,
    );
    const sample = id
      ? this.all("SELECT content FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 200", id)
      : this.all("SELECT content FROM messages ORDER BY id DESC LIMIT 200");
    const tokens = sample.reduce((sum, row) => sum + estimateTokens(row.content), 0);
    return {
      thread,
      messages: Number(counts?.messages || 0),
      bytes: Number(counts?.bytes || 0),
      tokensSampled: tokens,
      tokensSampledMessages: sample.length,
      checkpoints: Number(checkpoints?.n || 0),
      compactionMessages: Number(compactionMessages?.n || 0),
      queue: {
        pending: Number(queue?.pending || 0),
        running: Number(queue?.running || 0),
        started: Number(queue?.started || 0),
        failed: Number(queue?.failed || 0),
      },
      latestCheckpoint: id ? this.latestCheckpoint(id) : null,
      latestCompactEvent: id ? this.latestCompactEvent(id) : null,
      dbPath: this.dbPath,
      dataDir: this.dataDir,
    };
  }

  prune(days = 30) {
    const n = clampInt(days, 1, 3650, 30);
    const cutoff = new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
    return this.tx(() => {
      const messages = this.run("DELETE FROM messages WHERE created_at < ?", cutoff).changes;
      const checkpoints = this.run("DELETE FROM checkpoints WHERE created_at < ?", cutoff).changes;
      const events = this.run("DELETE FROM compact_events WHERE started_at < ?", cutoff).changes;
      const queue = this.run(
        "DELETE FROM compact_queue WHERE requested_at < ? AND status NOT IN ('pending', 'running')",
        cutoff,
      ).changes;
      const offsets = this.run("DELETE FROM transcript_offsets WHERE updated_at < ?", cutoff).changes;
      return {
        cutoff,
        messages: Number(messages || 0),
        checkpoints: Number(checkpoints || 0),
        compactEvents: Number(events || 0),
        queue: Number(queue || 0),
        transcriptOffsets: Number(offsets || 0),
      };
    });
  }
}

export { estimateTokens, firstLines, safeJson };
