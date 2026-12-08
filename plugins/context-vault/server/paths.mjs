import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ROOT = path.resolve(HERE, "..");
export const SERVER_DIR = HERE;

export const HOOK_PATH = path.join(HERE, "hook.mjs");
export const WORKER_PATH = path.join(HERE, "worker.mjs");
export const MCP_PATH = path.join(HERE, "index.mjs");
export const CLI_PATH = path.join(HERE, "cli.mjs");

export function codexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

export function resolveDataDir(override) {
  const raw = override || process.env.CONTEXT_VAULT_DATA || path.join(codexHome(), "context-vault");
  return path.resolve(raw);
}

export function ensureDataDir(override) {
  const dir = resolveDataDir(override);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return dir;
}

export function defaultDbPath(dataDir) {
  return path.join(ensureDataDir(dataDir), "vault.sqlite");
}

export function recallDir(dataDir) {
  const dir = path.join(ensureDataDir(dataDir), "recall");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort.
  }
  return dir;
}

export function logDir(dataDir) {
  const dir = path.join(ensureDataDir(dataDir), "logs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort.
  }
  return dir;
}

export function profilePath(name = "context-vault") {
  return path.join(codexHome(), `${name}.config.toml`);
}

export function compactPromptPath(dataDir) {
  return path.join(ensureDataDir(dataDir), "compact-prompt.md");
}

export function appServerSocket() {
  return (
    process.env.CONTEXT_VAULT_APP_SERVER_SOCKET ||
    path.join(codexHome(), "app-server-control", "app-server-control.sock")
  );
}

export function sessionsDir() {
  return path.join(codexHome(), "sessions");
}

export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
