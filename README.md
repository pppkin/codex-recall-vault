# Codex Recall Vault

A local, no-proxy Codex plugin for **exact recall after context compaction**.

Repository: <https://github.com/pppkin/codex-recall-vault>

Codex compaction keeps the conversation moving but intentionally produces a lossy summary. Recall Vault archives the full transcript in local SQLite and gives Codex four MCP tools to inspect the archive, search it, recall exact originals, and request a native compaction checkpoint.

The point is to make a smaller `model_auto_compact_token_limit` practical: compact earlier, then recover only the details that are actually needed instead of carrying the whole transcript forever.

## Relationship to memory and files

This is not a replacement for the memory system, and it is not a second source of truth for code or documents.

- **Files remain the source of truth.** After compaction, re-read or re-check the current file before editing. The vault helps you find *which* path, symbol, command, error, or earlier decision matters; it does not prove that a file still has the same contents.
- **Memory stores durable, distilled knowledge.** Use memory for stable preferences, project conventions, and facts worth carrying across sessions. It is intentionally summarized and easy to retrieve without replaying a transcript.
- **The vault stores exact episodic evidence.** Use it for raw tool output, exact error strings, commands, paths, test names, intermediate decisions, and other details that a summary may drop.

A practical precedence order is: current files and fresh command output, then exact vault excerpts, then memory or the compaction summary, then unaided recollection. The vault reduces the cost of locating old evidence; it cannot reduce the cost of verifying the current state.

## What it does not do

- No MITM proxy
- No `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` injection
- No network listener or remote storage
- No replacement of Codex history with a custom prompt
- No automatic deletion of archived data

The only non-stdio connection is to Codex's existing local app-server Unix socket, used to request `thread/compact/start` after a turn. The bridge performs the same WebSocket-over-Unix-socket handshake as Codex, without a proxy process, MITM, or certificate changes. If that socket is unavailable, the archive and recall tools still work and you can run `/compact` manually.

## Requirements

- Codex CLI 0.174 or newer
- Node.js 24 or newer (`node:sqlite`, FTS5, and trigram support)
- Linux/macOS local filesystem with Unix socket support

The plugin never uses the network at runtime. Network access is only needed
when the marketplace itself is installed from a Git URL.

## Architecture

```text
Codex hooks                     Local SQLite archive
  SessionStart  ── ingest ──>   messages / checkpoints
  PreCompact    ── snapshot ─>  checkpoint + manifest
  PostCompact   ── ingest ───>  summary + pending fallback
  UserPromptSubmit ─ recall ─>  fallback manifest if needed
  Stop          ── worker ──>  app-server thread/compact/start
  SessionEnd    ── ingest

MCP over stdio
  vault_status / vault_search / vault_recall / vault_compact
```

Messages get stable refs such as `m000123`. Checkpoints get refs such as `ckpt_000001`. Search uses SQLite FTS5 with the trigram tokenizer and falls back to `LIKE` for short or CJK queries.

## Install

The repository and marketplace are both named `codex-recall-vault`. The plugin
identifier is `recall-vault`, so plugin selectors are
`recall-vault@codex-recall-vault` and the MCP tool names remain `vault_*`.

### From GitHub

```bash
git clone git@github.com:pppkin/codex-recall-vault.git
cd codex-recall-vault
./install.sh
```

`./install.sh` reads Codex's JSON output (not the human-readable plugin table),
installs or refreshes the plugin cache, writes the dedicated profile, and
finishes with `cli.mjs doctor --installed`. It is safe to re-run.

Useful options:

```bash
./install.sh --limit 120000          # change the compaction threshold
./install.sh --local                # force this checkout as the marketplace source
./install.sh --update               # refresh the configured source and reinstall
./install.sh --allow-read-tools     # opt in to approval-free vault_search/vault_recall
```

Source selection is explicit:

- If the marketplace is not configured, `./install.sh` adds this checkout as a
  local marketplace.
- If it is already a local marketplace pointing at this checkout, the script
  refreshes the plugin cache from this checkout.
- If it is a Git marketplace, the default and `--update` run
  `codex plugin marketplace upgrade codex-recall-vault` before reinstalling.
  Pass `--local` if you want to replace the Git source with this checkout.
