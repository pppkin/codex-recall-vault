import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function nowIso() {
  return new Date().toISOString();
}

export function sha256(value) {
  return crypto.createHash("sha256").update(String(value ?? "")).digest("hex");
}

export function safeJson(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function asText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => asText(item))
      .filter((item) => item !== "")
      .join("\n");
  }
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.output === "string") return value.output;
    if (typeof value.content === "string") return value.content;
    if (value.type === "image" || value.type === "image_url") return "[image]";
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function isCjk(cp) {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

/**
 * Deliberately conservative token estimate. ASCII code is roughly 3.5-4
 * characters per token; CJK is frequently close to one token per character.
 */
export function estimateTokens(value) {
  const text = String(value ?? "");
  if (text === "") return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 128) ascii += 1;
    else if (isCjk(cp)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(ascii / 3.6 + cjk * 1.05 + other / 2.5) + 2);
}

export function truncateToTokens(value, maxTokens, suffix = "\n…[truncated]") {
  const text = String(value ?? "");
  const limit = Math.max(1, Number(maxTokens) || 1);
  if (estimateTokens(text) <= limit) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= Math.max(1, limit - estimateTokens(suffix))) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, Math.max(0, lo)).trimEnd() + suffix;
}

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function parseBool(value, fallback = false) {
  if (value == null) return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

export function validateThreadId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) return null;
  return id;
}

export function validateRef(value) {
  if (typeof value !== "string") return null;
  const ref = value.trim();
  if (!/^(?:m\d{6,}|ckpt_\d{6,})$/.test(ref)) return null;
  return ref;
}

export function validateQuery(value, maxLength = 500) {
  if (typeof value !== "string") return null;
  const query = value.trim();
  if (query === "" || query.length > maxLength) return null;
  return query;
}

export const ROLE_VALUES = new Set(["user", "assistant", "tool", "system", "developer"]);
export const KIND_VALUES = new Set([
  "message",
  "reasoning",
  "tool_call",
  "tool_output",
  "compaction",
  "file_change",
  "checkpoint",
  "unknown",
]);

export function normalizeEnumArray(value, allowed, maxItems = 12) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== "string") continue;
    const v = item.trim();
    if (allowed.has(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function likePattern(value) {
  return `%${escapeLike(value)}%`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function writeFileAtomic(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Best effort.
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, mode);
  } catch {
    // Best effort.
  }
}

export function randomSuffix() {
  return crypto.randomBytes(4).toString("hex");
}

export function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function stripAnsi(value) {
  return String(value ?? "").replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

export function firstLines(value, count = 20) {
  return String(value ?? "")
    .split(/\r?\n/)
    .slice(0, count)
    .join("\n");
}

export function jsonString(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
