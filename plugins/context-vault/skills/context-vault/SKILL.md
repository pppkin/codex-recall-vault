---
name: context-vault
description: Use when Codex context has been compacted, when exact earlier commands/paths/errors/outputs are missing, or when a long-running task needs precise recall of pre-compaction history without rerunning expensive work.
---

# Context Vault

Context Vault keeps a local, exact archive of this thread and exposes it through MCP tools. The built-in compaction summary is lossy; the archive is not.

## When to use it

- Immediately after a compaction notice, call `vault_status` once.
- Before guessing an earlier path, command, error string, API detail, or user decision, call `vault_search`.
- When a search result is promising but the snippet is insufficient, call `vault_recall` with its refs.
- When the user asks what was done before compaction, search first instead of relying on the summary.

MCP tools may be prefixed by the host, for example `mcp__context_vault__vault_search`.

## Workflow

1. `vault_status({thread_id?})` reports archive size, latest checkpoint, queue state, and data location.
2. `vault_search({query, thread_id?, limit?, roles?, kinds?})` returns short refs, snippets, roles, and transcript paths.
3. `vault_recall({refs?, query?, thread_id?, max_tokens?})` returns exact originals.
4. If recall is over budget, it returns a local file path plus a preview. Read only the relevant part of that file; do not paste the whole file into context.

## Rules

- Use exact retrieval to narrow down what to re-read or re-run; do not repeat expensive work blindly.
- Live files and fresh command output remain the source of truth for current state. Use the vault to locate evidence, then verify before editing.
- Do not invent pre-compaction details. If search finds nothing, say which query failed and ask the user only when the missing detail blocks progress.
- Keep recall budgets small by default. Search first, then recall only the best refs.
- Do not call `vault_compact` every turn. Use it only when the user asks, when the context is clearly bloated, or when a deliberate checkpoint helps a long task.
- `vault_compact` queues native compaction after the current turn. If the app-server bridge is unavailable, use Codex `/compact` manually.
- After a manual `/compact`, call `vault_status` at the start of the next turn; the archive remains available even if Codex does not inject an automatic post-compaction manifest.
- The archive can contain sensitive terminal output. It stays on this machine unless the user exports it.