- If it points at a different local checkout, the script stops and tells you to
  use `--local` or `--update`; it does not silently switch sources.

While developing this checkout, use `./install.sh --local`. Without `--local`,
a Git marketplace is refreshed from its remote and will not pick up uncommitted
or unpushed working-tree changes.

The script always removes and re-adds the plugin so Codex actually recopies the
artifact. Re-running it is idempotent.

Manual equivalent:

```bash
codex plugin marketplace add "$PWD"          # or: codex plugin marketplace add pppkin/codex-recall-vault
codex plugin add recall-vault@codex-recall-vault
node ./plugins/recall-vault/server/cli.mjs setup
```

For a manual refresh, use `codex plugin remove recall-vault@codex-recall-vault`
before `codex plugin add ...`. `codex plugin add` alone is not a reliable
cache-refresh operation across all Codex marketplace types.

`setup` must run from a checkout, because the generated profile references
`compact-prompt.md` by absolute path. It creates a dedicated profile and does
not write Recall Vault profile or per-tool settings to your main
`~/.codex/config.toml`:

- `~/.codex/recall-vault.config.toml`
- `~/.codex/recall-vault/compact-prompt.md`

Default profile changes:

```toml
model_auto_compact_token_limit = 150000
experimental_compact_prompt_file = "/home/<you>/.codex/recall-vault/compact-prompt.md"
```

Use `setup --limit N` to choose another threshold. A value in the 100k-200k range is a reasonable starting point: it leaves working headroom below the point where long-context quality often degrades, without compacting on nearly every long turn. Lower thresholds compact more often; the archive makes recall possible but does not make compaction free. Measure token usage with `vault_status` and `cli.mjs stats` before assuming a lower threshold is a net win.

### Trust the hooks

Start a dedicated session:

```bash
codex -p recall-vault
```

Open `/hooks` in Codex, review the Recall Vault hook commands, and trust them. Hooks do not run until trusted. Existing hooks from other plugins are left alone.

Check `/mcp`; it should list `vault_status`, `vault_search`, `vault_recall`,
and `vault_compact`.

### Per-tool approval (optional)

Codex may ask for approval before each MCP call. The tools publish annotations:
`vault_status` and `vault_search` are read-only; `vault_recall` can write a
recall file; `vault_compact` is never marked read-only. If you want to skip the
prompt for the two read-oriented recall tools, opt in explicitly:

```bash
./install.sh --allow-read-tools
```

That writes this block into the dedicated profile only:

```toml
[plugins."recall-vault@codex-recall-vault".mcp_servers.recall_vault.tools.vault_search]
approval_mode = "approve"

[plugins."recall-vault@codex-recall-vault".mcp_servers.recall_vault.tools.vault_recall]
approval_mode = "approve"
```

You can copy the same block into `~/.codex/recall-vault.config.toml` manually.
The installer does not write profile or per-tool settings to
`~/.codex/config.toml`; Codex itself may record marketplace/plugin registration
there during `codex plugin add`. If you put the approval block in the main config
yourself, that is an explicit choice. `vault_compact` intentionally keeps the
normal approval prompt.

### Update

From a checkout, the shortest reliable update is:

```bash
git pull --ff-only
./install.sh --update
```

For a Git marketplace, `--update` upgrades the Git snapshot first. Use
`./install.sh --local` to switch the marketplace to the current checkout.

Manual equivalent for a Git marketplace:

```bash
codex plugin marketplace upgrade codex-recall-vault
codex plugin remove recall-vault@codex-recall-vault
codex plugin add recall-vault@codex-recall-vault
```

Codex may keep the previous plugin cache. The remove/add pair is what refreshes
it. The real installed artifact is at:

```text
~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/
```

For example, 0.2.0 installs to
`~/.codex/plugins/cache/codex-recall-vault/recall-vault/0.2.0/`.
The Git marketplace staging checkout is
`~/.codex/.tmp/marketplaces/codex-recall-vault/`, and
`codex plugin list --json` reports that staging path in `source.path`; it is not
the cache path. Use `codex mcp get recall_vault --json` to see the actual
`transport.cwd`, or run `cli.mjs doctor --installed` to compare the cache with
this checkout. Re-check `/hooks` if the hook commands changed.

### Uninstall

