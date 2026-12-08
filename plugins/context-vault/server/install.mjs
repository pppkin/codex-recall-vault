#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { CLI_PATH, PLUGIN_ROOT, codexHome } from "./paths.mjs";
import {
  MARKETPLACE,
  PLUGIN_NAME,
  PLUGIN_SELECTOR,
  approvalConfig,
  parseJsonOutput,
  readMarketplaces,
  readPlugins,
  runCodex,
  samePath,
} from "./plugin-state.mjs";

const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");

function print(value = "") {
  process.stdout.write(`${value}\n`);
}

function die(message) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

function warn(message) {
  process.stderr.write(`warning: ${message}\n`);
}

function codexJson(args, label) {
  const result = runCodex([...args, "--json"]);
  return parseJsonOutput(result, label);
}

function findMarketplace(list, name = MARKETPLACE) {
  return (list.marketplaces || []).find((entry) => entry.name === name) || null;
}

export function decideMarketplaceAction({ existing, root, local, update }) {
  if (!existing) return { action: "add-local" };
  const sourceType = existing.marketplaceSource?.sourceType || "unknown";
  const source = existing.marketplaceSource?.source || existing.root || null;
  if (local) {
    if (sourceType === "local" && samePath(source || existing.root, root)) {
      return { action: "keep-local" };
    }
    return { action: "replace-local", previous: { sourceType, source } };
  }
  if (sourceType === "local") {
    if (samePath(source || existing.root, root)) return { action: "keep-local" };
    if (update) return { action: "keep-existing-local", source };
    return {
      action: "error",
      reason: `marketplace '${MARKETPLACE}' points to ${source || existing.root}, not this checkout (${root}). Re-run with --local to switch to this checkout, or --update to refresh the configured local source.`,
    };
  }
  if (sourceType === "git") return { action: "upgrade-git", source };
  return { action: "error", reason: `unsupported marketplace source type: ${sourceType}` };
}

