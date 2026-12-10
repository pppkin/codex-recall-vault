#!/usr/bin/env bash
# Install the Recall Vault Codex plugin from this checkout.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="${ROOT}/plugins/recall-vault"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -f "${ROOT}/.agents/plugins/marketplace.json" ] \
  || die "run this script from a full checkout of codex-recall-vault."
[ -f "${PLUGIN_DIR}/.codex-plugin/plugin.json" ] \
  || die "plugin directory is missing: ${PLUGIN_DIR}"

command -v node >/dev/null 2>&1 || die "Node.js is required (24 or newer)."
command -v codex >/dev/null 2>&1 || die "Codex CLI is required (0.174 or newer)."

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "${NODE_MAJOR}" -ge 24 ] || die "Node.js 24 or newer is required (found $(node --version))."

# install.mjs owns the Codex JSON parsing, marketplace source selection, cache
# refresh, profile setup, and installed-artifact doctor check. Keeping this
# script thin avoids parsing human-readable `codex plugin list` output.
exec node "${PLUGIN_DIR}/server/install.mjs" "$@"
