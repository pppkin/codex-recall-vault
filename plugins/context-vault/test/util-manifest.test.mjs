import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildManifest,
  buildStartupContext,
  extractSearchHints,
} from "../server/manifest.mjs";
import {
  clampInt,
  estimateTokens,
  escapeLike,
  likePattern,
  normalizeEnumArray,
  parseBool,
  truncateToTokens,
  validateQuery,
  validateRef,
  validateThreadId,
  writeFileAtomic,
} from "../server/util.mjs";
import { cleanup, tempDir } from "./helpers.mjs";

test("token estimates are conservative and truncation respects a budget", () => {
  assert.equal(estimateTokens(""), 0);
  assert.ok(estimateTokens("abcdef") > 0);
  assert.ok(estimateTokens("数据库") >= 2);
  const text = "a".repeat(10_000);
  const truncated = truncateToTokens(text, 100);
  assert.ok(estimateTokens(truncated) <= 101);
  assert.match(truncated, /truncated/);
});

test("validators reject traversal, injected refs, and oversized queries", () => {
  assert.equal(validateThreadId("11111111-1111-4111-8111-111111111111"), "11111111-1111-4111-8111-111111111111");
  assert.equal(validateThreadId("../../etc/passwd"), null);
  assert.equal(validateThreadId("thread with spaces"), null);
  assert.equal(validateThreadId(null), null);
  assert.equal(validateRef("m000001"), "m000001");
  assert.equal(validateRef("ckpt_000001"), "ckpt_000001");
  assert.equal(validateRef("m1 OR 1=1"), null);
  assert.equal(validateRef("../m000001"), null);
  assert.equal(validateQuery("  "), null);
  assert.equal(validateQuery("x".repeat(501)), null);
  assert.equal(validateQuery("  exact path  "), "exact path");
  assert.equal(escapeLike("50%_done\\"), "50\\%\\_done\\\\");
  assert.equal(likePattern("a%b"), "%a\\%b%");
  assert.equal(clampInt("99", 1, 10, 3), 10);
  assert.equal(clampInt("nope", 1, 10, 3), 3);
  assert.equal(parseBool("yes"), true);
  assert.equal(parseBool("off", true), false);
  assert.deepEqual(normalizeEnumArray(["user", "user", "bad"], new Set(["user"])), ["user"]);
});

test("atomic writes replace content with restrictive permissions", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "nested", "data.txt");
    writeFileAtomic(file, "first", 0o600);
    writeFileAtomic(file, "second", 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "second");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  } finally {
    cleanup(dir);
  }
});

test("search hints prioritize paths, commands, errors, symbols, and CJK prompts", () => {
  const hints = extractSearchHints(
    [
      {
        role: "user",
        content: "请查看 /home/user/projects/app/src/server.mjs 并修复 ENOENT，运行 npm test -- --grep login",
      },
      {
        role: "assistant",
        content: "The failure was ERR_MODULE_NOT_FOUND in loadContextVault.",
      },
    ],
    20,
  );
  assert.ok(hints.some((hint) => hint.includes("/home/user/projects/app/src/server.mjs")));
  assert.ok(hints.some((hint) => hint.includes("ENOENT")));
  assert.ok(hints.some((hint) => hint.includes("npm test")));
  assert.ok(hints.length <= 20);
});

test("manifest includes recovery instructions and stays within its budget", () => {
  const messages = Array.from({ length: 80 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    kind: index % 3 ? "message" : "tool_output",
    content: `step ${index}: /home/user/project/file-${index}.ts ENOENT npm test --case ${index}`,
  }));
  for (const maxTokens of [200, 300, 600, 1150]) {
    const manifest = buildManifest({
      thread: { thread_id: "11111111-1111-4111-8111-111111111111", message_count: 80 },
      checkpoint: {
        ref: "ckpt_000001",
        created_at: "2026-01-01T00:00:00.000Z",
        trigger: "auto",
        message_count: 80,
        summary: "summary ".repeat(500),
      },
      messages,
      checkpointCount: 3,
      maxTokens,
    });
    assert.match(manifest, /<context_vault_manifest>/);
    assert.match(manifest, /vault_search/);
    assert.match(manifest, /vault_recall/);
    assert.ok(
      estimateTokens(manifest) <= maxTokens,
      `manifest used ${estimateTokens(manifest)} > ${maxTokens} tokens`,
    );
  }
});

test("manifest is a handoff capsule with ranges, acceptance anchors, and paired tool evidence", () => {
  const messages = [
    {
      role: "user",
      kind: "message",
      content: "Acceptance: must preserve /tmp/app/server.mjs and run npm test -- --grep login",
    },
    {
      role: "assistant",
      kind: "tool_call",
      item_id: "call-7",
      content: "tool call: exec\n{\"cmd\":\"npm test -- --grep login\"}",
    },
    {
      role: "tool",
      kind: "tool_output",
      item_id: "call-7",
      content: "tool output: exec\nENOENT /tmp/app/server.mjs",
    },
    {
      role: "assistant",
      kind: "message",
      content: "Implemented the loader and verified the focused test.",
    },
  ];
  const manifest = buildManifest({
    thread: { thread_id: "11111111-1111-4111-8111-111111111111" },
    checkpoint: {
      ref: "ckpt_000009",
      thread_id: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-01-01T00:00:00.000Z",
      trigger: "auto",
      message_count: 42,
      first_ref: "m000030",
      last_ref: "m000042",
      last_seq: 42,
    },
    checkpoints: [
      {
        ref: "ckpt_000008",
        first_ref: "m000010",
        last_ref: "m000029",
        focus: "API implementation",
      },
    ],
    messages,
    checkpointCount: 9,
    maxTokens: 1150,
  });

  assert.match(manifest, /Checkpoint span: ckpt_000009 m000030\.\.m000042/);
  assert.match(manifest, /ckpt_000008 m000010\.\.m000029 · API implementation/);
  assert.match(manifest, /vault_status\(\{"view":"ranges"/);
  assert.match(manifest, /"checkpoint_ref": "ckpt_000009"/);
  assert.match(manifest, /Acceptance: must preserve \/tmp\/app\/server\.mjs/);
  assert.match(manifest, /Paired tool evidence/);
  assert.match(manifest, /tool call: exec[\s\S]*-> tool output: exec/);
  assert.match(manifest, /do not repeat completed work/i);
});

test("startup context is small and names the archive tools", () => {
  const context = buildStartupContext({
    thread: { thread_id: "11111111-1111-4111-8111-111111111111" },
  });
  assert.match(context, /vault_search/);
  assert.match(context, /vault_recall/);
  assert.ok(estimateTokens(context) < 320);
});