function removeMarketplace() {
  const result = runCodex(["plugin", "marketplace", "remove", MARKETPLACE, "--json"], {
    allowFailure: true,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    warn(`could not remove marketplace '${MARKETPLACE}'${detail ? `: ${detail}` : ""}`);
    return false;
  }
  return true;
}

function addLocalMarketplace() {
  return codexJson(
    ["plugin", "marketplace", "add", REPO_ROOT],
    "codex plugin marketplace add",
  );
}

function upgradeGitMarketplace() {
  return codexJson(
    ["plugin", "marketplace", "upgrade", MARKETPLACE],
    "codex plugin marketplace upgrade",
  );
}

function pluginEntry(list) {
  return [...(list.installed || []), ...(list.available || [])].find(
    (entry) => entry.name === PLUGIN_NAME && entry.marketplaceName === MARKETPLACE,
  );
}

function removePluginIfInstalled() {
  const list = readPlugins();
  const installed = pluginEntry(list);
  if (!installed || !installed.installed) return false;
  const result = runCodex(["plugin", "remove", PLUGIN_SELECTOR, "--json"], {
    allowFailure: true,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    warn(`could not remove plugin '${PLUGIN_SELECTOR}' before refresh${detail ? `: ${detail}` : ""}`);
    return false;
  }
  return true;
}

function addPlugin() {
  return codexJson(["plugin", "add", PLUGIN_SELECTOR], "codex plugin add");
}

function runSetup(options) {
  const args = [CLI_PATH, "setup"];
  if (options.limit != null) args.push("--limit", String(options.limit));
  if (options.profile) args.push("--profile", String(options.profile));
  if (options.allowReadTools) args.push("--allow-read-tools");
  if (options.json) args.push("--json");
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (result.error) die(`failed to run setup: ${result.error.message}`);
  if (result.status !== 0) {
    die((result.stderr || result.stdout || "setup failed").trim());
  }
  if (options.json) {
    try {
      return JSON.parse(String(result.stdout || "").trim());
    } catch (error) {
      die(`setup returned invalid JSON: ${error.message}`);
    }
  }
  process.stdout.write(result.stdout || "");
  return null;
}

function runDoctor(options) {
  const args = [CLI_PATH, "doctor", "--installed"];
  if (options.json) args.push("--json");
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (result.error) {
    warn(`could not run doctor: ${result.error.message}`);
    return { ok: false, error: result.error.message };
  }
  if (options.json) {
    try {
      return JSON.parse(String(result.stdout || "").trim());
    } catch (error) {
      warn(`doctor returned invalid JSON: ${error.message}`);
      return { ok: false, error: error.message };
    }
  }
  process.stdout.write(result.stdout || "");
  if (result.status !== 0) {
    process.stderr.write(result.stderr || "");
    warn("doctor reported issues; archive/recall may still work.");
  }
  return { ok: result.status === 0 };
}

function usage() {
  return [
    "Context Vault installer",
    "",
    `Usage: ./install.sh [options]`,
    "",
    "Options:",
    "  --local              Make this checkout the marketplace source (replaces an existing Git/local source)",
    "  --update             Refresh the configured source and reinstall the plugin cache",
    "  --allow-read-tools   Write per-tool approval for vault_search/vault_recall into the dedicated profile",
    "  --limit N            Compaction threshold for the dedicated profile (default: 150000)",
    "  --profile NAME       Dedicated profile name (default: context-vault)",
    "  --json               Print machine-readable install/doctor output",
    "  -h, --help           Show this help",
    "",
    "vault_compact always keeps the normal approval prompt.",
  ].join("\n");
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      strict: true,
      options: {
        local: { type: "boolean", default: false },
        update: { type: "boolean", default: false },
        "allow-read-tools": { type: "boolean", default: false },
        limit: { type: "string" },
        profile: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    die(error.message);
  }
  const options = {
    local: parsed.values.local,
    update: parsed.values.update,
    allowReadTools: parsed.values["allow-read-tools"],
    limit: parsed.values.limit,
    profile: parsed.values.profile,
    json: parsed.values.json,
  };
  if (parsed.values.help) {
    print(usage());
    return 0;
  }

  if (!fs.existsSync(path.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"))) {
    die(`plugin directory is missing: ${PLUGIN_ROOT}`);
  }

  const codexVersion = spawnSync("codex", ["--version"], { encoding: "utf8" });
  if (codexVersion.error || codexVersion.status !== 0) {
    die("Codex CLI is required (0.174 or newer).");
  }
  if (!options.json) {
    print(`==> Codex ${(codexVersion.stdout || "").trim()}`);
    print(`==> Node ${process.version}`);
    print(`==> Checkout ${REPO_ROOT}`);
    print(`==> CODEX_HOME ${codexHome()}`);
  }

  const beforeMarketplaces = readMarketplaces();
  const existing = findMarketplace(beforeMarketplaces);
  const decision = decideMarketplaceAction({
    existing,
    root: REPO_ROOT,
    local: options.local,
    update: options.update,
  });
  if (decision.action === "error") die(decision.reason);

  if (decision.action === "add-local") {
    if (!options.json) print(`==> Adding local marketplace from ${REPO_ROOT}`);
    addLocalMarketplace();
  } else if (decision.action === "replace-local") {
    if (!options.json) {
      print(
        `==> Replacing marketplace source (${decision.previous?.sourceType || "unknown"}) with ${REPO_ROOT}`,
      );
    }
    removeMarketplace();
    addLocalMarketplace();
  } else if (decision.action === "keep-local") {
    if (!options.json) print(`==> Using local marketplace at ${REPO_ROOT}`);
  } else if (decision.action === "keep-existing-local") {
    if (!options.json) {
      print(`==> Refreshing configured local marketplace at ${decision.source}`);
    }
  } else if (decision.action === "upgrade-git") {
    if (!options.json) {
      print(`==> Upgrading Git marketplace ${MARKETPLACE} (${decision.source || "configured source"})`);
      print("    Pass --local if you want to install this checkout instead.");
    }
    upgradeGitMarketplace();
  }

  const afterMarketplaces = readMarketplaces();
  const marketplace = findMarketplace(afterMarketplaces);
  if (!marketplace) die(`marketplace '${MARKETPLACE}' is not configured after install.`);

  const plugins = readPlugins();
  if (!pluginEntry(plugins)) {
    die(`plugin '${PLUGIN_SELECTOR}' was not found in marketplace '${MARKETPLACE}'.`);
  }

  if (!options.json) print(`==> Refreshing plugin cache for ${PLUGIN_SELECTOR}`);
  removePluginIfInstalled();
  const added = addPlugin();

  const installed = readPlugins();
  const installedEntry = (installed.installed || []).find(
    (entry) => entry.pluginId === PLUGIN_SELECTOR,
  );
  if (!installedEntry || !installedEntry.installed) {
    die(`plugin '${PLUGIN_SELECTOR}' did not appear as installed after codex plugin add.`);
  }

  if (!options.json) {
    print(
      `==> Installed ${installedEntry.pluginId} ${installedEntry.version}${installedEntry.enabled ? " (enabled)" : " (disabled)"}`,
    );
    if (added.installedPath) print(`    cache: ${added.installedPath}`);
  }

  const setupResult = runSetup(options);
  const doctor = runDoctor(options);

  const result = {
    ok: true,
    marketplace: {
      name: marketplace.name,
      root: marketplace.root,
      sourceType: marketplace.marketplaceSource?.sourceType || null,
      source: marketplace.marketplaceSource?.source || null,
    },
    plugin: {
      selector: installedEntry.pluginId,
      version: installedEntry.version,
      installedPath: added.installedPath || null,
      enabled: Boolean(installedEntry.enabled),
    },
    profile: setupResult
      ? {
          path: setupResult.profile,
          threshold: setupResult.threshold,
          promptFile: setupResult.promptFile,
          allowReadTools: Boolean(options.allowReadTools),
          sessionCommand: `codex -p ${path.basename(setupResult.profile, ".config.toml")}`,
        }
      : null,
    doctor,
    doctorOk: doctor?.ok ?? null,
    allowReadTools: Boolean(options.allowReadTools),
    approvalConfig: approvalConfig(),
  };

  if (options.json) {
    print(JSON.stringify(result, null, 2));
    return 0;
  }

  const profileName = setupResult
    ? path.basename(setupResult.profile, ".config.toml")
    : options.profile || "context-vault";
  const dataDirDisplay = process.env.CONTEXT_VAULT_DATA || path.join(codexHome(), "context-vault");
  print("");
  print("Installed. Remaining one-time steps in Codex:");
  print(`  1. Start a dedicated session:  codex -p ${profileName}`);
  print("  2. Run /hooks and trust the Context Vault hooks (they do not run until trusted).");
  print(`  3. Check /mcp for vault_status, vault_search, vault_recall, and vault_compact.`);
  print("");
  if (options.allowReadTools) {
    print("Per-tool approval for vault_search and vault_recall was written to the dedicated profile.");
    print("vault_compact still requires approval.");
  } else {
    print("Optional: skip approval prompts for the read-only recall tools.");
    print("Re-run with --allow-read-tools, or copy this into the dedicated profile manually:");
    print("");
    print(approvalConfig());
    print("");
    print("vault_compact intentionally still requires approval.");
    print("Profile/tool settings are not written to the main config; Codex may record plugin registration there.");
  }
  print("");
  print(`Data lives in ${dataDirDisplay}/ (override with CONTEXT_VAULT_DATA).`);
  print("Nothing is uploaded.");
  return 0;
}

if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    const code = main();
    if (code) process.exitCode = code;
  } catch (error) {
    process.stderr.write(`context-vault install error: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}

