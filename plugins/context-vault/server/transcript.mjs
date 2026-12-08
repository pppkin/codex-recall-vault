import fs from "node:fs";
import path from "node:path";

import { sessionsDir } from "./paths.mjs";
import {
  asText,
  jsonString,
  nowIso,
  sha256,
  stripAnsi,
  validateThreadId,
} from "./util.mjs";

const THREAD_ID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const transcriptCache = new Map();

export function deriveThreadIdFromPath(filePath) {
  if (!filePath) return null;
  const match = String(filePath).match(THREAD_ID_RE);
  return match ? match[1] : null;
}

export function statTranscript(filePath) {
  const stat = fs.statSync(filePath);
  return {
    size: stat.size,
    mtime: stat.mtimeMs,
    inode: String(stat.ino ?? ""),
  };
}

export function readIncremental(filePath, offset = 0, expectedInode = null) {
  const stat = fs.statSync(filePath);
  const inode = String(stat.ino ?? "");
  let start = Math.max(0, Number(offset) || 0);
  let reset = false;
  if (stat.size < start || (expectedInode && String(expectedInode) !== inode)) {
    start = 0;
    reset = true;
  }
  if (stat.size === start) {
    return {
      lines: [],
      remainder: "",
      nextOffset: start,
      size: stat.size,
      mtime: stat.mtimeMs,
      inode,
      reset,
    };
  }
  const length = stat.size - start;
  let buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    buffer = buffer.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
  const text = buffer.toString("utf8");
  const lastNewline = text.lastIndexOf("\n");
  const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : "";
  const remainder = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
  const lines = complete
    .split("\n")
    .filter((line) => line.trim() !== "");
  const bytesConsumed = Buffer.byteLength(complete, "utf8");
  return {
    lines,
    remainder,
    nextOffset: start + bytesConsumed,
    size: stat.size,
    mtime: stat.mtimeMs,
    inode,
    reset,
  };
}

function extractMessageContent(payload) {
  return asText(payload?.content).trim();
}

function responseItemRecord(item, context) {
  const type = item?.type;
  if (!type) return null;
  const id =
    item.id ||
    item.call_id ||
    sha256(`${context.ordinal}:${type}:${jsonString(item)}`).slice(0, 24);
  const sourceKey = `ri:${context.threadId}:${type}:${id}`;
  const toolItem =
    type === "function_call" ||
    type === "custom_tool_call" ||
    type === "function_call_output" ||
    type === "custom_tool_call_output";
  const base = {
    threadId: context.threadId,
    sourceKey,
    // Pair calls and outputs with the same call_id. Older archives may still
    // contain output ids here; pairing simply skips those rows.
    itemId: (toolItem ? item.call_id || item.id : item.id || item.call_id) || null,
    timestamp: context.timestamp,
    transcriptPath: context.transcriptPath,
    raw: null,
  };

  if (type === "message") {
    const content = extractMessageContent(item);
    if (!content) return null;
    return {
      ...base,
      role: item.role || "assistant",
      kind: "message",
      content,
    };
  }

  if (type === "reasoning") {
    const summary = asText(item.summary).trim();
    const content = summary || asText(item.content).trim();
    if (!content) return null;
    return {
      ...base,
      role: "assistant",
      kind: "reasoning",
      content,
    };
  }

  if (type === "function_call") {
    const name = [item.namespace, item.name].filter(Boolean).join(".");
    const args = asText(item.arguments).trim();
    return {
      ...base,
      role: "assistant",
      kind: "tool_call",
      content: `tool call: ${name || "function"}\n${args}`.trim(),
    };
  }

  if (type === "custom_tool_call") {
    const name = [item.namespace, item.name].filter(Boolean).join(".");
    const args = asText(item.input).trim();
    return {
      ...base,
      role: "assistant",
      kind: "tool_call",
      content: `tool call: ${name || "custom"}\n${args}`.trim(),
    };
  }

  if (type === "function_call_output" || type === "custom_tool_call_output") {
    const output = stripAnsi(asText(item.output)).trim();
    if (!output) return null;
    const name = item.name || item.call_id || "tool";
    return {
      ...base,
      role: "tool",
      kind: "tool_output",
      content: `tool output: ${name}\n${output}`,
    };
  }

  const fallback = jsonString(item);
  if (!fallback || fallback === "{}") return null;
  return {
    ...base,
    role: "assistant",
    kind: "unknown",
    content: `[${type}] ${fallback}`,
    raw: jsonString(item),
  };
}

