import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";

import { appServerSocket } from "./paths.mjs";
import { FrameDecoder, encodeFrame, websocketAccept } from "./ws.mjs";

const VERSION = "0.2.0";

export class BridgeError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "BridgeError";
    this.code = options.code ?? null;
    this.retryable = Boolean(options.retryable);
  }
}

function classifyError(message) {
  const text = String(message || "");
  return /turn.*(?:in progress|active|running)|active turn|cannot compact|busy|try again|another turn/i.test(
    text,
  );
}

function socketExists(socketPath) {
  try {
    return fs.existsSync(socketPath);
  } catch {
    return false;
  }
}

function closePayload() {
  const code = Buffer.alloc(2);
  code.writeUInt16BE(1000, 0);
  return code;
}

export async function compactThread(options = {}) {
  if (process.env.CONTEXT_VAULT_DISABLE_NATIVE_COMPACT === "1" || options.disabled) {
    return { ok: false, disabled: true, reason: "native compaction disabled by environment" };
  }
  const socketPath = options.socketPath || appServerSocket();
  const timeoutMs = Number(options.timeoutMs || 30_000);
  const initializeTimeoutMs = Number(options.initializeTimeoutMs || 15_000);
  if (!socketPath) {
    throw new BridgeError("no app-server socket path configured", { retryable: false });
  }
  if (!socketExists(socketPath)) {
    throw new BridgeError(`app-server socket not found: ${socketPath}`, {
      code: "ENOENT",
      retryable: true,
    });
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    socket.setNoDelay(true);
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = websocketAccept(key);
    const decoder = new FrameDecoder();
    const pending = new Map();
    let settled = false;
    let upgraded = false;
    let nextId = 1;
    let handshake = Buffer.alloc(0);
    let handshakeTimer = null;
    let connectTimer = null;

    const clearTimers = () => {
      if (handshakeTimer) clearTimeout(handshakeTimer);
      if (connectTimer) clearTimeout(connectTimer);
      handshakeTimer = null;
      connectTimer = null;
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(value instanceof Error ? value : new BridgeError("bridge closed"));
      }
      pending.clear();
      try {
        socket.write(encodeFrame(closePayload(), { opcode: 0x8 }));
      } catch {
        // Best effort.
      }
      try {
        socket.end();
      } catch {
        // Ignore.
      }
      setTimeout(() => {
        try {
          socket.destroy();
        } catch {
          // Ignore.
        }
      }, 250).unref();
      fn(value);
    };

    const fail = (error) => {
      const bridgeError =
        error instanceof BridgeError
          ? error
          : new BridgeError(error?.message || String(error), {
              code: error?.code,
              retryable: classifyError(error?.message || String(error)),
            });
      finish(reject, bridgeError);
    };

    const send = (message) => {
      if (settled || !socket.writable) return;
      socket.write(encodeFrame(JSON.stringify(message)));
    };

    const request = (method, params, requestTimeoutMs = timeoutMs) =>
      new Promise((resolveRequest, rejectRequest) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(
            new BridgeError(`app-server request timed out: ${method}`, {
              retryable: true,
            }),
          );
        }, requestTimeoutMs);
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer, method });
        send({ id, method, params });
      });

    const handleMessage = (message) => {
      if (!message || typeof message !== "object") return;
      if (message.id != null && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) {
          const text =
            message.error.message ||
            message.error.data ||
            `app-server error ${message.error.code ?? ""}`;
          entry.reject(
            new BridgeError(String(text), {
              code: message.error.code,
              retryable: classifyError(text),
            }),
          );
        } else {
          entry.resolve(message.result ?? {});
        }
        return;
      }
      if (message.id != null && message.method) {
        send({
          id: message.id,
          error: {
            code: -32601,
            message: `unsupported request from app-server: ${message.method}`,
          },
        });
      }
    };

    const processFrames = (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        fail(error);
        return;
      }
      for (const frame of frames) {
        if (frame.opcode === 0x9) {
          try {
            socket.write(encodeFrame(frame.data, { opcode: 0xa }));
          } catch {
            // Ignore.
          }
          continue;
        }
        if (frame.opcode === 0x8) {
          fail(new BridgeError("app-server closed the websocket", { retryable: true }));
          return;
        }
        if (frame.opcode !== 0x1) continue;
        let message;
        try {
          message = JSON.parse(frame.data.toString("utf8"));
        } catch {
          continue;
        }
        handleMessage(message);
      }
    };

    let start;

    const upgrade = () => {
      const marker = handshake.indexOf("\r\n\r\n");
      if (marker < 0) return;
      const head = handshake.subarray(0, marker).toString("latin1");
      handshake = handshake.subarray(marker + 4);
      const [statusLine, ...headerLines] = head.split("\r\n");
      if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
        fail(
          new BridgeError(`app-server websocket handshake failed: ${statusLine}`, {
            retryable: false,
          }),
        );
        return;
      }
      const headers = new Map();
      for (const line of headerLines) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      if (headers.get("sec-websocket-accept") !== expectedAccept) {
        fail(
          new BridgeError("app-server websocket handshake returned a bad accept key", {
            retryable: false,
          }),
        );
        return;
      }
      upgraded = true;
      if (handshakeTimer) clearTimeout(handshakeTimer);
      handshakeTimer = null;
      if (handshake.length) processFrames(handshake);
      if (settled) return;
      void start();
    };

    start = async () => {
      try {
        await request(
          "initialize",
          {
            clientInfo: {
              name: "context-vault",
              title: "Codex Context Vault",
              version: VERSION,
            },
            capabilities: { experimentalApi: true },
          },
          initializeTimeoutMs,
        );
        send({ method: "initialized", params: {} });
        const compactParams = { threadId: options.threadId };
        let resumed = false;
        let result;
        try {
          result = await request("thread/compact/start", compactParams, timeoutMs);
        } catch (error) {
          // The app-server only keeps recently active threads loaded. An
          // inactive thread is readable on disk but compact/start still says
          // "thread not found". Resume it once, then retry the same request.
          if (!/thread not found/i.test(error?.message || "")) throw error;
          await request("thread/resume", compactParams, initializeTimeoutMs);
          resumed = true;
          result = await request("thread/compact/start", compactParams, timeoutMs);
        }
        finish(resolve, { ok: true, result, resumed });
      } catch (error) {
        fail(error);
      }
    };

    socket.on("connect", () => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = null;
      socket.write(
        [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      );
      handshakeTimer = setTimeout(() => {
        fail(
          new BridgeError("app-server websocket handshake timed out", {
            retryable: true,
          }),
        );
      }, initializeTimeoutMs);
    });

    socket.on("data", (chunk) => {
      if (settled) return;
      if (!upgraded) {
        handshake = Buffer.concat([handshake, chunk]);
        upgrade();
        return;
      }
      processFrames(chunk);
    });

    socket.on("error", (error) => {
      fail(
        new BridgeError(`app-server socket error: ${error.message}`, {
          code: error.code,
          retryable: true,
        }),
      );
    });

    socket.on("close", () => {
      if (!settled) {
        fail(
          new BridgeError("app-server socket closed before compaction was requested", {
            retryable: true,
          }),
        );
      }
    });

    connectTimer = setTimeout(() => {
      fail(
        new BridgeError(`app-server socket connect timed out: ${socketPath}`, {
          retryable: true,
        }),
      );
    }, Math.max(1000, initializeTimeoutMs));
  });
}
