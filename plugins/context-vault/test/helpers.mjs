import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Vault } from "../server/db.mjs";

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(TEST_DIR, "..");
export const SERVER_DIR = path.join(PLUGIN_ROOT, "server");
export const FIXTURE_DIR = path.join(TEST_DIR, "fixtures");

export const THREAD_A = "11111111-1111-4111-8111-111111111111";
export const THREAD_B = "22222222-2222-4222-8222-222222222222";

export function tempDir(prefix = "context-vault-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanup(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

export function jsonl(records) {
  return `${records
    .map((record) => (typeof record === "string" ? record : JSON.stringify(record)))
    .join("\n")}\n`;
}

export function writeTranscript(dir, threadId, records, name = `rollout-${threadId}.jsonl`) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, jsonl(records));
  return file;
}

export function appendTranscript(file, records) {
  fs.appendFileSync(file, jsonl(records));
}

export function sessionMeta(threadId, extra = {}) {
  return {
    timestamp: "2026-01-01T00:00:00.000Z",
    ordinal: 1,
    type: "session_meta",
    payload: {
      session_id: threadId,
      id: threadId,
      cwd: "/workspace/example",
      model: "test-model",
      model_provider: "test-provider",
      cli_version: "0.174.0",
      ...extra,
    },
  };
}

export function responseMessage(id, role, text, extra = {}) {
  return {
    timestamp: "2026-01-01T00:00:01.000Z",
    ordinal: 2,
    type: "response_item",
    payload: {
      type: "message",
      id,
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
      ...extra,
    },
  };
}

export function responseToolCall(id, name, args, extra = {}) {
  return {
    timestamp: "2026-01-01T00:00:02.000Z",
    ordinal: 3,
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      id,
      call_id: id,
      name,
      input: args,
      ...extra,
    },
  };
}

export function responseToolOutput(id, callId, output, extra = {}) {
  return {
    timestamp: "2026-01-01T00:00:03.000Z",
    ordinal: 4,
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      id,
      call_id: callId,
      output,
      ...extra,
    },
  };
}

export function responseReasoning(id, text) {
  return {
    timestamp: "2026-01-01T00:00:04.000Z",
    ordinal: 5,
    type: "response_item",
    payload: {
      type: "reasoning",
      id,
      summary: [{ type: "summary_text", text }],
    },
  };
}

export function tokenCount(inputTokens, totalTokens, contextWindow = 100000) {
  return {
    timestamp: "2026-01-01T00:00:05.000Z",
    ordinal: 6,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: inputTokens },
        total_token_usage: { total_tokens: totalTokens },
        model_context_window: contextWindow,
      },
    },
  };
}

export function compactionSummary(message, ordinal = 7) {
  return {
    timestamp: "2026-01-01T00:00:06.000Z",
    ordinal,
    type: "compacted",
    payload: { message },
  };
}

export function contextCompactionEvent(id, ordinal = 8) {
  return {
    timestamp: "2026-01-01T00:00:07.000Z",
    ordinal,
    type: "event_msg",
    payload: {
      type: "item_completed",
      item: { type: "ContextCompaction", id },
    },
  };
}

export function baseRecords(threadId = THREAD_A) {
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

export function makeVault(dataDir) {
  return new Vault({ dataDir });
}

export function seedMessages(vault, threadId, messages) {
  vault.upsertThread({ threadId });
  return vault.insertMessages(
    messages.map((message, index) => ({
      threadId,
      sourceKey: message.sourceKey || `test:${threadId}:${index}`,
      role: message.role || "user",
      kind: message.kind || "message",
      timestamp: message.timestamp || `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      content: message.content,
      itemId: message.itemId || null,
    })),
  );
}

export function runNode(script, args = [], options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  for (const [key, value] of Object.entries(env)) {
    if (value == null) delete env[key];
  }
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd || TEST_DIR,
    input: options.input,
    encoding: "utf8",
    env,
    timeout: options.timeout || 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

export function runHook(event, input, options = {}) {
  const result = runNode(path.join(SERVER_DIR, "hook.mjs"), [event], {
    input: `${JSON.stringify({ hook_event_name: event, ...input })}\n`,
    env: {
      CODEX_HOME: options.codexHome,
      CONTEXT_VAULT_DATA: options.dataDir,
      ...(options.env || {}),
    },
  });
  if (result.status !== 0) {
    throw new Error(`hook failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const line = result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new Error("hook produced no JSON output");
  return JSON.parse(line);
}

export function mcpSession(messages, options = {}) {
  const lines = messages.map((message) => JSON.stringify(message)).join("\n");
  const result = runNode(path.join(SERVER_DIR, "index.mjs"), [], {
    input: `${lines}\n`,
    env: {
      CODEX_HOME: options.codexHome,
      CONTEXT_VAULT_DATA: options.dataDir,
      ...(options.env || {}),
    },
  });
  if (result.status !== 0) {
    throw new Error(`mcp failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => JSON.parse(value));
}

export function findByRef(messages, ref) {
  return messages.find((message) => message.ref === ref);
}

export async function startFakeServer(dir, env = {}) {
  const socketPath = path.join(dir, `fake-app-server-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`);
  const child = spawn(
    process.execPath,
    [path.join(FIXTURE_DIR, "fake-app-server.mjs"), "--socket", socketPath],
    {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    await waitFor(() => fs.existsSync(socketPath), 5000);
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`fake app-server did not start: ${stderr || error.message}`);
  }
  let stopped = false;
  return {
    socketPath,
    child,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (!child.killed) child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export function waitFor(predicate, timeoutMs = 5000, intervalMs = 25) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (predicate()) return resolve(true);
      } catch (error) {
        return reject(error);
      }
      if (Date.now() - started > timeoutMs) return reject(new Error("waitFor timed out"));
      setTimeout(check, intervalMs);
    };
    check();
  });
}
