import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { decideMarketplaceAction } from "../server/install.mjs";
import {
  approvalConfig,
  comparePluginTrees,
  profileInfo,
} from "../server/plugin-state.mjs";
import { SERVER_DIR, cleanup, runNode, tempDir } from "./helpers.mjs";

function marketplace(sourceType, source, root = source) {
  return {
    name: "codex-recall-vault",
    root,
    marketplaceSource: { sourceType, source },
  };
}

test("marketplace decisions distinguish local checkouts, Git sources, and --local/--update", () => {
  const root = tempDir();
  const other = tempDir();
  try {
    assert.equal(
      decideMarketplaceAction({ existing: null, root, local: false, update: false }).action,
      "add-local",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("local", root),
        root,
        local: false,
        update: false,
      }).action,
      "keep-local",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("local", other),
        root,
        local: false,
        update: false,
      }).action,
      "error",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("local", other),
        root,
        local: false,
        update: true,
      }).action,
      "keep-existing-local",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("local", other),
        root,
        local: true,
        update: false,
      }).action,
      "replace-local",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("git", "git@github.com:pppkin/codex-recall-vault.git"),
        root,
        local: false,
        update: false,
      }).action,
      "upgrade-git",
    );
    assert.equal(
      decideMarketplaceAction({
        existing: marketplace("git", "git@github.com:pppkin/codex-recall-vault.git"),
        root,
        local: true,
        update: false,
      }).action,
      "replace-local",
    );
  } finally {
    cleanup(root);
    cleanup(other);
  }
});

test("installer entrypoint runs through a symlinked path", () => {
  const root = tempDir();
  const link = path.join(root, "install.mjs");
  try {
    fs.symlinkSync(path.join(SERVER_DIR, "install.mjs"), link);
    const result = runNode(link, ["--help"], { cwd: root });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Recall Vault installer/);
  } finally {
    cleanup(root);
  }
});

test("installed artifact comparison detects changed and missing files", () => {
  const root = tempDir();
  const installed = tempDir();
  try {
    fs.mkdirSync(path.join(root, "server"), { recursive: true });
    fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(root, "server", "index.mjs"), "same\n");
    fs.writeFileSync(path.join(root, "server", "cli.mjs"), "checkout\n");
    fs.writeFileSync(path.join(root, "hooks", "codex-hooks.json"), "{}\n");

    fs.mkdirSync(path.join(installed, "server"), { recursive: true });
    fs.writeFileSync(path.join(installed, "server", "index.mjs"), "same\n");
    fs.writeFileSync(path.join(installed, "server", "cli.mjs"), "stale cache\n");

    const diff = comparePluginTrees(root, installed);
    assert.equal(diff.same, false);
    assert.deepEqual(diff.changed, [path.join("server", "cli.mjs")]);
    assert.deepEqual(diff.missing, [path.join("hooks", "codex-hooks.json")]);
    assert.deepEqual(diff.extra, []);

    fs.copyFileSync(path.join(root, "server", "cli.mjs"), path.join(installed, "server", "cli.mjs"));
    fs.mkdirSync(path.join(installed, "hooks"), { recursive: true });
    fs.copyFileSync(
      path.join(root, "hooks", "codex-hooks.json"),
      path.join(installed, "hooks", "codex-hooks.json"),
    );
    assert.equal(comparePluginTrees(root, installed).same, true);
  } finally {
    cleanup(root);
    cleanup(installed);
  }
});

test("approval helper opts in search/recall only", () => {
  const config = approvalConfig();
  assert.match(config, /tools\.vault_search\]\napproval_mode = "approve"/);
  assert.match(config, /tools\.vault_recall\]\napproval_mode = "approve"/);
  assert.doesNotMatch(config, /vault_compact/);
});

test("setup --allow-read-tools writes opt-in approvals to the dedicated profile only", () => {
  const root = tempDir();
  const codexHome = path.join(root, "codex-home");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(codexHome, { recursive: true });
  try {
    const result = runNode(
      path.join(SERVER_DIR, "cli.mjs"),
      ["setup", "--json", "--allow-read-tools", "--limit", "12345"],
      { env: { CODEX_HOME: codexHome, RECALL_VAULT_DATA: dataDir } },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.threshold, 12345);
    assert.equal(payload.allowReadTools, true);
    assert.equal(payload.mainConfigModified, false);

    const profile = profileInfo(payload.profile);
    assert.equal(profile.exists, true);
    assert.equal(profile.threshold, 12345);
    assert.equal(profile.hasMarker, true);
    const text = fs.readFileSync(payload.profile, "utf8");
    assert.match(text, /tools\.vault_search\]/);
    assert.match(text, /tools\.vault_recall\]/);
    assert.doesNotMatch(text, /tools\.vault_compact\]/);
    assert.equal(fs.existsSync(path.join(codexHome, "config.toml")), false);
  } finally {
    cleanup(root);
  }
});

test("setup without opt-in leaves approval prompts alone", () => {
  const root = tempDir();
  const codexHome = path.join(root, "codex-home");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(codexHome, { recursive: true });
  try {
    const result = runNode(
      path.join(SERVER_DIR, "cli.mjs"),
      ["setup", "--json"],
      { env: { CODEX_HOME: codexHome, RECALL_VAULT_DATA: dataDir } },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    const text = fs.readFileSync(payload.profile, "utf8");
    assert.doesNotMatch(text, /approval_mode/);
  } finally {
    cleanup(root);
  }
});

