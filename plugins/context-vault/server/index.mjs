#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { Vault } from "./db.mjs";
import { buildManifest } from "./manifest.mjs";
import { appServerSocket, recallDir } from "./paths.mjs";
import { ensureTranscriptIngested } from "./transcript.mjs";
import {
  estimateTokens,
  formatBytes,
  normalizeEnumArray,
  nowIso,
  randomSuffix,
  truncateToTokens,
  validateQuery,
  validateRef,
  validateThreadId,
  writeFileAtomic,
  KIND_VALUES,
  ROLE_VALUES,
  clampInt,
} from "./util.mjs";

const VERSION = "0.1.0";
const MAX_RECALL_TOKENS = 12_000;
const DEBUG_TIMING = /^(1|true|yes|on)$/i.test(process.env.CONTEXT_VAULT_DEBUG_TIMING || "");

const TOOLS = [
  {
    name: "vault_status",
    description:
      "Show the local Context Vault archive and compaction status for a thread. Use view=ranges to list checkpoint spans that can be recalled exactly.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Optional Codex thread id." },
        view: {
          type: "string",
          enum: ["summary", "ranges"],
          default: "summary",
          description: "summary shows archive state; ranges lists recent checkpoint spans.",
        },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vault_search",
    description:
      "Search exact archived messages, tool calls, tool output and checkpoints by keyword or path. Returns refs, snippets, paired tool refs, and checkpoint-range refs; use vault_recall for originals.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Exact words, paths, commands, error strings, or CJK terms." },
        thread_id: { type: "string", description: "Optional thread id. Defaults to the current thread." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        roles: {
          type: "array",
          items: { type: "string", enum: [...ROLE_VALUES] },
          description: "Optional role filter.",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...KIND_VALUES] },
          description: "Optional message kind filter.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "vault_recall",
    description:
      "Fetch exact originals by refs, a checkpoint span, or a start_ref/end_ref range. Tool calls and outputs are paired by default. Oversized results are written to a local file and returned as a path plus preview.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Refs returned by vault_search, e.g. m000123 or ckpt_000001.",
        },
        query: { type: "string", description: "If refs are omitted, search and recall the best matches." },
        checkpoint_ref: {
          type: "string",
          description: "Recall every archived message in this checkpoint span, e.g. ckpt_000007.",
        },
        start_ref: {
          type: "string",
          description: "First message ref in an explicit inclusive range. Requires end_ref.",
        },
        end_ref: {
          type: "string",
          description: "Last message ref in an explicit inclusive range. Requires start_ref.",
        },
        include_paired: {
          type: "boolean",
          default: true,
          description: "Include the matching tool call/output when one result has a pair.",
        },
        thread_id: { type: "string", description: "Optional thread id." },
        max_tokens: { type: "integer", minimum: 200, maximum: MAX_RECALL_TOKENS, default: 4000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vault_compact",
    description:
      "Create a checkpoint of the current thread and, unless apply=false, queue Codex native compaction for the end of this turn. Does not block the current turn.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why compaction is useful now." },
        focus: { type: "string", description: "What future work must not lose." },
        apply: { type: "boolean", default: true, description: "Queue native compaction after this turn." },
        thread_id: { type: "string", description: "Optional thread id." },
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
];

function startTimer() {
  return process.hrtime.bigint();
}

function elapsedMs(start) {
  return Math.round(Number(process.hrtime.bigint() - start) / 10_000) / 100;
}

function formatTimings(timings) {
  const parts = Object.entries(timings)
    .filter(([, value]) => typeof value === "number")
    .map(([key, value]) => `${key}=${value}ms`);
  parts.push("approval_wait=not observable by the MCP server");
  return parts.join(" ");
}

function finalizeTimings(timings) {
  const result = {
    ...timings,
    approval_wait_ms: null,
    approval_wait_note: "client-side; not observable by the MCP server",
  };
  if (DEBUG_TIMING) {
    process.stderr.write(`context-vault timing ${JSON.stringify(result)}\n`);
  }
  return result;
}

