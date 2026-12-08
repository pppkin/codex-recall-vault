import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  THREAD_A,
  THREAD_B,
  cleanup,
  makeVault,
  mcpSession,
  seedMessages,
  tempDir,
} from "./helpers.mjs";

function call(id, name, args = {}, meta = null) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    },
  };
}

function responseFor(messages, id) {
  const message = messages.find((value) => value.id === id);
  assert.ok(message, `missing JSON-RPC response ${id}`);
  return message;
}

function setup() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  const vault = makeVault(dataDir);
  const inserted = seedMessages(vault, THREAD_A, [
    {
      role: "user",
      content: "Fix /home/user/app/server.mjs and preserve npm test -- --grep login",
    },
    {
      role: "tool",
      kind: "tool_output",
      content: "ENOENT: no such file or directory, open '/home/user/app/server.mjs'",
    },
    {
      role: "user",
      content: "中文数据库精确检索，保留这一段原文。",
    },
  ]);
  seedMessages(vault, THREAD_B, [
    { role: "user", content: "THREAD_B_ONLY alpha database note" },
  ]);
  vault.close();
  return { root, dataDir, codexHome, refs: inserted.refs };
}

function initMessages() {
  return { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
}

test("MCP lists exactly the four vault tools", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [initMessages(), { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }],
      ctx,
    );
    const init = responseFor(messages, 1);
    assert.equal(init.result.serverInfo.name, "context-vault");
    const list = responseFor(messages, 2).result.tools;
    assert.deepEqual(
      list.map((tool) => tool.name).sort(),
      ["vault_compact", "vault_recall", "vault_search", "vault_status"],
    );
    const byName = Object.fromEntries(list.map((tool) => [tool.name, tool]));
    for (const name of ["vault_status", "vault_search"]) {
      assert.deepEqual(byName[name].annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
    for (const name of ["vault_recall", "vault_compact"]) {
      assert.deepEqual(byName[name].annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
    assert.equal(byName.vault_recall.inputSchema.properties.mode, undefined);
  } finally {
    cleanup(ctx.root);
  }
});

test("debug timing separates ingest and SQLite work and marks approval as unobservable", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [call(1, "vault_search", { query: "ENOENT" }, { threadId: THREAD_A })],
      { ...ctx, env: { CONTEXT_VAULT_DEBUG_TIMING: "1" } },
    );
    const result = responseFor(messages, 1).result;
    assert.equal(typeof result.structuredContent.timings.ensure_ingest_ms, "number");
    assert.equal(typeof result.structuredContent.timings.sqlite_search_ms, "number");
    assert.equal(result.structuredContent.timings.approval_wait_ms, null);
    assert.match(result.structuredContent.timings.approval_wait_note, /client-side/);
    assert.match(result.content[0].text, /approval_wait=not observable/);
  } finally {
    cleanup(ctx.root);
  }
});

test("timings stay gated unless CONTEXT_VAULT_DEBUG_TIMING is enabled", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [call(1, "vault_search", { query: "ENOENT" }, { threadId: THREAD_A })],
      ctx,
    );
    const result = responseFor(messages, 1).result;
    assert.equal(result.structuredContent.timings, undefined);
    assert.doesNotMatch(result.content[0].text, /timings:/);
  } finally {
    cleanup(ctx.root);
  }
});

test("vault_search uses _meta.threadId, FTS, and CJK fallback without cross-thread leakage", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [
        call(1, "vault_search", { query: "ENOENT" }, { threadId: THREAD_A }),
        call(2, "vault_search", { query: "数据库" }, { threadId: THREAD_A }),
        call(3, "vault_search", { query: "alpha" }, { threadId: THREAD_B }),
        call(4, "vault_search", { query: "alpha" }, { threadId: THREAD_A }),
      ],
      ctx,
    );
    const first = responseFor(messages, 1).result;
    assert.equal(first.structuredContent.thread_id, THREAD_A);
    assert.ok(first.structuredContent.results.some((row) => row.kind === "tool_output"));
    assert.match(first.content[0].text, /vault_recall/);

    const cjk = responseFor(messages, 2).result;
    assert.ok(cjk.structuredContent.results.some((row) => row.snippet.includes("数据库")));

    const other = responseFor(messages, 3).result;
    assert.equal(other.structuredContent.thread_id, THREAD_B);
    assert.ok(other.structuredContent.results.every((row) => row.thread_id === THREAD_B));

    const none = responseFor(messages, 4).result;
    assert.equal(none.structuredContent.count, 0);
  } finally {
    cleanup(ctx.root);
  }
});

