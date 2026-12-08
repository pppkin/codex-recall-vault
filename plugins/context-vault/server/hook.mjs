#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";

import { Vault } from "./db.mjs";
import {
  buildFallbackCheckpoint,
  buildManifest,
  buildStartupContext,
} from "./manifest.mjs";
import { WORKER_PATH } from "./paths.mjs";
import {
  deriveThreadIdFromPath,
  ensureTranscriptIngested,
  ingestTranscript,
  registerHookThread,
} from "./transcript.mjs";
import { nowIso, validateThreadId } from "./util.mjs";

// Codex can keep a hook's stdin write end open while it waits for the hook to
// exit. Waiting for EOF would therefore deadlock until the hook timeout. Read
// the first complete JSON value instead, with bounded fallbacks for partial or
// pretty-printed input.
const STDIN_IDLE_MS = 250;
const STDIN_NO_DATA_MS = 1500;
const STDIN_MAX_MS = 5000;

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    let idleTimer = null;
    let noDataTimer = null;
    let maxTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (noDataTimer) clearTimeout(noDataTimer);
      if (maxTimer) clearTimeout(maxTimer);
      process.stdin.pause();
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      try {
        process.stdin.destroy();
      } catch {
        // Already closed.
      }
      resolve(data);
    };

    const isCompleteJson = () => {
      const text = data.trim();
      if (!text) return false;
      try {
        JSON.parse(text);
        return true;
      } catch {
        return false;
      }
    };

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      if (isCompleteJson()) {
        finish();
        return;
      }
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (isCompleteJson()) finish();
      }, STDIN_IDLE_MS);
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);

    noDataTimer = setTimeout(() => {
      if (data.trim()) return;
      finish();
    }, STDIN_NO_DATA_MS);
    maxTimer = setTimeout(() => {
      if (data.trim()) finish();
    }, STDIN_MAX_MS);
  });
}

function parseEvent(argv, input) {
  if (input?.hook_event_name) return input.hook_event_name;
  const arg = String(argv[2] || "").toLowerCase();
  if (arg === "session-start" || arg === "sessionstart") return "SessionStart";
  if (arg === "pre-compact" || arg === "precompact") return "PreCompact";
  if (arg === "post-compact" || arg === "postcompact") return "PostCompact";
  if (arg === "user-prompt-submit" || arg === "userpromptsubmit") return "UserPromptSubmit";
  if (arg === "stop") return "Stop";
  if (arg === "session-end" || arg === "sessionend") return "SessionEnd";
  return "Unknown";
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function outputNothing() {
  output({});
}

function threadIdFor(vault, input, transcriptPath) {
  return (
    validateThreadId(input.session_id) ||
    validateThreadId(deriveThreadIdFromPath(transcriptPath)) ||
    validateThreadId(vault.recentThread()?.thread_id) ||
    null
  );
}

function ingest(vault, threadId, input, options = {}) {
  const transcriptPath = input.transcript_path || null;
  if (threadId && transcriptPath && fs.existsSync(transcriptPath)) {
    return ingestTranscript(vault, transcriptPath, {
      threadId,
      cwd: input.cwd,
      model: input.model,
      maxLines: options.maxLines ?? 5000,
      timeBudgetMs: options.timeBudgetMs ?? 8000,
    });
  }
  if (threadId) {
    return ensureTranscriptIngested(vault, threadId, {
      maxLines: options.maxLines ?? 5000,
      timeBudgetMs: options.timeBudgetMs ?? 8000,
    });
  }
  return null;
}

function latestCompactionSummary(vault, threadId) {
  const row = vault.get(
    `SELECT content FROM messages
     WHERE thread_id = ? AND kind = 'compaction' AND content LIKE 'Context compaction summary:%'
     ORDER BY id DESC LIMIT 1`,
    threadId,
  );
  if (!row) return null;
  return String(row.content).replace(/^Context compaction summary:\n?/, "").trim() || null;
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
    trigger: input.trigger || "auto",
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
    maxTokens: input.maxTokens || 1150,
  });
  const created = vault.createCheckpoint({
    threadId,
    trigger: input.trigger || "auto",
    reason: input.reason || "pre-compact",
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
    maxTokens: input.maxTokens || 1150,
  });
  vault.updateCheckpoint(created.id, { manifest: finalManifest });
  return vault.get("SELECT * FROM checkpoints WHERE id = ?", created.id);
}

function refreshCheckpointSummary(vault, checkpoint, threadId) {
  if (!checkpoint) return checkpoint;
  const summary = latestCompactionSummary(vault, threadId);
  if (!summary) return checkpoint;
  if (checkpoint.summary === summary) return checkpoint;
  vault.updateCheckpoint(checkpoint.id, { summary, completed_at: nowIso() });
  return vault.get("SELECT * FROM checkpoints WHERE id = ?", checkpoint.id);
}

function manifestFor(vault, threadId, checkpoint) {
  const messages = vault.recentMessages(threadId, 120);
  const thread = vault.getThread(threadId);
  const refreshed = refreshCheckpointSummary(vault, checkpoint, threadId);
  return buildManifest({
    thread,
    checkpoint: refreshed,
    messages,
    checkpointCount: vault.checkpointCount(threadId),
    checkpoints: vault.listCheckpoints(threadId, 6),
    maxTokens: 1150,
  });
}

function pendingKey(threadId) {
  return `pending_compact_manifest:${threadId}`;
}

