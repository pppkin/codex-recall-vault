import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

import { codexHome } from "./paths.mjs";

export const MARKETPLACE = "codex-context-vault";
export const PLUGIN_NAME = "context-vault";
export const MCP_NAME = "context_vault";
export const PLUGIN_SELECTOR = `${PLUGIN_NAME}@${MARKETPLACE}`;

const IGNORED_NAMES = new Set([".DS_Store", ".git", "node_modules"]);

export function runCodex(args, options = {}) {
  const result = spawnSync("codex", args, {
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    env: { ...process.env, ...(options.env || {}) },
  });
  if (result.error) {
    throw new Error(`failed to run codex: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `codex ${args.join(" ")} failed (${result.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  return result;
}

export function parseJsonOutput(result, label) {
  const text = String(result.stdout || "").trim();
  if (!text) throw new Error(`${label}: codex returned no JSON`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: invalid JSON from codex (${error.message})`);
  }
}

export function readMarketplaces() {
  const result = runCodex(["plugin", "marketplace", "list", "--json"]);
  return parseJsonOutput(result, "codex plugin marketplace list");
}

export function readPlugins(marketplace = MARKETPLACE) {
  const result = runCodex([
    "plugin",
    "list",
    "--json",
    "--available",
    "--marketplace",
    marketplace,
  ]);
  return parseJsonOutput(result, "codex plugin list");
}

export function readMcpServer(name = MCP_NAME) {
  const result = runCodex(["mcp", "get", name, "--json"], { allowFailure: true });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(String(result.stdout || "").trim());
  } catch {
    return null;
  }
}

export function samePath(left, right) {
  if (!left || !right) return false;
  const normalize = (value) => {
    const resolved = path.resolve(String(value));
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  };
  return normalize(left) === normalize(right);
}

function cacheCandidate(marketplace, pluginName, version) {
  const root = path.join(codexHome(), "plugins", "cache", marketplace, pluginName);
  if (version) {
    const exact = path.join(root, String(version));
    if (fs.existsSync(exact)) return exact;
  }
  try {
    const versions = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const full = path.join(root, entry.name);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return versions[0]?.full || null;
  } catch {
    return null;
  }
}

export function discoverInstalledPlugin(options = {}) {
  const marketplace = options.marketplace || MARKETPLACE;
  const pluginName = options.pluginName || PLUGIN_NAME;
  const list = readPlugins(marketplace);
  const entry = (list.installed || []).find(
    (plugin) => plugin.name === pluginName && plugin.marketplaceName === marketplace,
  );
  if (!entry) {
    return { found: false, marketplace, pluginName, list };
  }

  const mcp = options.mcp === undefined ? readMcpServer(options.mcpName || MCP_NAME) : options.mcp;
  let installedPath = null;
  if (mcp?.transport?.cwd) {
    installedPath = path.resolve(String(mcp.transport.cwd));
  }
  if (!installedPath || !fs.existsSync(installedPath)) {
    installedPath = cacheCandidate(marketplace, pluginName, entry.version);
  }

  return {
    found: true,
    marketplace,
    pluginName,
    entry,
    pluginId: entry.pluginId,
    version: entry.version,
    enabled: Boolean(entry.enabled),
    installedPath,
    mcp,
    list,
  };
}

function walkFiles(root, relative = "", out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const rel = relative ? path.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      walkFiles(root, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function fileDigest(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function comparePluginTrees(sourceRoot, installedRoot) {
  if (!installedRoot || !fs.existsSync(installedRoot)) {
    return {
      same: false,
      sourceFiles: walkFiles(sourceRoot).length,
      installedFiles: 0,
      missing: ["<installed artifact is missing>"],
      extra: [],
      changed: [],
    };
  }
  const sourceFiles = walkFiles(sourceRoot);
  const installedFiles = walkFiles(installedRoot);
  const sourceSet = new Set(sourceFiles);
  const installedSet = new Set(installedFiles);
  const missing = sourceFiles.filter((file) => !installedSet.has(file));
  const extra = installedFiles.filter((file) => !sourceSet.has(file));
  const changed = [];
  for (const file of sourceFiles) {
    if (!installedSet.has(file)) continue;
    const left = path.join(sourceRoot, file);
    const right = path.join(installedRoot, file);
    let leftStat;
    let rightStat;
    try {
      leftStat = fs.statSync(left);
      rightStat = fs.statSync(right);
    } catch {
      changed.push(file);
      continue;
    }
    if (leftStat.size !== rightStat.size || fileDigest(left) !== fileDigest(right)) {
      changed.push(file);
    }
  }
  return {
    same: missing.length === 0 && extra.length === 0 && changed.length === 0,
    sourceFiles: sourceFiles.length,
    installedFiles: installedFiles.length,
    missing,
    extra,
    changed,
  };
}

export function profileInfo(file) {
  const info = {
    path: file,
    exists: false,
    threshold: null,
    promptFile: null,
    hasMarker: false,
  };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return info;
  }
  info.exists = true;
  info.hasMarker = text.includes("codex-context-vault profile");
  const threshold = text.match(/^\s*model_auto_compact_token_limit\s*=\s*(\d+)\s*$/m);
  if (threshold) info.threshold = Number(threshold[1]);
  const prompt = text.match(
    /^\s*experimental_compact_prompt_file\s*=\s*("(?:[^"\\]|\\.)*")\s*$/m,
  );
  if (prompt) {
    try {
      info.promptFile = JSON.parse(prompt[1]);
    } catch {
      info.promptFile = null;
    }
  }
  return info;
}

export function mainConfigInfo(file) {
  const info = {
    path: file,
    exists: false,
    containsPluginRegistration: false,
    containsContextVaultSettings: false,
  };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return info;
  }
  info.exists = true;
  info.containsPluginRegistration =
    text.includes('[plugins."context-vault@codex-context-vault"]') ||
    text.includes("[marketplaces.codex-context-vault]");
  info.containsContextVaultSettings =
    /experimental_compact_prompt_file\s*=.*context-vault/.test(text) ||
    /mcp_servers\.context_vault\.tools/.test(text);
  return info;
}

export function approvalConfig(selector = PLUGIN_SELECTOR) {
  return [
    `[plugins.${JSON.stringify(selector)}.mcp_servers.${MCP_NAME}.tools.vault_search]`,
    'approval_mode = "approve"',
    "",
    `[plugins.${JSON.stringify(selector)}.mcp_servers.${MCP_NAME}.tools.vault_recall]`,
    'approval_mode = "approve"',
  ].join("\n");
}