function toolResult(text, structuredContent = null, isError = false, timings = null) {
  const debugTimings = DEBUG_TIMING && timings ? finalizeTimings(timings) : null;
  return {
    content: [
      {
        type: "text",
        text: `${String(text)}${debugTimings ? `\n\ntimings: ${formatTimings(debugTimings)}` : ""}`,
      },
    ],
    ...(structuredContent == null
      ? {}
      : { structuredContent: debugTimings ? { ...structuredContent, timings: debugTimings } : structuredContent }),
    isError,
  };
}

function errorResult(message) {
  return toolResult(`Context Vault error: ${message}`, { error: message }, true);
}

function resolveThreadId(params, args) {
  const meta = params?._meta && typeof params._meta === "object" ? params._meta : {};
  const candidates = [
    args?.thread_id,
    args?.threadId,
    meta.threadId,
    meta.thread_id,
    process.env.CODEX_THREAD_ID,
    process.env.CONTEXT_VAULT_THREAD_ID,
  ];
  for (const candidate of candidates) {
    const id = validateThreadId(candidate);
    if (id) return id;
  }
  return null;
}

function ensureIngest(vault, threadId, options = {}) {
  if (!threadId) return null;
  try {
    return ensureTranscriptIngested(vault, threadId, {
      maxLines: options.maxLines ?? 20000,
      timeBudgetMs: options.timeBudgetMs ?? 5000,
    });
  } catch (error) {
    return { error: error.message };
  }
}

function threadOrRecent(vault, explicit) {
  const id = validateThreadId(explicit);
  if (id) return id;
  return vault.recentThread()?.thread_id || null;
}

function bridgeStatus() {
  const socket = appServerSocket();
  let exists = false;
  try {
    exists = fs.existsSync(socket);
  } catch {
    exists = false;
  }
  return {
    socket,
    socketExists: exists,
    nativeCompactionDisabled: process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT === "1",
  };
}

function checkpointTheme(checkpoint) {
  const source = String(
    checkpoint?.focus || checkpoint?.summary || checkpoint?.reason || checkpoint?.trigger || "checkpoint",
  );
  const line = source
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return (line || "checkpoint").slice(0, 180);
}

function checkpointRangePayload(range) {
  const checkpoint = range.checkpoint;
  return {
    ref: checkpoint.ref,
    thread_id: checkpoint.thread_id,
    trigger: checkpoint.trigger,
    created_at: checkpoint.created_at,
    first_ref: checkpoint.first_ref,
    last_ref: checkpoint.last_ref,
    first_seq: range.first_seq,
    last_seq: range.last_seq,
    range_messages: range.messages,
    archive_messages: checkpoint.message_count,
    estimated_tokens: range.estimated_tokens,
    theme: checkpointTheme(checkpoint),
    reason: checkpoint.reason,
    focus: checkpoint.focus,
    summary: checkpoint.summary ? truncateToTokens(checkpoint.summary, 240) : null,
  };
}

function formatRangeLabel(range) {
  const refs = range.first_ref && range.last_ref ? `${range.first_ref}..${range.last_ref}` : "empty";
  return `${refs} (${range.range_messages} msgs, ~${range.estimated_tokens} tokens)`;
}

function formatSearchResults(results, checkpoints, query, threadId, annotations = {}) {
  const lines = [];
  lines.push(
    `Context Vault search: ${JSON.stringify(query)}${threadId ? ` in ${threadId}` : " (all threads)"}`,
  );
  lines.push(`Matches: ${results.length + checkpoints.length}`);
  for (const row of results) {
    lines.push("");
    lines.push(
      `${row.ref} [${row.role}/${row.kind}]${row.timestamp ? ` ${row.timestamp}` : ""}`,
    );
    lines.push(row.snippet);
    if (row.transcript_path) lines.push(`transcript: ${row.transcript_path}`);
    const pair = annotations.pairs?.get(row.ref);
    if (pair) lines.push(`paired tool ref: ${pair.ref} [${pair.kind}]`);
    const rangeRef = annotations.messageRanges?.get(row.ref);
    if (rangeRef) lines.push(`checkpoint range: ${rangeRef}`);
  }
  for (const row of checkpoints) {
    lines.push("");
    lines.push(`${row.ref} [checkpoint${row.trigger ? `/${row.trigger}` : ""}] ${row.created_at}`);
    const range = annotations.checkpointRanges?.get(row.ref);
    if (range) lines.push(`range: ${formatRangeLabel(range)} · ${range.theme}`);
    lines.push(truncateToTokens(row.manifest, 260, "…"));
    if (row.summary) lines.push(`summary: ${truncateToTokens(row.summary, 180, "…")}`);
  }
  if (results.length + checkpoints.length === 0) {
    lines.push("No exact matches. Try a path, command name, error string, symbol, or a longer CJK phrase.");
  } else {
    lines.push("");
    lines.push("Use vault_recall({refs:[...]}) to fetch full originals.");
  }
  return lines.join("\n");
}