function compactedRecord(payload, context) {
  const message = String(payload?.message || "").trim();
  if (!message) return null;
  return {
    threadId: context.threadId,
    sourceKey: `compacted:${context.threadId}:${sha256(message)}`,
    itemId: null,
    role: "system",
    kind: "compaction",
    timestamp: context.timestamp,
    content: `Context compaction summary:\n${message}`,
    transcriptPath: context.transcriptPath,
    raw: null,
  };
}

function contextCompactionRecord(item, context) {
  if (!item || item.type !== "ContextCompaction") return null;
  const id = item.id || sha256(jsonString(item)).slice(0, 24);
  return {
    threadId: context.threadId,
    sourceKey: `context_compaction:${context.threadId}:${id}`,
    itemId: item.id || null,
    role: "system",
    kind: "compaction",
    timestamp: context.timestamp,
    content: `[context compaction event] ${id}`,
    transcriptPath: context.transcriptPath,
    raw: null,
  };
}

export function parseLine(line, context) {
  let data;
  try {
    data = JSON.parse(line);
  } catch {
    return { error: "invalid-json" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { error: "invalid-record" };
  }
  const payload = data.payload && typeof data.payload === "object" ? data.payload : {};
  const timestamp = data.timestamp || null;
  const ordinal = Number(data.ordinal ?? 0);
  const ctx = { ...context, timestamp, ordinal };

  if (data.type === "session_meta") {
    return {
      meta: {
        threadId: payload.session_id || payload.id,
        sessionId: payload.session_id || payload.id,
        transcriptPath: context.transcriptPath,
        cwd: payload.cwd,
        source: payload.source || payload.thread_source,
        model: payload.model,
        modelProvider: payload.model_provider,
        cliVersion: payload.cli_version,
        createdAt: payload.timestamp,
      },
    };
  }

  if (data.type === "turn_context") {
    return {
      meta: {
        threadId: context.threadId,
        cwd: payload.cwd,
        model: payload.model,
        modelProvider: payload.model_provider,
      },
    };
  }

  if (data.type === "response_item") {
    const record = responseItemRecord(payload, ctx);
    return record ? { record } : {};
  }

  if (data.type === "compacted") {
    const record = compactedRecord(payload, ctx);
    return {
      record,
      meta: {
        threadId: context.threadId,
        lastCompactedAt: timestamp,
      },
    };
  }

  if (data.type === "event_msg") {
    if (payload.type === "token_count") {
      const info = payload.info || {};
      const last = info.last_token_usage || {};
      const total = info.total_token_usage || {};
      return {
        meta: {
          threadId: context.threadId,
          lastContextTokens: last.input_tokens,
          lastTotalTokens: total.total_tokens,
          modelContextWindow: info.model_context_window,
          lastTokenAt: timestamp,
        },
      };
    }
    if (payload.type === "thread_settings_applied") {
      return {
        meta: {
          threadId: payload.thread_id || context.threadId,
          cwd: payload.cwd,
          model: payload.thread_settings?.model,
          modelProvider: payload.thread_settings?.model_provider_id,
        },
      };
    }
    if (payload.type === "item_completed") {
      const item = payload.item;
      const record = contextCompactionRecord(item, ctx);
      return record ? { record } : {};
    }
    return {};
  }

  return {};
}

export function ingestTranscript(vault, filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      threadId: null,
      file: filePath || null,
      readLines: 0,
      inserted: 0,
      errors: 0,
      more: false,
      skipped: "missing-transcript",
    };
  }
  const threadId = validateThreadId(
    options.threadId || deriveThreadIdFromPath(filePath) || "unknown-thread",
  );
  if (!threadId) {
    throw new Error("unable to determine a valid thread id for transcript");
  }
  const maxLines = Number.isFinite(options.maxLines) ? Math.max(1, options.maxLines) : Infinity;
  const timeBudgetMs = Number.isFinite(options.timeBudgetMs)
    ? Math.max(1, options.timeBudgetMs)
    : Infinity;
  const started = Date.now();

  vault.upsertThread({
    threadId,
    sessionId: threadId,
    transcriptPath: filePath,
    cwd: options.cwd,
    model: options.model,
  });

  const offsetRow = vault.transcriptOffset(filePath);
  let offset = offsetRow?.offset || 0;
  const expectedInode = offsetRow?.inode || null;
  let readLines = 0;
  let inserted = 0;
  let errors = 0;
  let more = false;
  let meta = null;

  while (true) {
    const previousOffset = offset;
    const chunk = readIncremental(filePath, offset, expectedInode);
    if (chunk.lines.length === 0) {
      offset = chunk.nextOffset;
      break;
    }
    const records = [];
    for (const line of chunk.lines) {
      const parsed = parseLine(line, { threadId, transcriptPath: filePath });
      if (parsed.error) {
        errors += 1;
        continue;
      }
      if (parsed.meta) meta = { ...(meta || {}), ...parsed.meta };
      if (parsed.record) records.push(parsed.record);
      readLines += 1;
    }
    if (records.length) inserted += vault.insertMessages(records).inserted;
    offset = chunk.nextOffset;
    vault.setTranscriptOffset(filePath, {
      threadId,
      offset,
      size: chunk.size,
      mtime: chunk.mtime,
      inode: chunk.inode,
    });
    if (readLines >= maxLines || Date.now() - started > timeBudgetMs) {
      more = true;
      break;
    }
    if (chunk.nextOffset <= previousOffset && chunk.lines.length > 0) {
      // Defensive: do not loop forever if a file is being rewritten concurrently.
      break;
    }
    if (chunk.nextOffset === chunk.size) break;
  }

  if (meta) {
    vault.upsertThread({
      threadId,
      transcriptPath: filePath,
      cwd: meta.cwd,
      source: meta.source,
      model: meta.model,
      modelProvider: meta.modelProvider,
      cliVersion: meta.cliVersion,
      createdAt: meta.createdAt,
      lastContextTokens: meta.lastContextTokens,
      lastTotalTokens: meta.lastTotalTokens,
      modelContextWindow: meta.modelContextWindow,
      lastTokenAt: meta.lastTokenAt,
      lastCompactedAt: meta.lastCompactedAt,
    });
    vault.updateThreadTokens(threadId, meta);
  }
  vault.touchThread(threadId);

  return {
    threadId,
    file: filePath,
    readLines,
    inserted,
    errors,
    more,
    offset,
    messages: vault.messageCount(threadId),
  };
}

