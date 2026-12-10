import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { Vault } from "../server/db.mjs";
import {
  deriveThreadIdFromPath,
  ingestTranscript,
  parseLine,
  readIncremental,
} from "../server/transcript.mjs";
import {
  THREAD_A,
  THREAD_B,
  appendTranscript,
  cleanup,
  compactionSummary,
  contextCompactionEvent,
  makeVault,
  responseMessage,
  responseReasoning,
  responseToolCall,
  responseToolOutput,
  seedMessages,
  sessionMeta,
  tempDir,
  tokenCount,
  writeTranscript,
} from "./helpers.mjs";

function baseRecords(threadId = THREAD_A) {
  return [
    sessionMeta(threadId),
    responseMessage("u1", "user", "Please fix /home/user/app/server.mjs and run npm test"),
    responseReasoning("r1", "The failing symbol is loadContextVault."),
    responseToolCall("fc1", "exec", '{"cmd":"npm test"}'),
    responseToolOutput("fo1", "fc1", "ENOENT: missing /home/user/app/server.mjs"),
    tokenCount(1234, 5678, 100000),
    compactionSummary("Goal: fix the server. Keep npm test and file paths exact."),
    contextCompactionEvent("cc1"),
  ];
}

test("thread ids are derived only from UUID-shaped transcript names", () => {
  assert.equal(deriveThreadIdFromPath(`/tmp/rollout-${THREAD_A}.jsonl`), THREAD_A);
  assert.equal(deriveThreadIdFromPath("/tmp/not-a-thread.jsonl"), null);
});

test("parseLine handles modern response items, metadata, compaction, and bad JSON", () => {
  const context = { threadId: THREAD_A, transcriptPath: "/tmp/transcript.jsonl" };
  const parsedMessage = parseLine(JSON.stringify(responseMessage("u1", "user", "hello")), context);
  assert.equal(parsedMessage.record.role, "user");
  assert.equal(parsedMessage.record.content, "hello");

  const parsedMeta = parseLine(JSON.stringify(sessionMeta(THREAD_A)), context);
  assert.equal(parsedMeta.meta.threadId, THREAD_A);
  assert.equal(parsedMeta.meta.model, "test-model");

  const parsedSummary = parseLine(JSON.stringify(compactionSummary("remember this")), context);
  assert.equal(parsedSummary.record.kind, "compaction");
  assert.match(parsedSummary.record.content, /remember this/);

  assert.equal(parseLine("not json", context).error, "invalid-json");
  assert.equal(parseLine("[]", context).error, "invalid-record");

  const parsedCall = parseLine(JSON.stringify(responseToolCall("fc1", "exec", "{}")), context);
  const parsedOutput = parseLine(
    JSON.stringify(responseToolOutput("fo1", "fc1", "tool result")),
    context,
  );
  assert.equal(parsedCall.record.itemId, "fc1");
  assert.equal(parsedOutput.record.itemId, "fc1");
});

test("incremental reads preserve partial lines until they are complete", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "incremental.jsonl");
    fs.writeFileSync(file, "one\npartial");
    const first = readIncremental(file, 0);
    assert.deepEqual(first.lines, ["one"]);
    assert.equal(first.remainder, "partial");
    assert.equal(first.nextOffset, 4);
    fs.appendFileSync(file, "\n two\n");
    const second = readIncremental(file, first.nextOffset, first.inode);
    assert.deepEqual(second.lines, ["partial", " two"]);
    assert.equal(second.remainder, "");
  } finally {
    cleanup(dir);
  }
});