function createCheckpoint(vault, threadId, input = {}) {
  const messages = vault.recentMessages(threadId, 120);
  const first = vault.checkpointRangeStart(threadId);
  const last = vault.get(
    "SELECT ref, seq FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1",
    threadId,
  );
  const checkpointCount = vault.checkpointCount(threadId);
  const checkpoints = vault.listCheckpoints(threadId, 5);
  const thread = vault.getThread(threadId);
  const placeholder = {
    ref: null,
    thread_id: threadId,
    trigger: input.trigger || "manual",
    created_at: nowIso(),
    message_count: vault.messageCount(threadId),
    summary: null,
    first_ref: first?.ref || null,
    last_ref: last?.ref || null,
    last_seq: last?.seq || null,
  };
  const manifest = buildManifest({
    thread,
    checkpoint: placeholder,
    messages,
    checkpointCount,
    checkpoints,
    maxTokens: 1150,
  });
  const created = vault.createCheckpoint({
    threadId,
    trigger: input.trigger || "manual",
    reason: input.reason || "manual",
    focus: input.focus || null,
    manifest,
    messageCount: placeholder.message_count,
    firstRef: first?.ref || null,
    lastRef: last?.ref || null,
    lastSeq: last?.seq || null,
  });
  const finalManifest = buildManifest({
    thread,
    checkpoint: created,
    messages,
    checkpointCount: vault.checkpointCount(threadId),
    checkpoints,
    maxTokens: 1150,
  });
  vault.updateCheckpoint(created.id, { manifest: finalManifest });
  return vault.get("SELECT * FROM checkpoints WHERE id = ?", created.id);
}

function recallBlock(row, kind = "message", options = {}) {
  if (kind === "checkpoint") {
    const range = options.range;
    const parts = [
      `### ${row.ref} · checkpoint${row.trigger ? ` · ${row.trigger}` : ""} · ${row.created_at}`,
      `thread: ${row.thread_id}`,
      range?.first_seq
        ? `range: ${row.first_ref || "?"}..${row.last_ref || "?"} (seq ${range.first_seq}..${range.last_seq}, ${range.messages ?? range.range_messages ?? "?"} messages)`
        : null,
      row.reason ? `reason: ${row.reason}` : null,
      row.focus ? `focus: ${row.focus}` : null,
      "",
      row.manifest || "",
    ];
    if (row.summary) parts.push("", "## Compaction summary", row.summary);
    return parts.filter((part) => part != null).join("\n");
  }
  const pairNote = options.pairRef ? ` · pair ${options.pairRef}` : "";
  const pairedNote = options.pairedOf ? ` · included as pair of ${options.pairedOf}` : "";
  return [
    `### ${row.ref} · ${row.role}/${row.kind}${row.timestamp ? ` · ${row.timestamp}` : ""}${pairNote}${pairedNote}`,
    `thread: ${row.thread_id}`,
    row.transcript_path ? `transcript: ${row.transcript_path}` : null,
    "",
    row.content,
  ]
    .filter((part) => part != null)
    .join("\n");
}

function writeRecallFile(vault, text, meta) {
  const dir = recallDir(vault.dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `recall_${stamp}_${randomSuffix()}.md`);
  writeFileAtomic(file, text, 0o600);
  return {
    file,
    bytes: Buffer.byteLength(text, "utf8"),
    tokens: estimateTokens(text),
    meta,
  };
}

function previewText(text, headChars = 2200, tailChars = 1400) {
  if (text.length <= headChars + tailChars) return text;
  return `${text.slice(0, headChars)}\n\n…[middle omitted]…\n\n${text.slice(-tailChars)}`;
}