function completePendingManifest(vault, threadId, checkpointRef = null) {
  vault.stateSet(pendingKey(threadId), "");
  vault.stateSet(`last_compact_context:${threadId}`, nowIso());
  if (checkpointRef) {
    vault.stateSet(`last_injected_checkpoint:${threadId}`, checkpointRef);
  }
}

function pendingManifest(vault, threadId) {
  const raw = vault.stateGet(pendingKey(threadId));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function spawnWorker(vault, queue) {
  if (!queue || queue.status !== "pending") return false;
  if (process.env.CONTEXT_VAULT_DISABLE_WORKER === "1") return false;
  if (!fs.existsSync(WORKER_PATH)) return false;
  const child = spawn(process.execPath, [WORKER_PATH, String(queue.id)], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      CONTEXT_VAULT_DATA: vault.dataDir,
    },
  });
  child.unref();
  return true;
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  const event = parseEvent(process.argv, input);
  const vault = new Vault();

  try {
    const transcriptPath = input.transcript_path || null;
    const threadId = registerHookThread(vault, input) || threadIdFor(vault, input, transcriptPath);

    if (event === "SessionStart") {
      const source = String(input.source || "startup");
      const ingestResult = threadId
        ? ingest(vault, threadId, input, {
            maxLines: source === "compact" ? 20000 : 5000,
            timeBudgetMs: source === "compact" ? 12000 : 6000,
          })
        : null;
      if (!threadId) {
        outputNothing();
        return;
      }
      let context;
      if (source === "compact") {
        let checkpoint = vault.latestCheckpoint(threadId);
        if (!checkpoint) checkpoint = buildFallbackCheckpoint(vault, threadId, "post-compact");
        context = manifestFor(vault, threadId, checkpoint);
        completePendingManifest(vault, threadId, checkpoint.ref);
      } else {
        context = buildStartupContext({
          thread: vault.getThread(threadId),
          ingestResult,
        });
      }
      output({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: context,
        },
      });
      return;
    }

    if (event === "PreCompact") {
      if (!threadId) {
        outputNothing();
        return;
      }
      ingest(vault, threadId, input, {
        maxLines: Number.POSITIVE_INFINITY,
        timeBudgetMs: 20000,
      });
      const checkpoint = createCheckpoint(vault, threadId, {
        trigger: input.trigger || "auto",
        reason: "pre-compact",
      });
      vault.stateSet(`last_precompact:${threadId}`, checkpoint.ref);
      outputNothing();
      return;
    }

    if (event === "PostCompact") {
      if (!threadId) {
        outputNothing();
        return;
      }
      ingest(vault, threadId, input, {
        maxLines: 20000,
        timeBudgetMs: 10000,
      });
      let checkpoint = vault.latestCheckpoint(threadId);
      if (!checkpoint) checkpoint = buildFallbackCheckpoint(vault, threadId, "post-compact");
      refreshCheckpointSummary(vault, checkpoint, threadId);
      vault.stateSet(
        pendingKey(threadId),
        JSON.stringify({ checkpointRef: checkpoint.ref, at: nowIso() }),
      );
      vault.recordCompactEvent({
        threadId,
        trigger: input.trigger || "auto",
        status: "completed",
        checkpointRef: checkpoint.ref,
      });
      outputNothing();
      return;
    }

    if (event === "UserPromptSubmit") {
      if (!threadId) {
        outputNothing();
        return;
      }
      const pending = pendingManifest(vault, threadId);
      if (!pending) {
        outputNothing();
        return;
      }
      const pendingAt = Date.parse(pending.at || "");
      const lastInjected = Date.parse(
        vault.stateGet(`last_compact_context:${threadId}`) || "",
      );
      const injectedCheckpoint = vault.stateGet(`last_injected_checkpoint:${threadId}`);
      if (
        (pending.checkpointRef && injectedCheckpoint === pending.checkpointRef) ||
        (Number.isFinite(lastInjected) &&
          (!Number.isFinite(pendingAt) || lastInjected >= pendingAt))
      ) {
        // SessionStart(source=compact) already injected this manifest. If
        // PostCompact ran after SessionStart, do not inject it a second time.
        completePendingManifest(vault, threadId);
        outputNothing();
        return;
      }
      ingest(vault, threadId, input, {
        maxLines: 20000,
        timeBudgetMs: 6000,
      });
      let checkpoint = pending.checkpointRef
        ? vault.getCheckpointByRef(pending.checkpointRef)
        : null;
      if (!checkpoint) checkpoint = vault.latestCheckpoint(threadId);
      if (!checkpoint) {
        completePendingManifest(vault, threadId);
        outputNothing();
        return;
      }
      completePendingManifest(vault, threadId, checkpoint.ref);
      output({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: manifestFor(vault, threadId, checkpoint),
        },
      });
      return;
    }

    if (event === "Stop") {
      if (!threadId || input.stop_hook_active === true) {
        outputNothing();
        return;
      }
      vault.recoverStaleQueue();
      const queue = vault.pendingQueue(threadId);
      if (queue?.status === "pending") spawnWorker(vault, queue);
      outputNothing();
      return;
    }

    if (event === "SessionEnd") {
      if (threadId) {
        ingest(vault, threadId, input, {
          maxLines: 2000,
          timeBudgetMs: 2000,
        });
      }
      outputNothing();
      return;
    }

    outputNothing();
  } finally {
    vault.close();
  }
}

main().catch((error) => {
  process.stderr.write(`context-vault hook error: ${error?.message || error}\n`);
  outputNothing();
  process.exitCode = 0;
});
