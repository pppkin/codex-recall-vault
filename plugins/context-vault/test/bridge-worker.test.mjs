import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { compactThread } from "../server/bridge.mjs";
import { WORKER_PATH } from "../server/paths.mjs";
import {
  SERVER_DIR,
  THREAD_A,
  cleanup,
  makeVault,
  runNode,
  startFakeServer,
  tempDir,
} from "./helpers.mjs";

function setup() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  const log = path.join(root, "fake-codex.log");
  return { root, dataDir, codexHome, log };
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function enqueue(ctx, reason = "test") {
  const vault = makeVault(ctx.dataDir);
  vault.upsertThread({ threadId: THREAD_A });
  const queue = vault.queueCompact({ threadId: THREAD_A, reason });
  vault.close();
  return queue;
}

test("app-server bridge sends initialize, initialized, and thread/compact/start", async () => {
  const ctx = setup();
  const server = await startFakeServer(ctx.root, { FAKE_CODEX_LOG: ctx.log });
  try {
    const result = await compactThread({
      socketPath: server.socketPath,
      threadId: THREAD_A,
      initializeTimeoutMs: 2000,
      timeoutMs: 2000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.result.started, true);
    const messages = readLog(ctx.log);
    assert.deepEqual(
      messages.map((message) => message.method),
      ["initialize", "initialized", "thread/compact/start"],
    );
    assert.equal(messages[2].params.threadId, THREAD_A);
  } finally {
    await server.stop();
    cleanup(ctx.root);
  }
});

test("bridge resumes an inactive thread and retries compaction once", async () => {
  const ctx = setup();
  const server = await startFakeServer(ctx.root, {
    FAKE_CODEX_LOG: ctx.log,
    FAKE_CODEX_REQUIRE_RESUME: "1",
  });
  try {
    const result = await compactThread({
      socketPath: server.socketPath,
      threadId: THREAD_A,
      initializeTimeoutMs: 2000,
      timeoutMs: 2000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.resumed, true);
    assert.equal(result.result.started, true);
    const messages = readLog(ctx.log);
    assert.deepEqual(
      messages.map((message) => message.method),
      [
        "initialize",
        "initialized",
        "thread/compact/start",
        "thread/resume",
        "thread/compact/start",
      ],
    );
    assert.equal(messages[3].params.threadId, THREAD_A);
  } finally {
    await server.stop();
    cleanup(ctx.root);
  }
});

test("bridge does not resume on unrelated compaction failures", async () => {
  const ctx = setup();
  const server = await startFakeServer(ctx.root, {
    FAKE_CODEX_LOG: ctx.log,
    FAKE_CODEX_MODE: "error",
    FAKE_CODEX_ERROR: "permission denied opening rollout",
  });
  try {
    await assert.rejects(
      compactThread({
        socketPath: server.socketPath,
        threadId: THREAD_A,
        initializeTimeoutMs: 2000,
        timeoutMs: 2000,
      }),
      /permission denied opening rollout/,
    );
    const methods = readLog(ctx.log).map((message) => message.method);
    assert.deepEqual(methods, ["initialize", "initialized", "thread/compact/start"]);
  } finally {
    await server.stop();
    cleanup(ctx.root);
  }
});

test("bridge reports retryable busy errors and non-retryable failures", async () => {
  const ctx = setup();
  const busyServer = await startFakeServer(ctx.root, {
    FAKE_CODEX_LOG: ctx.log,
    FAKE_CODEX_MODE: "busy-once",
    FAKE_CODEX_COUNTER: path.join(ctx.root, "counter"),
  });
  try {
    await assert.rejects(
      compactThread({
        socketPath: busyServer.socketPath,
        threadId: THREAD_A,
        timeoutMs: 2000,
        initializeTimeoutMs: 2000,
      }),
      (error) => {
        assert.equal(error.retryable, true);
        return true;
      },
    );
    await busyServer.stop();

    const errorServer = await startFakeServer(ctx.root, {
      FAKE_CODEX_MODE: "error",
      FAKE_CODEX_ERROR: "fatal failure",
    });
    await assert.rejects(
      compactThread({
        socketPath: errorServer.socketPath,
        threadId: THREAD_A,
        timeoutMs: 2000,
        initializeTimeoutMs: 2000,
      }),
      (error) => {
        assert.equal(error.retryable, false);
        assert.match(error.message, /fatal failure/);
        return true;
      },
    );
    await errorServer.stop();
  } finally {
    await busyServer.stop();
    cleanup(ctx.root);
  }
});

test("bridge times out cleanly instead of hanging the caller", async () => {
  const ctx = setup();
  const server = await startFakeServer(ctx.root, { FAKE_CODEX_MODE: "timeout" });
  try {
    await assert.rejects(
      compactThread({
        socketPath: server.socketPath,
        threadId: THREAD_A,
        initializeTimeoutMs: 80,
        timeoutMs: 80,
      }),
      (error) => {
        assert.match(error.message, /timed out/);
        return true;
      },
    );
  } finally {
    await server.stop();
    cleanup(ctx.root);
  }
});

test("disabled bridge and missing socket never pretend compaction succeeded", async () => {
  const disabled = await compactThread({ disabled: true, threadId: THREAD_A });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.disabled, true);

  const ctx = setup();
  try {
    const previous = process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT;
    process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT = "1";
    try {
      const fromEnv = await compactThread({ threadId: THREAD_A });
      assert.equal(fromEnv.disabled, true);
    } finally {
      if (previous == null) delete process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT;
      else process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT = previous;
    }
    await assert.rejects(
      compactThread({
        socketPath: path.join(ctx.root, "missing.sock"),
        threadId: THREAD_A,
      }),
      (error) => {
        assert.equal(error.retryable, true);
        assert.match(error.message, /socket not found/);
        return true;
      },
    );
  } finally {
    cleanup(ctx.root);
  }
});

function workerEnv(ctx, extra = {}) {
  return {
    CONTEXT_VAULT_DATA: ctx.dataDir,
    CODEX_HOME: ctx.codexHome,
    CONTEXT_VAULT_APP_SERVER_SOCKET: path.join(ctx.root, "fake.sock"),
    CONTEXT_VAULT_RETRY_MS: "0,0",
    CONTEXT_VAULT_COMPACT_TIMEOUT_MS: "2000",
    CONTEXT_VAULT_INIT_TIMEOUT_MS: "2000",
    ...extra,
  };
}

test("worker claims a queue and records started after a successful bridge request", async () => {
  const ctx = setup();
  let serverInfo = null;
  try {
    const queue = enqueue(ctx);
    serverInfo = await startFakeServer(ctx.root, { FAKE_CODEX_LOG: ctx.log });
    const result = runNode(WORKER_PATH, [String(queue.id)], {
      env: workerEnv(ctx, {
        CONTEXT_VAULT_APP_SERVER_SOCKET: serverInfo.socketPath,
        FAKE_CODEX_LOG: ctx.log,
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const vault = makeVault(ctx.dataDir);
    const finished = vault.getQueue(queue.id);
    assert.equal(finished.status, "started");
    assert.equal(finished.attempts, 1);
    assert.equal(vault.latestCompactEvent(THREAD_A).status, "started");
    vault.close();
    assert.equal(
      readLog(ctx.log).filter((message) => message.method === "thread/compact/start").length,
      1,
    );
  } finally {
    if (serverInfo) await serverInfo.stop();
    cleanup(ctx.root);
  }
});

test("worker retries a busy app-server and then succeeds", async () => {
  const ctx = setup();
  let serverInfo = null;
  try {
    const queue = enqueue(ctx);
    serverInfo = await startFakeServer(ctx.root, {
      FAKE_CODEX_LOG: ctx.log,
      FAKE_CODEX_MODE: "busy-once",
      FAKE_CODEX_COUNTER: path.join(ctx.root, "counter"),
    });
    const result = runNode(WORKER_PATH, [String(queue.id)], {
      env: workerEnv(ctx, {
        CONTEXT_VAULT_APP_SERVER_SOCKET: serverInfo.socketPath,
        FAKE_CODEX_LOG: ctx.log,
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const vault = makeVault(ctx.dataDir);
    assert.equal(vault.getQueue(queue.id).status, "started");
    vault.close();
    assert.equal(
      readLog(ctx.log).filter((message) => message.method === "thread/compact/start").length,
      2,
    );
  } finally {
    if (serverInfo) await serverInfo.stop();
    cleanup(ctx.root);
  }
});

test("worker records a non-retryable failure and logs it", async () => {
  const ctx = setup();
  let serverInfo = null;
  try {
    const queue = enqueue(ctx);
    serverInfo = await startFakeServer(ctx.root, {
      FAKE_CODEX_MODE: "error",
      FAKE_CODEX_ERROR: "permission denied opening rollout",
    });
    const result = runNode(WORKER_PATH, [String(queue.id)], {
      env: workerEnv(ctx, {
        CONTEXT_VAULT_APP_SERVER_SOCKET: serverInfo.socketPath,
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    const vault = makeVault(ctx.dataDir);
    const failed = vault.getQueue(queue.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.last_error, /permission denied/);
    assert.equal(vault.latestCompactEvent(THREAD_A).status, "failed");
    vault.close();
    assert.ok(fs.existsSync(path.join(ctx.dataDir, "logs", "worker.log")));
  } finally {
    if (serverInfo) await serverInfo.stop();
    cleanup(ctx.root);
  }
});

test("worker records skipped when native compaction is disabled", () => {
  const ctx = setup();
  try {
    const queue = enqueue(ctx);
    const result = runNode(WORKER_PATH, [String(queue.id)], {
      env: workerEnv(ctx, { CONTEXT_VAULT_DISABLE_NATIVE_COMPACT: "1" }),
    });
    assert.equal(result.status, 0, result.stderr);
    const vault = makeVault(ctx.dataDir);
    assert.equal(vault.getQueue(queue.id).status, "skipped");
    assert.equal(vault.latestCompactEvent(THREAD_A).status, "skipped");
    vault.close();
  } finally {
    cleanup(ctx.root);
  }
});

test("worker ignores an already claimed or missing queue id", () => {
  const ctx = setup();
  try {
    const queue = enqueue(ctx);
    const vault = makeVault(ctx.dataDir);
    vault.claimQueue(queue.id);
    vault.close();
    const result = runNode(WORKER_PATH, [String(queue.id)], { env: workerEnv(ctx) });
    assert.equal(result.status, 0, result.stderr);
    const after = makeVault(ctx.dataDir);
    assert.equal(after.getQueue(queue.id).status, "running");
    after.close();

    const missing = runNode(WORKER_PATH, ["999999"], { env: workerEnv(ctx) });
    assert.equal(missing.status, 0, missing.stderr);
  } finally {
    cleanup(ctx.root);
  }
});