async function handleTool(vault, name, args, meta) {
  if (name === "vault_status") {
    const totalStart = startTimer();
    const timings = {};
    const requested = validateThreadId(args?.thread_id);
    const threadId = threadOrRecent(vault, requested);
    const view = args?.view === "ranges" ? "ranges" : "summary";
    const rangeLimit = clampInt(args?.limit, 1, 50, 10);
    const ingestStart = startTimer();
    if (threadId) ensureIngest(vault, threadId, { maxLines: 10000, timeBudgetMs: 3000 });
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const statsStart = startTimer();
    const stats = vault.stats(threadId);
    const ranges = view === "ranges" && threadId
      ? vault.listCheckpointRanges(threadId, rangeLimit).map(checkpointRangePayload)
      : [];
    timings.sqlite_stats_ms = elapsedMs(statsStart);
    const payload = {
      thread_id: threadId,
      thread: stats.thread,
      messages: stats.messages,
      checkpoints: stats.checkpoints,
      view,
      ranges,
      compactionMessages: stats.compactionMessages,
      queue: stats.queue,
      latestCheckpoint: stats.latestCheckpoint
        ? {
            ref: stats.latestCheckpoint.ref,
            created_at: stats.latestCheckpoint.created_at,
            trigger: stats.latestCheckpoint.trigger,
            first_ref: stats.latestCheckpoint.first_ref,
            last_ref: stats.latestCheckpoint.last_ref,
            summary: stats.latestCheckpoint.summary
              ? truncateToTokens(stats.latestCheckpoint.summary, 200)
              : null,
          }
        : null,
      latestCompactEvent: stats.latestCompactEvent,
      dbPath: stats.dbPath,
      dataDir: stats.dataDir,
      bridge: bridgeStatus(),
      recentThreads: threadId ? undefined : vault.listThreads(5),
    };
    const lines = [
      `Context Vault: ${threadId || "no active thread"}`,
      `messages: ${payload.messages}`,
      `checkpoints: ${payload.checkpoints}`,
      `compaction summaries: ${payload.compactionMessages}`,
      `queue: pending=${payload.queue.pending} running=${payload.queue.running} started=${payload.queue.started} failed=${payload.queue.failed}`,
      `latest checkpoint: ${payload.latestCheckpoint?.ref || "none"}`,
      `latest compact event: ${payload.latestCompactEvent?.status || "none"}`,
      `db: ${payload.dbPath}`,
      `app-server socket: ${payload.bridge.socket} (${payload.bridge.socketExists ? "present" : "missing"})`,
      payload.bridge.nativeCompactionDisabled ? "native compaction: disabled by env" : null,
    ].filter(Boolean);
    if (view === "ranges") {
      lines.push("checkpoint ranges:");
      if (ranges.length === 0) {
        lines.push("- none yet; a checkpoint is created by PreCompact or vault_compact");
      } else {
        for (const range of ranges) {
          lines.push(
            `- ${range.ref} ${formatRangeLabel(range)} · ${range.theme}`,
          );
        }
        lines.push("Recall a span with vault_recall({checkpoint_ref: \"ckpt_...\"}).");
      }
    }
    if (!threadId && payload.recentThreads?.length) {
      lines.push("recent threads:");
      for (const thread of payload.recentThreads) {
        lines.push(`- ${thread.thread_id} ${thread.transcript_path || ""}`);
      }
    }
    timings.total_ms = elapsedMs(totalStart);
    return toolResult(lines.join("\n"), payload, false, timings);
  }

  if (name === "vault_search") {
    const totalStart = startTimer();
    const timings = {};
    const query = validateQuery(args?.query, 500);
    if (!query) return errorResult("query must be a non-empty string of at most 500 characters");
    const explicit = resolveThreadId({ _meta: meta }, args);
    const threadId = threadOrRecent(vault, explicit);
    const ingestStart = startTimer();
    if (threadId) ensureIngest(vault, threadId);
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const limit = clampInt(args?.limit, 1, 50, 10);
    const roles = normalizeEnumArray(args?.roles, ROLE_VALUES);
    const kinds = normalizeEnumArray(args?.kinds, KIND_VALUES);
    const searchStart = startTimer();
    const results = vault.searchMessages(query, { threadId, limit, roles, kinds });
    const checkpoints = vault.searchCheckpoints(query, { threadId, limit: Math.min(5, limit) });
    const pairs = vault.findToolPairs(results, threadId);
    const checkpointRanges = new Map();
    for (const checkpoint of checkpoints) {
      const range = vault.getCheckpointRange(checkpoint, threadId);
      if (range) checkpointRanges.set(checkpoint.ref, checkpointRangePayload(range));
    }
    const messageRanges = new Map();
    for (const row of results) {
      const checkpoint = vault.checkpointAtSeq(row.thread_id, row.seq);
      if (checkpoint) messageRanges.set(row.ref, checkpoint.ref);
    }
    timings.sqlite_search_ms = elapsedMs(searchStart);
    const text = formatSearchResults(results, checkpoints, query, threadId, {
      pairs,
      checkpointRanges,
      messageRanges,
    });
    timings.total_ms = elapsedMs(totalStart);
    return toolResult(text, {
      query,
      thread_id: threadId,
      count: results.length + checkpoints.length,
      results: results.map((row) => ({
        ref: row.ref,
        thread_id: row.thread_id,
        role: row.role,
        kind: row.kind,
        timestamp: row.timestamp,
        snippet: row.snippet,
        transcript_path: row.transcript_path,
        token_estimate: row.token_estimate,
        pair_ref: pairs.get(row.ref)?.ref || null,
        pair_kind: pairs.get(row.ref)?.kind || null,
        range_ref: messageRanges.get(row.ref) || null,
      })),
      checkpoints: checkpoints.map((row) => {
        const range = checkpointRanges.get(row.ref);
        return {
          ref: row.ref,
          thread_id: row.thread_id,
          trigger: row.trigger,
          created_at: row.created_at,
          first_ref: row.first_ref,
          last_ref: row.last_ref,
          first_seq: range?.first_seq ?? null,
          last_seq: range?.last_seq ?? null,
          range_messages: range?.range_messages ?? null,
          estimated_tokens: range?.estimated_tokens ?? null,
          theme: range?.theme || checkpointTheme(row),
          manifest: truncateToTokens(row.manifest, 300),
          summary: row.summary ? truncateToTokens(row.summary, 200) : null,
        };
      }),
    }, false, timings);
  }

  if (name === "vault_recall") {
    const totalStart = startTimer();
    const timings = {};
    const explicit = resolveThreadId({ _meta: meta }, args);
    const rawRefs = Array.isArray(args?.refs) ? args.refs : [];
    const refs = [...new Set(rawRefs.map(validateRef).filter(Boolean))].slice(0, 50);
    const checkpointRef = args?.checkpoint_ref == null ? null : validateRef(args.checkpoint_ref);
    const startRef = args?.start_ref == null ? null : validateRef(args.start_ref);
    const endRef = args?.end_ref == null ? null : validateRef(args.end_ref);
    const hasRangeSelector = args?.start_ref != null || args?.end_ref != null;
    if (args?.checkpoint_ref != null && (!checkpointRef || !checkpointRef.startsWith("ckpt_"))) {
      return errorResult("checkpoint_ref must be a checkpoint ref such as ckpt_000001");
    }
    if (args?.start_ref != null && (!startRef || !startRef.startsWith("m"))) {
      return errorResult("start_ref must be a message ref such as m000123");
    }
    if (args?.end_ref != null && (!endRef || !endRef.startsWith("m"))) {
      return errorResult("end_ref must be a message ref such as m000123");
    }
    if (hasRangeSelector && (!startRef || !endRef)) {
      return errorResult("start_ref and end_ref must be provided together");
    }
    if (checkpointRef && hasRangeSelector) {
      return errorResult("use either checkpoint_ref or start_ref/end_ref, not both");
    }

    let threadId = explicit;
    if (!threadId && checkpointRef) {
      threadId = vault.getCheckpointByRef(checkpointRef)?.thread_id || null;
    }
    if (!threadId && startRef && endRef) {
      const boundaryRows = vault.getMessagesByRefs([startRef, endRef]);
      const boundaryThreads = [...new Set(boundaryRows.map((row) => row.thread_id))];
      if (boundaryThreads.length === 1) threadId = boundaryThreads[0];
    }
    threadId = threadOrRecent(vault, threadId);
    const ingestStart = startTimer();
    if (threadId) ensureIngest(vault, threadId);
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const maxTokens = clampInt(args?.max_tokens, 200, MAX_RECALL_TOKENS, 4000);
    const includePaired = args?.include_paired !== false;
    let searchRefs = refs;
    if (searchRefs.length === 0 && !checkpointRef && !hasRangeSelector && args?.query) {
      const query = validateQuery(args.query, 500);
      if (!query) return errorResult("query must be a non-empty string of at most 500 characters");
      const searchStart = startTimer();
      const matches = vault.searchMessages(query, { threadId, limit: 8 });
      timings.sqlite_search_ms = elapsedMs(searchStart);
      searchRefs = matches.map((row) => row.ref);
    }
    searchRefs = [...new Set(searchRefs)].slice(0, 50);
    if (searchRefs.length === 0 && !checkpointRef && !hasRangeSelector) {
      return errorResult(
        "provide refs, checkpoint_ref, start_ref/end_ref, or a query with at least one match",
      );
    }
    const lookupStart = startTimer();
    const explicitMessages = vault.getMessagesByRefs(
      searchRefs.filter((ref) => ref.startsWith("m")),
      threadId,
    );
    const explicitCheckpoints = searchRefs
      .filter((ref) => ref.startsWith("ckpt_"))
      .map((ref) => vault.getCheckpointByRef(ref))
      .filter(Boolean)
      .filter((row) => !threadId || row.thread_id === threadId);
    const selected = [];
    const foundRefs = new Set();
    for (const ref of searchRefs) {
      const message = explicitMessages.find((row) => row.ref === ref);
      if (message) {
        selected.push({ kind: "message", row: message });
        foundRefs.add(ref);
        continue;
      }
      const checkpoint = explicitCheckpoints.find((row) => row.ref === ref);
      if (checkpoint) {
        selected.push({ kind: "checkpoint", row: checkpoint });
        foundRefs.add(ref);
      }
    }

    const ranges = [];
    let rangeTruncated = false;
    if (checkpointRef) {
      const checkpoint = vault.getCheckpointByRef(checkpointRef);
      if (!checkpoint || (threadId && checkpoint.thread_id !== threadId)) {
        return errorResult(`checkpoint not found: ${checkpointRef}`);
      }
      const range = vault.getCheckpointRange(checkpoint, threadId);
      if (!range) return errorResult(`checkpoint range not found: ${checkpointRef}`);
      selected.push({ kind: "checkpoint", row: checkpoint, range });
      foundRefs.add(checkpoint.ref);
      ranges.push(checkpointRangePayload(range));
      if (range.first_seq && range.last_seq) {
        const result = vault.getMessagesBySeqRange(
          checkpoint.thread_id,
          range.first_seq,
          range.last_seq,
        );
        rangeTruncated ||= result.truncated;
        for (const row of result.rows) selected.push({ kind: "message", row });
      }
    }

    if (hasRangeSelector) {
      if (!threadId) return errorResult("no active thread; pass thread_id explicitly");
      const startRow = vault.getMessageByRef(startRef, threadId);
      const endRow = vault.getMessageByRef(endRef, threadId);
      if (!startRow || !endRow) {
        return errorResult(
          `range refs not found in thread ${threadId}: ${[startRef, endRef].filter(Boolean).join(", ")}`,
        );
      }
      if (startRow.seq > endRow.seq) {
        return errorResult("start_ref must be at or before end_ref in archive order");
      }
      const result = vault.getMessagesBySeqRange(threadId, startRow.seq, endRow.seq);
      rangeTruncated ||= result.truncated;
      for (const row of result.rows) selected.push({ kind: "message", row });
      ranges.push({
        kind: "range",
        start_ref: startRef,
        end_ref: endRef,
        first_seq: startRow.seq,
        last_seq: endRow.seq,
        messages: result.rows.length,
        truncated: result.truncated,
      });
    }

    // Preserve explicit checkpoint blocks that were passed through refs.
    for (const checkpoint of explicitCheckpoints) {
      const range = vault.getCheckpointRange(checkpoint, threadId);
      if (range) ranges.push(checkpointRangePayload(range));
    }
    timings.sqlite_recall_ms = elapsedMs(lookupStart);

    const messageRows = selected
      .filter((entry) => entry.kind === "message")
      .map((entry) => entry.row);
    const pairs = vault.findToolPairs(messageRows, threadId);
    const expanded = [];
    const seenMessages = new Set();
    for (const entry of selected) {
      if (entry.kind === "checkpoint") {
        if (!expanded.some((item) => item.kind === "checkpoint" && item.row.ref === entry.row.ref)) {
          expanded.push(entry);
        }
        continue;
      }
      if (seenMessages.has(entry.row.ref)) continue;
      const pair = includePaired ? pairs.get(entry.row.ref) : null;
      expanded.push({ ...entry, pairRef: pair?.ref || null });
      seenMessages.add(entry.row.ref);
      if (pair && !seenMessages.has(pair.ref)) {
        expanded.push({
          kind: "message",
          row: pair,
          pairRef: entry.row.ref,
          pairedOf: entry.row.ref,
        });
        seenMessages.add(pair.ref);
      }
    }
    if (expanded.length === 0) {
      return errorResult(
        `no archived rows found for refs: ${searchRefs.slice(0, 20).join(", ")}${
          threadId ? ` in thread ${threadId}` : ""
        }`,
      );
    }
    const blocks = expanded.map((entry) =>
      recallBlock(entry.row, entry.kind, {
        range: entry.kind === "checkpoint"
          ? ranges.find((range) => range.ref === entry.row.ref)
          : null,
        pairRef: entry.pairRef,
        pairedOf: entry.pairedOf,
      }),
    );
    const missing = searchRefs.filter((ref) => !foundRefs.has(ref));
    const returnedRefs = expanded
      .map((entry) => entry.row.ref)
      .filter((ref) => ref.startsWith("m"));
    const selectorLines = [
      searchRefs.length ? `refs: ${searchRefs.join(", ")}` : null,
      checkpointRef ? `checkpoint_ref: ${checkpointRef}` : null,
      startRef && endRef ? `range: ${startRef}..${endRef}` : null,
      rangeTruncated
        ? "warning: range exceeded the per-call message limit; narrow start_ref/end_ref and recall the remainder"
        : null,
    ].filter(Boolean);
    const header = [
      "# Context Vault recall",
      `generated: ${nowIso()}`,
      `thread: ${threadId || "all"}`,
      ...selectorLines,
      missing.length ? `missing: ${missing.join(", ")}` : null,
      "",
    ]
      .filter((line) => line != null)
      .join("\n");
    const full = `${header}${blocks.join("\n\n")}\n`;
    const tokens = estimateTokens(full);
    if (tokens <= maxTokens) {
      timings.recall_file_ms = 0;
      timings.total_ms = elapsedMs(totalStart);
      return toolResult(
        full,
        {
          thread_id: threadId,
          refs: searchRefs,
          returned_refs: returnedRefs,
          checkpoint_ref: checkpointRef,
          range: startRef && endRef ? { start_ref: startRef, end_ref: endRef } : null,
          ranges,
          paired_refs: includePaired
            ? Object.fromEntries(
                [...pairs].map(([ref, pair]) => [ref, pair.ref]),
              )
            : {},
          truncated: rangeTruncated,
          missing,
          tokens,
          file: null,
        },
        false,
        timings,
      );
    }
    const fileStart = startTimer();
    const written = writeRecallFile(vault, full, {
      thread_id: threadId,
      refs: searchRefs,
      missing,
    });
    timings.recall_file_ms = elapsedMs(fileStart);
    const text = [
      `# Context Vault recall saved to file`,
      `The requested originals are ${formatBytes(written.bytes)} (~${written.tokens} tokens), over the ${maxTokens}-token inline budget. Read the file when needed; do not paste it wholesale into context.`,
      `file: ${written.file}`,
      `thread: ${threadId || "all"}`,
      ...selectorLines,
      missing.length ? `missing: ${missing.join(", ")}` : null,
      "",
      "## Preview",
      "```",
      previewText(full),
      "```",
    ]
      .filter((line) => line != null)
      .join("\n");
    timings.total_ms = elapsedMs(totalStart);
    return toolResult(
      text,
      {
        thread_id: threadId,
        refs: searchRefs,
        returned_refs: returnedRefs,
        checkpoint_ref: checkpointRef,
        range: startRef && endRef ? { start_ref: startRef, end_ref: endRef } : null,
        ranges,
        paired_refs: includePaired
          ? Object.fromEntries([...pairs].map(([ref, pair]) => [ref, pair.ref]))
          : {},
        truncated: rangeTruncated,
        missing,
        tokens: written.tokens,
        bytes: written.bytes,
        file: written.file,
        inline_budget_tokens: maxTokens,
      },
      false,
      timings,
    );
  }

  if (name === "vault_compact") {
    const totalStart = startTimer();
    const timings = {};
    const explicit = resolveThreadId({ _meta: meta }, args);
    const threadId = threadOrRecent(vault, explicit);
    if (!threadId) return errorResult("no active thread; pass thread_id explicitly");
    const reason = String(args?.reason || "").trim().slice(0, 500) || "manual compaction";
    const focus = String(args?.focus || "").trim().slice(0, 1000) || null;
    const ingestStart = startTimer();
    ensureIngest(vault, threadId, { maxLines: 20000, timeBudgetMs: 5000 });
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const checkpointStart = startTimer();
    const checkpoint = createCheckpoint(vault, threadId, {
      trigger: "manual",
      reason,
      focus,
    });
    timings.checkpoint_ms = elapsedMs(checkpointStart);
    const apply = args?.apply !== false;
    let queue = null;
    if (apply) {
      if (process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT === "1") {
        queue = null;
      } else {
        queue = vault.queueCompact({
          threadId,
          reason,
          focus,
          checkpointRef: checkpoint.ref,
        });
      }
    }
    const lines = [
      `Checkpoint created: ${checkpoint.ref}`,
      `thread: ${threadId}`,
      `messages: ${vault.messageCount(threadId)}`,
      `native compaction: ${
        apply
          ? queue
            ? `queued (id=${queue.id}, status=${queue.status}); it will run after this turn`
            : "not queued (native compaction disabled); use /compact manually"
          : "not requested (apply=false)"
      }`,
      "The current turn is not blocked. The compaction summary is lossy, but the exact originals remain in the archive.",
    ];
    timings.total_ms = elapsedMs(totalStart);
    return toolResult(
      lines.join("\n"),
      {
        thread_id: threadId,
        checkpoint_ref: checkpoint.ref,
        queue: queue
          ? {
              id: queue.id,
              status: queue.status,
              requested_at: queue.requested_at,
            }
          : null,
        apply,
      },
      false,
      timings,
    );
  }

  return errorResult(`unknown tool: ${name}`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function main() {
  let vault = null;
  const getVault = () => {
    if (!vault) vault = new Vault();
    return vault;
  };
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const raw = line.trim();
    if (!raw) continue;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      continue;
    }
    const id = message.id;
    const method = message.method;
    const params = message.params || {};
    const isNotification = id == null;
    try {
      if (method === "initialize") {
        reply(id, {
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "context-vault", version: VERSION },
          instructions:
            "Local exact-memory archive for Codex. Use vault_search and vault_recall after compaction or before redoing work.",
        });
        continue;
      }
      if (method === "notifications/initialized" || method === "initialized") {
        continue;
      }
      if (method === "ping") {
        reply(id, {});
        continue;
      }
      if (method === "tools/list") {
        reply(id, { tools: TOOLS });
        continue;
      }
      if (method === "tools/call") {
        const name = String(params.name || "");
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
        const result = await handleTool(getVault(), name, args, meta);
        reply(id, result);
        continue;
      }
      if (method === "resources/list") {
        reply(id, { resources: [] });
        continue;
      }
      if (method === "prompts/list") {
        reply(id, { prompts: [] });
        continue;
      }
      if (method === "logging/setLevel" || method === "notifications/cancelled") {
        if (!isNotification) reply(id, {});
        continue;
      }
      if (!isNotification) replyError(id, -32601, `method not found: ${method}`);
    } catch (error) {
      if (!isNotification) replyError(id, -32603, error?.message || String(error));
      else process.stderr.write(`context-vault mcp notification error: ${error?.message || error}\n`);
    }
  }
  if (vault) vault.close();
}

main().catch((error) => {
  process.stderr.write(`context-vault mcp fatal: ${error?.stack || error}\n`);
  process.exitCode = 1;
});