```bash
codex plugin remove recall-vault@codex-recall-vault
codex plugin marketplace remove codex-recall-vault
```

Archived data in `~/.codex/recall-vault/` is deliberately left untouched.
Delete that directory manually if you want to remove local history.

### Offline install

The repository is self-contained: copy or unpack it on the target machine and
run `./install.sh` from the repository root. Installation and runtime need no
network access.

## Repository layout

```text
.agents/plugins/marketplace.json      marketplace definition
plugins/recall-vault/                the plugin
  .codex-plugin/plugin.json           plugin manifest
  .mcp.json                           stdio MCP server definition
  hooks/codex-hooks.json              Codex lifecycle hooks
  prompts/compact-prompt.md           compaction prompt used by the profile
  server/                             Node 24 runtime (MCP, hooks, bridge, CLI)
    install.mjs                       Codex JSON-driven install/refresh flow
    plugin-state.mjs                  marketplace/cache/profile inspection helpers
  skills/recall-vault/SKILL.md       model guidance for the four tools
  test/                               node --test suite and fixtures
install.sh                            install helper (idempotent)
```

## CLI

```bash
node ./plugins/recall-vault/server/cli.mjs doctor
node ./plugins/recall-vault/server/cli.mjs doctor --installed --json
node ./plugins/recall-vault/server/cli.mjs ingest --all
node ./plugins/recall-vault/server/cli.mjs search "ENOENT" --thread <thread-id>
node ./plugins/recall-vault/server/cli.mjs recall m000123 --thread <thread-id>
node ./plugins/recall-vault/server/cli.mjs stats --thread <thread-id>
```

`doctor` checks Node, SQLite/FTS5, the data directory, Codex, the app-server
socket, the dedicated profile, its threshold, and whether the main config
contains Recall Vault registration or explicit settings. `doctor --installed`
additionally locates the actual cached artifact through Codex JSON (falling back
to the cache directory) and compares its version and file hashes with this
checkout. It reports the profile path, threshold, and the `codex -p <profile>`
command to use. The dedicated threshold applies only to sessions started with
that command; it is not written into the main config. `search`, `recall`, and
`stats` work without the MCP server, which makes debugging easier.

## MCP tools

| Tool | Purpose |
|---|---|
| `vault_status` | Thread, archive counts, latest checkpoint, queue state, bridge availability; `view: "ranges"` lists checkpoint spans |
| `vault_search` | Full-text search returning refs, snippets, roles, transcript paths, `pair_ref`, and `range_ref` |
| `vault_recall` | Exact originals by ref/query, checkpoint span, or `start_ref`/`end_ref`; paired tool calls/outputs are included by default |
| `vault_compact` | Create a checkpoint and queue native compaction after the current turn |

Recall defaults to 4,000 estimated tokens with a hard cap of 12,000. Larger results are saved under `~/.codex/recall-vault/recall/` with mode `0600`, and the tool returns a path plus a short preview.

Checkpoint and range recovery:

```text
vault_status({"view":"ranges","thread_id":"<thread>"})
vault_recall({"checkpoint_ref":"ckpt_000007","thread_id":"<thread>"})
vault_recall({"start_ref":"m000301","end_ref":"m000340","thread_id":"<thread>"})
```

A checkpoint stores the inclusive span from the previous checkpoint boundary to
the latest archived message. Older checkpoints created by 0.1.0 may start at the
beginning of the thread. Very large spans are capped per call and the response
warns when a narrower range is required.

Tool calls and outputs are paired by Codex `call_id`/`item_id`. Search exposes
`pair_ref`; recall includes the missing counterpart by default. Pass
`include_paired: false` only when one side is needed alone.

Set `RECALL_VAULT_DEBUG_TIMING=1` to include per-call timings in the text and
structured result and to log them to stderr. The server measures `ensure_ingest`,
SQLite search/recall, checkpoint creation, and recall-file writes. Approval wait
is client-side before the MCP request reaches the server, so it is reported as
`approval_wait_ms: null` rather than guessed.

## Data and privacy

- Default data directory: `~/.codex/recall-vault/`
- Override: `RECALL_VAULT_DATA=/path/to/dir`
- The default deliberately does not use `PLUGIN_DATA`: hooks, MCP, and the CLI must resolve the same database before and after a plugin-cache reinstall.
- Directory mode: `0700` where supported
- Database, recall files, logs: `0600` where supported
- Raw tool output and transcript excerpts can contain secrets, access tokens, private paths, and personal data
- Nothing is uploaded, and nothing is deleted automatically

