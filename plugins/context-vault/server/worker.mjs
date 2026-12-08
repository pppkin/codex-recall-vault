#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { compactThread } from "./bridge.mjs";
import { Vault } from "./db.mjs";
import { logDir } from "./paths.mjs";
import { nowIso, sleep } from "./util.mjs";

function retryDelays() {
  const raw = process.env.CONTEXT_VAULT_RETRY_MS;
  if (raw) {
    const values = raw
      .split(",")
      .map((value) => Number.parseInt(value.trim(), 10))
      .filter((value) => Number.isFinite(value) && value >= 0);
    if (values.length) return values;
  }
  return [1000, 3000, 7000];
}

function appendLog(vault, line) {
  try {
    const file = path.join(logDir(vault.dataDir), "worker.log");
    fs.appendFileSync(file, `${nowIso()} ${line}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort.
    }
  } catch {
    // Logging must never break the worker.
  }
}

async function main() {
  const queueId = Number.parseInt(String(process.argv[2] || ""), 10);
  if (!Number.isFinite(queueId)) return;
  const vault = new Vault();
  try {
    const queue = vault.getQueue(queueId);
    if (!queue || queue.status !== "pending") {
      appendLog(vault, `queue=${queueId} skipped status=${queue?.status || "missing"}`);
      return;
    }
    const claimed = vault.claimQueue(queueId);
    if (!claimed) {
      appendLog(vault, `queue=${queueId} not claimed`);
      return;
    }
    const delays = retryDelays();
    let lastError = null;
    const maxAttempts = Math.max(1, delays.length + 1);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const result = await compactThread({
          threadId: claimed.thread_id,
          timeoutMs: Number(process.env.CONTEXT_VAULT_COMPACT_TIMEOUT_MS || 30_000),
          initializeTimeoutMs: Number(process.env.CONTEXT_VAULT_INIT_TIMEOUT_MS || 15_000),
        });
        if (result.disabled) {
          vault.finishQueue(queueId, "skipped", result.reason);
          vault.recordCompactEvent({
            threadId: claimed.thread_id,
            queueId,
            trigger: "manual",
            status: "skipped",
            error: result.reason,
            checkpointRef: claimed.checkpoint_ref,
          });
          appendLog(vault, `queue=${queueId} skipped: ${result.reason}`);
          return;
        }
        vault.finishQueue(queueId, "started", null);
        vault.recordCompactEvent({
          threadId: claimed.thread_id,
          queueId,
          trigger: "manual",
          status: "started",
          checkpointRef: claimed.checkpoint_ref,
        });
        appendLog(vault, `queue=${queueId} started thread=${claimed.thread_id}`);
        return;
      } catch (error) {
        lastError = error;
        const retryable = Boolean(error?.retryable);
        const delay = delays[attempt - 1];
        appendLog(
          vault,
          `queue=${queueId} attempt=${attempt}/${maxAttempts} error=${String(
            error?.message || error,
          ).slice(0, 500)} retryable=${retryable}`,
        );
        if (!retryable || attempt >= maxAttempts || delay == null) break;
        await sleep(delay);
      }
    }
    const message = String(lastError?.message || lastError || "native compaction failed");
    vault.finishQueue(queueId, "failed", message);
    vault.recordCompactEvent({
      threadId: claimed.thread_id,
      queueId,
      trigger: "manual",
      status: "failed",
      error: message,
      checkpointRef: claimed.checkpoint_ref,
    });
    appendLog(vault, `queue=${queueId} failed: ${message.slice(0, 500)}`);
  } finally {
    vault.close();
  }
}

main().catch((error) => {
  process.stderr.write(`context-vault worker error: ${error?.message || error}\n`);
  process.exitCode = 0;
});
