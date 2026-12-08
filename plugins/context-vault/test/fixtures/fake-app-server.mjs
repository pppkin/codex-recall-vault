#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";

import { FrameDecoder, encodeFrame, websocketAccept } from "../../server/ws.mjs";

function appendLog(value) {
  const file = process.env.FAKE_CODEX_LOG;
  if (!file) return;
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`);
}

function compactCounter() {
  const file = process.env.FAKE_CODEX_COUNTER;
  if (!file) return 1;
  let count = 0;
  try {
    count = Number.parseInt(fs.readFileSync(file, "utf8"), 10) || 0;
  } catch {
    count = 0;
  }
  count += 1;
  fs.writeFileSync(file, String(count));
  return count;
}

const mode = process.env.FAKE_CODEX_MODE || "success";
const requireResume = process.env.FAKE_CODEX_REQUIRE_RESUME === "1";
const socketArgIndex = process.argv.indexOf("--socket");
const socketPath = socketArgIndex >= 0 ? process.argv[socketArgIndex + 1] : null;
if (!socketPath) {
  process.stderr.write("fake-app-server: --socket PATH is required\n");
  process.exit(1);
}
try {
  fs.unlinkSync(socketPath);
} catch {
  // Ignore.
}

function send(socket, value) {
  socket.write(encodeFrame(JSON.stringify(value), { mask: false }));
}

const server = net.createServer((socket) => {
  let handshake = Buffer.alloc(0);
  let upgraded = false;
  let resumed = false;
  const decoder = new FrameDecoder();

  socket.on("data", (chunk) => {
    if (!upgraded) {
      handshake = Buffer.concat([handshake, chunk]);
      const marker = handshake.indexOf("\r\n\r\n");
      if (marker < 0) return;
      const head = handshake.subarray(0, marker).toString("latin1");
      const rest = handshake.subarray(marker + 4);
      const keyLine = head
        .split("\r\n")
        .find((line) => line.toLowerCase().startsWith("sec-websocket-key:"));
      const key = keyLine ? keyLine.slice(keyLine.indexOf(":") + 1).trim() : "";
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "connection: Upgrade",
          "upgrade: websocket",
          `sec-websocket-accept: ${websocketAccept(key)}`,
          "",
          "",
        ].join("\r\n"),
      );
      upgraded = true;
      if (rest.length) handle(rest);
      return;
    }
    handle(chunk);
  });

  function handle(chunk) {
    for (const frame of decoder.push(chunk)) {
      if (frame.opcode === 0x8) {
        socket.end();
        return;
      }
      if (frame.opcode !== 0x1) continue;
      let message;
      try {
        message = JSON.parse(frame.data.toString("utf8"));
      } catch {
        continue;
      }
      appendLog(message);
      if (message.method === "initialize") {
        if (mode === "timeout") continue;
        send(socket, {
          id: message.id,
          result: {
            userAgent: "fake-app-server/0.0.1",
            codexHome: process.env.CODEX_HOME || null,
            platformFamily: "unix",
            platformOs: "linux",
          },
        });
        continue;
      }
      if (message.method === "initialized") continue;
      if (message.method === "thread/resume") {
        resumed = true;
        send(socket, {
          id: message.id,
          result: {
            thread: { id: message.params?.threadId, status: { type: "idle" } },
            model: "fake-model",
          },
        });
        continue;
      }
      if (message.method === "thread/compact/start") {
        if (mode === "timeout") continue;
        if (requireResume && !resumed) {
          send(socket, {
            id: message.id,
            error: {
              code: -32600,
              message: `thread not found: ${message.params?.threadId || "unknown"}`,
            },
          });
          continue;
        }
        if (mode === "error") {
          send(socket, {
            id: message.id,
            error: { code: -32000, message: process.env.FAKE_CODEX_ERROR || "fatal failure" },
          });
          continue;
        }
        const count = compactCounter();
        if (mode === "busy-once" && count === 1) {
          send(socket, { id: message.id, error: { code: -32000, message: "turn in progress" } });
          continue;
        }
        send(socket, {
          id: message.id,
          result: { threadId: message.params?.threadId, started: true },
        });
        continue;
      }
      if (message.id != null) {
        send(socket, {
          id: message.id,
          error: { code: -32601, message: `unexpected method ${message.method}` },
        });
      }
    }
  }
});

server.listen(socketPath, () => {
  process.stdout.write("READY\n");
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    try {
      server.close();
    } catch {
      // Ignore.
    }
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // Ignore.
    }
    process.exit(0);
  });
}
