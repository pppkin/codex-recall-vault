import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { SERVER_DIR, THREAD_A, baseRecords, cleanup, makeVault, runHook, runNode, tempDir, writeTranscript } from "./helpers.mjs";

function setup() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const codexHome = path.join(root, "codex-home");
  const transcriptPath = writeTranscript(root, THREAD_A, baseRecords());
  return { root, dataDir, codexHome, transcriptPath };
}

function hookInput(ctx, extra = {}) {
  return {
    session_id: THREAD_A,
    transcript_path: ctx.transcriptPath,
    cwd: "/workspace/example",
    model: "test-model",
    ...extra,
  };
}

function runHookWithOpenStdin(event, input, ctx) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(SERVER_DIR, "hook.mjs"), event],
      {
        cwd: path.dirname(SERVER_DIR),
        env: {
          ...process.env,
          CODEX_HOME: ctx.codexHome,
          CONTEXT_VAULT_DATA: ctx.dataDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.write(`${JSON.stringify({ hook_event_name: event, ...input })}\n`);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("hook waited for stdin EOF"));
    }, 5000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("SessionStart ingests the transcript and injects a small tool hint", () => {
  const ctx = setup();
  try {
    const output = runHook(
      "SessionStart",
      hookInput(ctx, { source: "startup" }),
      ctx,
    );
    assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(output.hookSpecificOutput.additionalContext, /vault_search/);
    assert.match(output.hookSpecificOutput.additionalContext, /vault_recall/);
    const vault = makeVault(ctx.dataDir);
    assert.equal(vault.getThread(THREAD_A).model, "test-model");
    assert.ok(vault.messageCount(THREAD_A) >= 4);
    vault.close();
  } finally {
    cleanup(ctx.root);
  }
});

test("hooks respond without waiting for stdin EOF", async () => {
  const ctx = setup();
  try {
    const result = await runHookWithOpenStdin(
      "SessionStart",
      hookInput(ctx, { source: "startup" }),
      ctx,
    );
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const output = JSON.parse(result.stdout.trim());
    assert.match(output.hookSpecificOutput.additionalContext, /vault_search/);
  } finally {
    cleanup(ctx.root);
  }
});

test("PreCompact creates a checkpoint; PostCompact queues one fallback manifest", () => {
  const ctx = setup();
  try {
    runHook("SessionStart", hookInput(ctx, { source: "startup" }), ctx);
    assert.deepEqual(runHook("PreCompact", hookInput(ctx, { trigger: "auto" }), ctx), {});

    let vault = makeVault(ctx.dataDir);
    assert.equal(vault.checkpointCount(THREAD_A), 1);
    const checkpoint = vault.latestCheckpoint(THREAD_A);
    assert.match(checkpoint.ref, /^ckpt_\d{6}$/);
    assert.match(checkpoint.first_ref, /^m\d{6}$/);
    assert.match(checkpoint.last_ref, /^m\d{6}$/);
    assert.ok(checkpoint.last_seq > 0);
    assert.match(checkpoint.manifest, /<context_vault_manifest>/);
    assert.match(checkpoint.manifest, new RegExp(`Checkpoint span: ${checkpoint.ref}`));
    assert.match(checkpoint.manifest, /"checkpoint_ref"/);
    vault.close();

    assert.deepEqual(runHook("PostCompact", hookInput(ctx, { trigger: "auto" }), ctx), {});
    vault = makeVault(ctx.dataDir);
    const pending = JSON.parse(vault.stateGet(`pending_compact_manifest:${THREAD_A}`));
    assert.equal(pending.checkpointRef, checkpoint.ref);
    assert.equal(vault.latestCompactEvent(THREAD_A).status, "completed");
    vault.close();

    const output = runHook("UserPromptSubmit", hookInput(ctx, { prompt: "continue" }), ctx);
    assert.match(output.hookSpecificOutput.additionalContext, /<context_vault_manifest>/);
    assert.match(output.hookSpecificOutput.additionalContext, /vault_search/);
    vault = makeVault(ctx.dataDir);
    assert.equal(vault.stateGet(`pending_compact_manifest:${THREAD_A}`), "");
    assert.equal(vault.stateGet(`last_injected_checkpoint:${THREAD_A}`), checkpoint.ref);
    vault.close();

    assert.deepEqual(
      runHook("UserPromptSubmit", hookInput(ctx, { prompt: "next" }), ctx),
      {},
    );
  } finally {
    cleanup(ctx.root);
  }
});

test("SessionStart(source=compact) consumes the manifest and suppresses a later PostCompact duplicate", () => {
  const ctx = setup();
  try {
    runHook("SessionStart", hookInput(ctx, { source: "startup" }), ctx);
    runHook("PreCompact", hookInput(ctx, { trigger: "auto" }), ctx);
    const compactStart = runHook(
      "SessionStart",
      hookInput(ctx, { source: "compact" }),
      ctx,
    );
    assert.match(compactStart.hookSpecificOutput.additionalContext, /<context_vault_manifest>/);

    // Some Codex versions can deliver PostCompact after SessionStart. In that
    // order the same manifest must not be injected again at the next prompt.
    runHook("PostCompact", hookInput(ctx, { trigger: "auto" }), ctx);
    assert.deepEqual(
      runHook("UserPromptSubmit", hookInput(ctx, { prompt: "continue" }), ctx),
      {},
    );
    const vault = makeVault(ctx.dataDir);
    assert.equal(vault.stateGet(`pending_compact_manifest:${THREAD_A}`), "");
    vault.close();
  } finally {
    cleanup(ctx.root);
  }
});

test("Stop is a no-op without a queue and never blocks when the worker is disabled", () => {
  const ctx = setup();
  try {
    runHook("SessionStart", hookInput(ctx, { source: "startup" }), ctx);
    assert.deepEqual(runHook("Stop", hookInput(ctx), ctx), {});

    const vault = makeVault(ctx.dataDir);
    vault.queueCompact({ threadId: THREAD_A, reason: "test" });
    vault.close();
    assert.deepEqual(
      runHook("Stop", hookInput(ctx), {
        ...ctx,
        env: { CONTEXT_VAULT_DISABLE_WORKER: "1" },
      }),
      {},
    );
  } finally {
    cleanup(ctx.root);
  }
});

test("hook failures and unknown events degrade to an empty JSON response", () => {
  const ctx = setup();
  try {
    const malformed = runNode(path.join(SERVER_DIR, "hook.mjs"), ["session-start"], {
      input: "{not json\n",
      env: { CODEX_HOME: ctx.codexHome, CONTEXT_VAULT_DATA: ctx.dataDir },
    });
    assert.equal(malformed.status, 0);
    assert.deepEqual(JSON.parse(malformed.stdout.trim()), {});

    const unknown = runHook("UnknownEvent", {}, ctx);
    assert.deepEqual(unknown, {});
  } finally {
    cleanup(ctx.root);
  }
});