Treat `~/.codex/recall-vault/` as sensitive local data. Do not commit it, attach
it to issues, or copy it to another machine unless you intend to move the whole
archive. Installing the plugin on a new machine starts with a fresh archive.

Explicit cleanup only:

```bash
node ./plugins/recall-vault/server/cli.mjs prune --days 30
```

## Compaction behavior and fallback

The intended flow is:

1. Model calls `vault_compact`.
2. The current turn finishes; the `Stop` hook starts a detached worker.
3. The worker calls `thread/compact/start` through the local app-server socket.
4. `PreCompact` archives the transcript and creates a checkpoint.
5. `PostCompact` stores the compaction summary and marks a pending manifest.
6. `SessionStart(source=compact)` injects the manifest immediately.

The manifest is a handoff capsule rather than only a list of search words. It
includes the current checkpoint span, recently available checkpoint ranges and
themes, user constraints/acceptance anchors, paired tool evidence, exact
paths/errors, and explicit `vault_recall({"checkpoint_ref": ...})` instructions.
It still stays within its own small token budget.

Codex versions have had cases where manual `/compact` does not fire `SessionStart(source=compact)`, or where the post-compaction start is delayed. To cover that, `PostCompact` leaves a pending manifest; the next `UserPromptSubmit` injects it only if `SessionStart` did not already consume it. The skill also tells the model to call `vault_status` after a manual compaction.

If the app-server socket is missing, the handshake fails, or the server refuses compaction, `vault_compact` does not block or break the turn. Use `/compact` manually, then search the archive as usual.

## Measuring token impact

Do not assume a lower threshold saves tokens. Compaction itself sends the whole context through the model and produces a summary, and recall/manifest injection also costs tokens. Measure before changing the default widely.

`cli.mjs stats --json` exposes `thread.last_context_tokens`, `thread.last_total_tokens`, `thread.model_context_window`, `thread.last_compacted_at`, and `compactionMessages`. For a rough comparison, run the same kind of task twice with the same model: one session at the old threshold, one at 150k. Record context tokens before and after each compaction, cumulative tokens, and how often recall was needed. A raw token reduction is not a win if it causes repeated work or misses.

## Configuration knobs

| Variable | Effect |
|---|---|
| `RECALL_VAULT_DATA` | Archive directory |
| `RECALL_VAULT_APP_SERVER_SOCKET` | Override the app-server Unix socket |
| `RECALL_VAULT_DISABLE_NATIVE_COMPACT=1` | Disable app-server compaction requests |
| `RECALL_VAULT_DISABLE_WORKER=1` | Disable detached worker startup |
| `RECALL_VAULT_RETRY_MS` | Comma-separated retry delays, e.g. `1000,3000,7000` |
| `RECALL_VAULT_COMPACT_TIMEOUT_MS` | Compaction request timeout |
| `RECALL_VAULT_INIT_TIMEOUT_MS` | App-server initialize timeout |
| `RECALL_VAULT_DEBUG_TIMING=1` | Include per-call ingest/search/recall timings in results and stderr logs |

## Development

No dependencies or build step are required; the server is plain Node ESM.

```bash
node --check plugins/recall-vault/server/*.mjs
node --test plugins/recall-vault/test/*.test.mjs
```

Tests use temporary `CODEX_HOME`, `RECALL_VAULT_DATA`, and Unix sockets. The bridge tests run a fake WebSocket app-server; they never compact a real thread.

GitHub Actions runs the same checks on Node 24
(`.github/workflows/test.yml`).

## Limitations

- Codex compaction is a whole-history operation, not arbitrary ACP-style range folding.
- Recall is on demand; it does not put the entire old history back into the model context.
- `SessionStart(source=compact)` and manual `/compact` behavior depends on the Codex version; the pending-manifest fallback is deliberate.
- SQLite FTS5 trigram search is exact-substring-oriented. Very short ASCII queries fall back to `LIKE`; semantic search is not implemented.
- Compaction itself consumes tokens. A smaller threshold can increase total usage if the session is short or if recall is used carelessly.
