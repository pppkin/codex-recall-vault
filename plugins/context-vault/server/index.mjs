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
      "Show the local Context Vault archive and compaction status for a thread. Use after compaction or when exact history may be missing.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Optional Codex thread id." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vault_search",
    description:
      "Search exact archived messages, tool calls, tool output and compaction checkpoints by keyword or path. Returns short refs and snippets; use vault_recall for full originals.",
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
      "Fetch exact original archived text by refs (m000123 / ckpt_000001) or by a search query. Oversized results are written to a local file and returned as a path plus preview, never dumped wholesale into context.",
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

function formatSearchResults(results, checkpoints, query, threadId) {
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
  }
  for (const row of checkpoints) {
    lines.push("");
    lines.push(`${row.ref} [checkpoint${row.trigger ? `/${row.trigger}` : ""}] ${row.created_at}`);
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
  const first = vault.get(
    "SELECT ref, seq FROM messages WHERE thread_id = ? ORDER BY seq ASC LIMIT 1",
    threadId,
  );
  const last = vault.get(
    "SELECT ref, seq FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1",
    threadId,
  );
  const checkpointCount = vault.checkpointCount(threadId);
  const thread = vault.getThread(threadId);
  const placeholder = {
    ref: null,
    thread_id: threadId,
    trigger: input.trigger || "manual",
    created_at: nowIso(),
    message_count: vault.messageCount(threadId),
    summary: null,
  };
  const manifest = buildManifest({
    thread,
    checkpoint: placeholder,
    messages,
    checkpointCount,
    maxTokens: 1150,
  });
  return vault.createCheckpoint({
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
}

function recallBlock(row, kind = "message") {
  if (kind === "checkpoint") {
    const parts = [
      `### ${row.ref} · checkpoint${row.trigger ? ` · ${row.trigger}` : ""} · ${row.created_at}`,
      `thread: ${row.thread_id}`,
      row.reason ? `reason: ${row.reason}` : null,
      row.focus ? `focus: ${row.focus}` : null,
      "",
      row.manifest || "",
    ];
    if (row.summary) parts.push("", "## Compaction summary", row.summary);
    return parts.filter((part) => part != null).join("\n");
  }
  return [
    `### ${row.ref} · ${row.role}/${row.kind}${row.timestamp ? ` · ${row.timestamp}` : ""}`,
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
    const ingestStart = startTimer();
    if (threadId) ensureIngest(vault, threadId, { maxLines: 10000, timeBudgetMs: 3000 });
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const statsStart = startTimer();
    const stats = vault.stats(threadId);
    timings.sqlite_stats_ms = elapsedMs(statsStart);
    const payload = {
      thread_id: threadId,
      thread: stats.thread,
      messages: stats.messages,
      checkpoints: stats.checkpoints,
      compactionMessages: stats.compactionMessages,
      queue: stats.queue,
      latestCheckpoint: stats.latestCheckpoint
        ? {
            ref: stats.latestCheckpoint.ref,
            created_at: stats.latestCheckpoint.created_at,
            trigger: stats.latestCheckpoint.trigger,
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
    timings.sqlite_search_ms = elapsedMs(searchStart);
    const text = formatSearchResults(results, checkpoints, query, threadId);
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
      })),
      checkpoints: checkpoints.map((row) => ({
        ref: row.ref,
        thread_id: row.thread_id,
        trigger: row.trigger,
        created_at: row.created_at,
        manifest: truncateToTokens(row.manifest, 300),
        summary: row.summary ? truncateToTokens(row.summary, 200) : null,
      })),
    }, false, timings);
  }

  if (name === "vault_recall") {
    const totalStart = startTimer();
    const timings = {};
    const explicit = resolveThreadId({ _meta: meta }, args);
    const threadId = threadOrRecent(vault, explicit);
    const ingestStart = startTimer();
    if (threadId) ensureIngest(vault, threadId);
    timings.ensure_ingest_ms = elapsedMs(ingestStart);
    const maxTokens = clampInt(args?.max_tokens, 200, MAX_RECALL_TOKENS, 4000);
    let refs = Array.isArray(args?.refs) ? args.refs : [];
    refs = refs.map(validateRef).filter(Boolean);
    if (refs.length === 0 && args?.query) {
      const query = validateQuery(args.query, 500);
      if (!query) return errorResult("query must be a non-empty string of at most 500 characters");
      const searchStart = startTimer();
      const matches = vault.searchMessages(query, { threadId, limit: 8 });
      timings.sqlite_search_ms = elapsedMs(searchStart);
      refs = matches.map((row) => row.ref);
    }
    refs = [...new Set(refs)].slice(0, 50);
    if (refs.length === 0) {
      return errorResult("provide refs returned by vault_search, or a query with at least one match");
    }
    const lookupStart = startTimer();
    const messageRows = vault.getMessagesByRefs(
      refs.filter((ref) => ref.startsWith("m")),
      threadId,
    );
    const checkpointRows = refs
      .filter((ref) => ref.startsWith("ckpt_"))
      .map((ref) => vault.getCheckpointByRef(ref))
      .filter(Boolean)
      .filter((row) => !threadId || row.thread_id === threadId);
    timings.sqlite_recall_ms = elapsedMs(lookupStart);
    const blocks = [];
    const foundRefs = new Set();
    for (const ref of refs) {
      const message = messageRows.find((row) => row.ref === ref);
      if (message) {
        blocks.push(recallBlock(message, "message"));
        foundRefs.add(ref);
        continue;
      }
      const checkpoint = checkpointRows.find((row) => row.ref === ref);
      if (checkpoint) {
        blocks.push(recallBlock(checkpoint, "checkpoint"));
        foundRefs.add(ref);
      }
    }
    if (blocks.length === 0) {
      return errorResult(
        `no archived rows found for refs: ${refs.slice(0, 20).join(", ")}${
          threadId ? ` in thread ${threadId}` : ""
        }`,
      );
    }
    const missing = refs.filter((ref) => !foundRefs.has(ref));
    const header = [
      "# Context Vault recall",
      `generated: ${nowIso()}`,
      `thread: ${threadId || "all"}`,
      `refs: ${refs.join(", ")}`,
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
          refs,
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
      refs,
      missing,
    });
    timings.recall_file_ms = elapsedMs(fileStart);
    const text = [
      `# Context Vault recall saved to file`,
      `The requested originals are ${formatBytes(written.bytes)} (~${written.tokens} tokens), over the ${maxTokens}-token inline budget. Read the file when needed; do not paste it wholesale into context.`,
      `file: ${written.file}`,
      `thread: ${threadId || "all"}`,
      `refs: ${refs.join(", ")}`,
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
        refs,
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