function walkJsonl(dir, out, depth = 0) {
  if (depth > 8) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonl(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

export function findTranscriptForThread(threadId, options = {}) {
  const id = validateThreadId(threadId);
  if (!id) return null;
  const now = Date.now();
  const cached = transcriptCache.get(id);
  if (!options.refresh && cached && now - cached.at < 60_000) {
    if (fs.existsSync(cached.path)) return cached.path;
  }
  const files = [];
  walkJsonl(options.sessionsDir || sessionsDir(), files);
  const matches = [];
  for (const file of files) {
    if (!path.basename(file).includes(id)) continue;
    try {
      const stat = fs.statSync(file);
      matches.push({ file, mtime: stat.mtimeMs });
    } catch {
      // Ignore races with session cleanup.
    }
  }
  matches.sort((a, b) => b.mtime - a.mtime);
  const found = matches[0]?.file || null;
  if (found) transcriptCache.set(id, { path: found, at: now });
  return found;
}

export function ensureTranscriptIngested(vault, threadId, options = {}) {
  const id = validateThreadId(threadId);
  if (!id) return null;
  const thread = vault.getThread(id);
  let file = thread?.transcript_path || null;
  if (!file || !fs.existsSync(file)) {
    file = findTranscriptForThread(id, options);
  }
  if (!file) return null;
  return ingestTranscript(vault, file, {
    threadId: id,
    cwd: thread?.cwd,
    model: thread?.model,
    maxLines: options.maxLines ?? 50000,
    timeBudgetMs: options.timeBudgetMs ?? 5000,
  });
}

export function registerHookThread(vault, input = {}) {
  const transcriptPath = input.transcript_path || null;
  const threadId = validateThreadId(
    input.session_id || deriveThreadIdFromPath(transcriptPath) || null,
  );
  if (!threadId) return null;
  vault.upsertThread({
    threadId,
    sessionId: threadId,
    transcriptPath,
    cwd: input.cwd,
    model: input.model,
  });
  return threadId;
}

export function ingestAllTranscripts(vault, options = {}) {
  const files = [];
  walkJsonl(options.sessionsDir || sessionsDir(), files);
  files.sort();
  const results = [];
  for (const file of files) {
    try {
      results.push(
        ingestTranscript(vault, file, {
          maxLines: options.maxLines ?? Infinity,
          timeBudgetMs: options.timeBudgetMs ?? Infinity,
        }),
      );
    } catch (error) {
      results.push({ file, error: error.message });
    }
  }
  return results;
}

export function nowTranscriptTime() {
  return nowIso();
}
