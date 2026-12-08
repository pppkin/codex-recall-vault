#!/usr/bin/env bash
# Install the Context Vault Codex plugin from this checkout.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MARKETPLACE="codex-context-vault"
PLUGIN="context-vault@${MARKETPLACE}"
PLUGIN_DIR="${ROOT}/plugins/context-vault"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -f "${ROOT}/.agents/plugins/marketplace.json" ] \
  || die "run this script from a full checkout of codex-vault."
[ -f "${PLUGIN_DIR}/.codex-plugin/plugin.json" ] \
  || die "plugin directory is missing: ${PLUGIN_DIR}"

command -v node >/dev/null 2>&1 || die "Node.js is required (24 or newer)."
command -v codex >/dev/null 2>&1 || die "Codex CLI is required (0.174 or newer)."

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "${NODE_MAJOR}" -ge 24 ] || die "Node.js 24 or newer is required (found $(node --version))."

echo "==> Codex $(codex --version 2>/dev/null | head -n1)"
echo "==> Node $(node --version)"
echo "==> Source ${ROOT}"

if codex plugin marketplace list 2>/dev/null | grep -q "${MARKETPLACE}"; then
  echo "==> Marketplace '${MARKETPLACE}' is already configured."
else
  codex plugin marketplace add "${ROOT}"
fi

if codex plugin list 2>/dev/null | grep -Eq "^context-vault@${MARKETPLACE}[[:space:]]+installed"; then
  echo "==> Plugin '${PLUGIN}' is already installed."
  echo "    To refresh it after updating this checkout, run:"
  echo "      codex plugin remove ${PLUGIN}"
  echo "      codex plugin add ${PLUGIN}"
else
  codex plugin add "${PLUGIN}"
fi

echo "==> Writing the dedicated profile and compaction prompt"
node "${PLUGIN_DIR}/server/cli.mjs" setup "$@"

echo "==> Running doctor"
if ! node "${PLUGIN_DIR}/server/cli.mjs" doctor; then
  echo "warning: doctor reported issues; see the output above." >&2
fi

cat <<'EOF'

Installed. Remaining one-time steps in Codex:
  1. Start a session with:  codex -p context-vault
  2. Run /hooks and trust the Context Vault hooks (they do not run until trusted).
  3. Check /mcp, or ask: "vault_status 是什么状态？"

Data lives in ~/.codex/context-vault/ (override with CONTEXT_VAULT_DATA).
Nothing is uploaded.
EOF
