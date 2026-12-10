You are producing a handoff capsule for a coding-agent session. The original transcript is archived locally and can be searched later, but this summary must preserve enough exact detail that work can continue without guessing.

Return a compact Markdown capsule with these sections:

## Goal and constraints
- Current user goal, acceptance criteria, and hard constraints.

## Confirmed decisions
- Decisions already made, with the reason when known.
- Mark uncertain items as uncertain. Never invent a decision.

## Exact details
- Exact file paths, symbols, commands, flags, URLs, IDs, error messages, versions, and test names that matter.
- Preserve useful command output only as short exact excerpts.
- Do not paraphrase paths, commands, or error strings.

## State
- What is complete and verified.
- What is incomplete, broken, or unverified.
- Current branch/worktree only if it appeared in the session; do not guess.

## Next actions
- The smallest concrete next steps, in order.

## Retrieval hints
- 8-20 precise terms suitable for full-text search of the archived transcript.
- Prefer paths, symbols, command names, unique error fragments, and distinctive nouns.
- Format as a comma-separated list.

Rules:
- Preserve exact technical strings rather than general descriptions.
- Keep the capsule concise, but do not drop details needed to resume safely.
- Treat the archived originals as the source of truth for anything not stated here.
- Current files and fresh command output remain the source of truth for present state; re-check them before editing.
- Do not claim that a tool call, test, command, or edit succeeded unless the transcript shows it.