test("ingest deduplicates records, tolerates corruption, and records token metadata", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    const file = writeTranscript(dir, THREAD_A, [
      ...baseRecords(),
      "{broken json",
      responseMessage("u1", "user", "Please fix /home/user/app/server.mjs and run npm test"),
      responseToolOutput("empty", "fc1", "   "),
    ]);
    const result = ingestTranscript(vault, file, { maxLines: 1000, timeBudgetMs: 10_000 });
    assert.equal(result.threadId, THREAD_A);
    assert.equal(result.inserted, 6);
    assert.equal(result.errors, 1);
    assert.equal(vault.messageCount(THREAD_A), 6);
    const thread = vault.getThread(THREAD_A);
    assert.equal(thread.model, "test-model");
    assert.equal(thread.model_provider, "test-provider");
    assert.equal(thread.last_context_tokens, 1234);
    assert.equal(thread.last_total_tokens, 5678);
    assert.equal(thread.model_context_window, 100000);
    assert.ok(thread.last_compacted_at);
    assert.equal(vault.stats(THREAD_A).compactionMessages, 2);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("incremental ingest inserts only new lines and survives transcript truncation", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    const file = writeTranscript(dir, THREAD_A, [
      sessionMeta(THREAD_A),
      responseMessage("u1", "user", "first message with a long original body ".repeat(20)),
      responseToolOutput("t1", "call1", "original tool output that will disappear"),
    ]);
    assert.equal(ingestTranscript(vault, file).inserted, 2);

    appendTranscript(file, [responseMessage("u2", "user", "second message")]);
    const second = ingestTranscript(vault, file);
    assert.equal(second.inserted, 1);
    assert.equal(vault.messageCount(THREAD_A), 3);

    fs.writeFileSync(
      file,
      `${JSON.stringify(sessionMeta(THREAD_A))}\n${JSON.stringify(
        responseMessage("u1", "user", "rewritten short copy"),
      )}\n${JSON.stringify(responseMessage("u3", "assistant", "after rewrite"))}\n`,
    );
    const third = ingestTranscript(vault, file);
    assert.equal(third.inserted, 1);
    assert.equal(vault.messageCount(THREAD_A), 4);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("FTS5, CJK and short-query fallback search only the requested thread", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    seedMessages(vault, THREAD_A, [
      { content: "alpha beta gamma", role: "user" },
      { content: "tool output ENOENT /tmp/app/server.ts", role: "tool", kind: "tool_output" },
      { content: "这是中文数据库精确检索测试", role: "user" },
      { content: "progress is 100% complete", role: "assistant" },
    ]);
    seedMessages(vault, THREAD_B, [{ content: "alpha belongs to another thread", role: "user" }]);

    const beta = vault.searchMessages("beta", { threadId: THREAD_A });
    assert.equal(beta.length, 1);
    assert.match(beta[0].content, /alpha beta/);
    assert.equal(vault.searchMessages("alpha", { threadId: THREAD_A }).length, 1);
    assert.equal(vault.searchMessages("ENOENT", { threadId: THREAD_A })[0].kind, "tool_output");
    assert.equal(vault.searchMessages("数据库", { threadId: THREAD_A }).length, 1);
    assert.equal(vault.searchMessages("中文", { threadId: THREAD_A }).length, 1);
    assert.equal(vault.searchMessages("100%", { threadId: THREAD_A }).length, 1);
    assert.equal(vault.searchMessages("%' OR 1=1 --", { threadId: THREAD_A }).length, 0);
    assert.equal(vault.searchMessages("alpha", { threadId: THREAD_B }).length, 1);

    const roles = vault.searchMessages("ENOENT", { threadId: THREAD_A, roles: ["tool"] });
    assert.equal(roles.length, 1);
    const wrongRole = vault.searchMessages("ENOENT", { threadId: THREAD_A, roles: ["user"] });
    assert.equal(wrongRole.length, 0);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("ref lookup is validated, ordered, and thread-isolated", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    const inserted = seedMessages(vault, THREAD_A, [
      { content: "first" },
      { content: "second" },
    ]);
    assert.equal(inserted.inserted, 2);
    const refs = inserted.refs;
    assert.deepEqual(
      vault.getMessagesByRefs([refs[1], refs[0], refs[0], "bad"], THREAD_A).map((row) => row.ref),
      [refs[1], refs[0]],
    );
    assert.equal(vault.getMessagesByRefs([refs[0]], THREAD_B).length, 0);
    assert.deepEqual(vault.getMessagesByRefs(["m999999"], THREAD_A), []);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("checkpoint spans and inclusive message ranges are resolvable", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    const inserted = seedMessages(vault, THREAD_A, [
      { content: "range one" },
      { content: "range two" },
      { content: "range three" },
      { content: "range four" },
      { content: "range five" },
    ]);
    const rows = inserted.refs.map((ref) => vault.getMessageByRef(ref, THREAD_A));
    const first = vault.createCheckpoint({
      threadId: THREAD_A,
      trigger: "auto",
      reason: "first span",
      manifest: "first checkpoint",
      messageCount: 5,
      firstRef: rows[0].ref,
      lastRef: rows[2].ref,
      lastSeq: rows[2].seq,
    });
    assert.equal(vault.checkpointRangeStart(THREAD_A).seq, rows[3].seq);

    const second = vault.createCheckpoint({
      threadId: THREAD_A,
      trigger: "auto",
      reason: "second span",
      manifest: "second checkpoint",
      messageCount: 5,
      firstRef: rows[3].ref,
      lastRef: rows[4].ref,
      lastSeq: rows[4].seq,
    });
    const ranges = vault.listCheckpointRanges(THREAD_A);
    assert.deepEqual(
      ranges.map((range) => range.checkpoint.ref),
      [second.ref, first.ref],
    );
    assert.equal(ranges[0].messages, 2);
    assert.equal(ranges[1].messages, 3);
    assert.equal(ranges[1].first_seq, rows[0].seq);
    assert.equal(ranges[1].last_seq, rows[2].seq);
    assert.equal(vault.getCheckpointRange(second.ref, THREAD_B), null);
    assert.equal(
      vault.checkpointAtSeq(THREAD_A, rows[3].seq).ref,
      second.ref,
    );

    const range = vault.getMessagesBySeqRange(THREAD_A, rows[1].seq, rows[3].seq);
    assert.deepEqual(
      range.rows.map((row) => row.content),
      ["range two", "range three", "range four"],
    );
    assert.equal(range.truncated, false);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("tool call and output rows pair by call item id", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    const inserted = seedMessages(vault, THREAD_A, [
      {
        kind: "tool_call",
        role: "assistant",
        itemId: "call-42",
        content: "tool call: exec\n{\"cmd\":\"npm test\"}",
      },
      {
        kind: "tool_output",
        role: "tool",
        itemId: "call-42",
        content: "tool output: exec\nENOENT /tmp/app.js",
      },
    ]);
    const rows = vault.getMessagesByRefs(inserted.refs, THREAD_A);
    const pairs = vault.findToolPairs(rows, THREAD_A);
    assert.equal(pairs.get(inserted.refs[0]).ref, inserted.refs[1]);
    assert.equal(pairs.get(inserted.refs[1]).ref, inserted.refs[0]);
    assert.equal(vault.findToolPairs(rows, THREAD_B).size, 0);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test("checkpoints are searchable and queue requests are deduplicated", () => {
  const dir = tempDir();
  try {
    const vault = makeVault(dir);
    vault.upsertThread({ threadId: THREAD_A });
    const checkpoint = vault.createCheckpoint({
      threadId: THREAD_A,
      trigger: "manual",
      reason: "before large refactor",
      manifest: "exact path /home/user/app/server.mjs and error ENOENT",
      summary: "summary text",
      messageCount: 3,
    });
    assert.match(checkpoint.ref, /^ckpt_\d{6}$/);
    assert.equal(vault.getCheckpointByRef(checkpoint.ref).ref, checkpoint.ref);
    assert.equal(vault.searchCheckpoints("server.mjs", { threadId: THREAD_A }).length, 1);
    assert.equal(vault.searchCheckpoints("server.mjs", { threadId: THREAD_B }).length, 0);

    const first = vault.queueCompact({ threadId: THREAD_A, checkpointRef: checkpoint.ref });
    const second = vault.queueCompact({ threadId: THREAD_A, checkpointRef: checkpoint.ref });
    assert.equal(first.id, second.id);
    assert.equal(vault.pendingQueue(THREAD_A).status, "pending");
    const claimed = vault.claimQueue(first.id);
    assert.equal(claimed.status, "running");
    assert.equal(claimed.attempts, 1);
    vault.finishQueue(first.id, "started");
    assert.equal(vault.pendingQueue(THREAD_A), null);
    vault.close();
  } finally {
    cleanup(dir);
  }
});

test(":memory: vaults still support the complete schema", () => {
  const dir = tempDir();
  try {
    const vault = new Vault({ dataDir: dir, dbPath: ":memory:" });
    vault.upsertThread({ threadId: THREAD_A });
    vault.insertMessage({
      threadId: THREAD_A,
      sourceKey: "one",
      role: "user",
      kind: "message",
      content: "memory only",
    });
    assert.equal(vault.messageCount(THREAD_A), 1);
    vault.close();
  } finally {
    cleanup(dir);
  }
});