test("vault_recall returns exact text by ref and validates hostile refs", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [
        call(1, "vault_recall", { refs: [ctx.refs[1]], thread_id: THREAD_A }),
        call(2, "vault_recall", { refs: ["../etc/passwd", "m1 OR 1=1"], thread_id: THREAD_A }),
      ],
      ctx,
    );
    const exact = responseFor(messages, 1).result;
    assert.equal(exact.isError, false);
    assert.match(exact.content[0].text, /ENOENT: no such file or directory/);
    assert.equal(exact.structuredContent.file, null);

    const invalid = responseFor(messages, 2).result;
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /provide refs/);
  } finally {
    cleanup(ctx.root);
  }
});

test("oversized recall is written outside context with a bounded preview", () => {
  const ctx = setup();
  try {
    const vault = makeVault(ctx.dataDir);
    const inserted = seedMessages(vault, THREAD_A, [
      {
        sourceKey: "oversized-recall",
        role: "tool",
        kind: "tool_output",
        content: `HUGE_START ${'exact-output '.repeat(4000)} HUGE_END`,
      },
    ]);
    vault.close();

    const messages = mcpSession(
      [
        call(
          1,
          "vault_recall",
          { refs: [inserted.refs[0]], thread_id: THREAD_A, max_tokens: 200 },
        ),
      ],
      ctx,
    );
    const result = responseFor(messages, 1).result;
    assert.ok(result.structuredContent.file, "expected a recall file");
    assert.match(result.content[0].text, /saved to file/);
    assert.ok(result.structuredContent.tokens > 200);
    assert.ok(fs.existsSync(result.structuredContent.file));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(result.structuredContent.file).mode & 0o777, 0o600);
    }
    const saved = fs.readFileSync(result.structuredContent.file, "utf8");
    assert.match(saved, /HUGE_START/);
    assert.match(saved, /HUGE_END/);
  } finally {
    cleanup(ctx.root);
  }
});

test("vault_compact creates a checkpoint and degrades when native compaction is disabled", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [
        call(
          1,
          "vault_compact",
          { reason: "test checkpoint", focus: "keep exact paths", apply: false, thread_id: THREAD_A },
        ),
        call(
          2,
          "vault_compact",
          { reason: "disabled bridge", apply: true, thread_id: THREAD_A },
        ),
      ],
      { ...ctx, env: { CONTEXT_VAULT_DISABLE_NATIVE_COMPACT: "1" } },
    );
    const manual = responseFor(messages, 1).result;
    assert.equal(manual.isError, false);
    assert.match(manual.content[0].text, /not requested \(apply=false\)/);
    assert.equal(manual.structuredContent.queue, null);

    const disabled = responseFor(messages, 2).result;
    assert.match(disabled.content[0].text, /native compaction disabled/);
    assert.equal(disabled.structuredContent.queue, null);

    const vault = makeVault(ctx.dataDir);
    assert.equal(vault.checkpointCount(THREAD_A), 2);
    assert.equal(vault.pendingQueue(THREAD_A), null);
    vault.close();
  } finally {
    cleanup(ctx.root);
  }
});

test("vault_status reports archive and bridge state", () => {
  const ctx = setup();
  try {
    const messages = mcpSession(
      [call(1, "vault_status", { thread_id: THREAD_A })],
      { ...ctx, env: { CONTEXT_VAULT_APP_SERVER_SOCKET: path.join(ctx.root, "missing.sock") } },
    );
    const result = responseFor(messages, 1).result;
    assert.equal(result.structuredContent.messages, 3);
    assert.equal(result.structuredContent.thread_id, THREAD_A);
    assert.equal(result.structuredContent.bridge.socketExists, false);
    assert.match(result.content[0].text, /app-server socket: .*missing/);
  } finally {
    cleanup(ctx.root);
  }
});
