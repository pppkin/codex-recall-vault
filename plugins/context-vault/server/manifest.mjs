import { estimateTokens, truncateToTokens } from "./util.mjs";

const STOP_HINTS = new Set([
  "about",
  "after",
  "again",
  "also",
  "and",
  "another",
  "because",
  "before",
  "being",
  "between",
  "could",
  "does",
  "from",
  "have",
  "here",
  "into",
  "just",
  "like",
  "more",
  "most",
  "only",
  "other",
  "over",
  "same",
  "should",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "under",
  "very",
  "what",
  "when",
  "where",
  "which",
  "while",
  "with",
  "would",
  "your",
  "function",
  "const",
  "return",
  "import",
  "export",
  "async",
  "await",
  "true",
  "false",
  "null",
  "undefined",
]);

function cleanHint(value, maxLength = 160) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'`([{<]+/, "")
    .replace(/[\s"'`)\]}>.,;:]+$/, "")
    .trim()
    .slice(0, maxLength);
}

function pushHint(list, seen, value, score, maxLength = 160) {
  const hint = cleanHint(value, maxLength);
  if (hint.length < 2 || hint.length > maxLength) return;
  if (STOP_HINTS.has(hint.toLowerCase())) return;
  const key = hint.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ hint, score });
}

/**
 * Build high-signal search terms from recent archived material. These are
 * hints, not a replacement for the transcript: the model still calls
 * vault_search/vault_recall to fetch originals.
 */
export function extractSearchHints(messages, limit = 20) {
  const recent = (Array.isArray(messages) ? messages : []).slice(-120);
  const text = recent.map((message) => String(message.content || "")).join("\n");
  const list = [];
  const seen = new Set();

  for (const match of text.matchAll(/https?:\/\/[^\s)\]}"']+/g)) {
    pushHint(list, seen, match[0], 65, 180);
  }
  for (const match of text.matchAll(/(?:^|[\s"'`(])((?:\/|\.{1,2}\/)[^\s"'`()<>]{2,220})/g)) {
    pushHint(list, seen, match[1], 100, 220);
  }
  for (const match of text.matchAll(
    /\b[\w.-]+\.(?:mjs|m?js|ts|tsx|jsx|json|jsonl|toml|md|py|rs|go|java|kt|sql|ya?ml|sh|zsh|css|html|patch|diff)\b/g,
  )) {
    pushHint(list, seen, match[0], 95, 180);
  }
  for (const match of text.matchAll(
    /\b(?:npm|pnpm|bun|node|git|cargo|python3?|pip3?|rg|grep|sed|awk|curl|wget|codex|systemctl|docker|kubectl|make|go|rustc|tsc|vitest|jest|pytest)\b[^\n]{0,140}/g,
  )) {
    pushHint(list, seen, match[0], 90, 160);
  }
  for (const match of text.matchAll(
    /\b(?:error|exception|panic|failed|failure|timeout|timed out|permission denied|not found|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ERR_[A-Z0-9_]+)\b[^\n]{0,140}/gi,
  )) {
    pushHint(list, seen, match[0], 85, 160);
  }
  for (const match of text.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z0-9_.]{2,}\b/g)) {
    pushHint(list, seen, match[0], 75, 120);
  }
  for (const match of text.matchAll(/\b[a-z]+[A-Z][A-Za-z0-9]{3,}\b/g)) {
    pushHint(list, seen, match[0], 60, 100);
  }
  for (const match of text.matchAll(/"([^"\n]{3,80})"/g)) {
    pushHint(list, seen, match[1], 45, 100);
  }

  const userMessages = recent.filter((message) => message.role === "user").slice(-4);
  for (const message of userMessages) {
    const firstLine = String(message.content || "")
      .split(/\r?\n/)
      .find((line) => line.trim() !== "");
    if (firstLine) pushHint(list, seen, firstLine, 70, 120);
  }

  list.sort((a, b) => b.score - a.score);
  return list.slice(0, Math.max(1, limit)).map((item) => item.hint);
}

function shortBlock(value, maxChars = 260) {
  const text = String(value ?? "").trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}…`;
}

function quoteList(items) {
  return items.map((item) => JSON.stringify(item)).join(", ");
}

function bulletList(items, maxItems = 4, maxChars = 240) {
  return items
    .slice(0, maxItems)
    .map((item) => `- ${shortBlock(item.content ?? item, maxChars)}`)
    .join("\n");
}

function checkpointTheme(checkpoint) {
  const source = String(
    checkpoint?.focus || checkpoint?.summary || checkpoint?.reason || checkpoint?.trigger || "checkpoint",
  );
  const line = source
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return (line || "checkpoint").slice(0, 150);
}

function extractAcceptanceAnchors(messages, limit = 6) {
  const anchors = [];
  const seen = new Set();
  const userMessages = (Array.isArray(messages) ? messages : [])
    .filter((message) => message.role === "user")
    .slice(-6);
  const anchorPattern =
    /(?:accept|criteria|must|should|need|require|goal|todo|fix|implement|verify|test|不要|不能|必须|需要|要求|验收|目标|任务|修复|实现|验证)/i;
  for (const message of userMessages) {
    for (const line of String(message.content || "").split(/\r?\n/)) {
      if (!anchorPattern.test(line)) continue;
      const hint = cleanHint(line, 220);
      const key = hint.toLowerCase();
      if (hint.length < 4 || seen.has(key)) continue;
      seen.add(key);
      anchors.push(hint);
      if (anchors.length >= limit) return anchors;
    }
  }
  return anchors;
}

function pairedToolEvidence(messages, limit = 4) {
  const byItem = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message.item_id || (message.kind !== "tool_call" && message.kind !== "tool_output")) {
      continue;
    }
    const key = String(message.item_id);
    if (!byItem.has(key)) byItem.set(key, {});
    const pair = byItem.get(key);
    if (message.kind === "tool_call") pair.call = message;
    if (message.kind === "tool_output") pair.output = message;
  }
  const lines = [];
  for (const pair of byItem.values()) {
    if (!pair.call || !pair.output) continue;
    const call = shortBlock(pair.call.content, 150);
    const output = shortBlock(pair.output.content, 190);
    lines.push(`${call}\n  -> ${output}`);
    if (lines.length >= limit) break;
  }
  return lines;
}

export function buildManifest(input = {}) {
  const thread = input.thread || {};
  const checkpoint = input.checkpoint || {};
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const checkpoints = Array.isArray(input.checkpoints) ? input.checkpoints : [];
  const maxTokens = Math.max(200, Number(input.maxTokens || 1150));
  const threadId = checkpoint.thread_id || thread.thread_id || "unknown";
  const hints = extractSearchHints(messages, 20);
  const acceptance = extractAcceptanceAnchors(messages, 6);
  const pairEvidence = pairedToolEvidence(messages, 4);
  const recentUser = messages.filter((message) => message.role === "user").slice(-3);
  const recentAssistant = messages
    .filter((message) => message.role === "assistant" || message.role === "system")
    .slice(-3);
  const toolDetails = messages
    .filter((message) => message.kind === "tool_output" || message.kind === "tool_call")
    .slice(-20)
    .map((message) => message.content)
    .join("\n");

  const detailLines = [];
  const addDetail = (value) => {
    const line = shortBlock(value, 180);
    if (line && !detailLines.includes(line)) detailLines.push(line);
  };
  for (const match of toolDetails.matchAll(/(?:\/|\.{1,2}\/)[^\s"'`()<>]{2,180}/g)) {
    addDetail(match[0]);
    if (detailLines.length >= 6) break;
  }
  for (const match of toolDetails.matchAll(
    /\b(?:error|exception|panic|failed|failure|timeout|ENOENT|EACCES|EPERM|ERR_[A-Z0-9_]+)\b[^\n]{0,140}/gi,
  )) {
    addDetail(match[0]);
    if (detailLines.length >= 8) break;
  }

  const span =
    checkpoint.first_ref && checkpoint.last_ref
      ? `${checkpoint.first_ref}..${checkpoint.last_ref}`
      : null;
  const recoveryLines = [
    "Recovery: fetch exact originals before guessing, editing, or re-running completed work.",
    `- vault_status({"view":"ranges", "thread_id": ${JSON.stringify(threadId)}}) -> checkpoint spans and themes`,
    checkpoint.ref
      ? `- vault_recall({"checkpoint_ref": ${JSON.stringify(checkpoint.ref)}, "thread_id": ${JSON.stringify(threadId)}}) -> all exact originals in this span`
      : `- vault_recall({"start_ref": <m...>, "end_ref": <m...>, "thread_id": ${JSON.stringify(threadId)}}) -> exact range`,
    `- vault_search({"query": <hint>, "thread_id": ${JSON.stringify(threadId)}}) -> refs, snippets, pair_ref, range_ref`,
    `- vault_recall({"refs": ["m000123"], "thread_id": ${JSON.stringify(threadId)}}) -> exact text; paired tool counterpart included by default`,
  ];

  const fullHead = [
    "<context_vault_manifest>",
    `Context was compacted${checkpoint.trigger ? ` (${checkpoint.trigger})` : ""}${
      checkpoint.created_at ? ` at ${checkpoint.created_at}` : ""
    }. The built-in summary is lossy; exact originals are archived locally.`,
    `Thread: ${threadId}`,
    `Archive: ${checkpoint.message_count || thread.message_count || "?"} messages, ${
      input.checkpointCount ?? "?"
    } checkpoints. Latest checkpoint: ${checkpoint.ref || "none"}.`,
    span ? `Checkpoint span: ${checkpoint.ref || "pending"} ${span}.` : null,
    ...recoveryLines,
    "Oversized recall is saved to a local file; never paste it wholesale into context.",
  ].filter((line) => line != null);
  const compactHead = [
    "<context_vault_manifest>",
    `Compacted. Thread: ${threadId}. Latest checkpoint: ${checkpoint.ref || "none"}${span ? ` (${span})` : ""}.`,
    "Recovery (exact originals):",
    `- vault_status({"view":"ranges", "thread_id": ${JSON.stringify(threadId)}})`,
    checkpoint.ref
      ? `- vault_recall({"checkpoint_ref": ${JSON.stringify(checkpoint.ref)}, "thread_id": ${JSON.stringify(threadId)}})`
      : `- vault_recall({"start_ref": <m...>, "end_ref": <m...>, "thread_id": ${JSON.stringify(threadId)}})`,
    `- vault_search({"query": <hint>, "thread_id": ${JSON.stringify(threadId)}})`,
    `- vault_recall({"refs": ["m000123"], "thread_id": ${JSON.stringify(threadId)}})`,
    "Paired tool calls/outputs are linked; do not repeat completed work.",
  ];

  const rangeLines = checkpoints
    .filter((row) => row && row.ref && row.ref !== checkpoint.ref)
    .slice(0, 5)
    .map((row) => {
      const refs = row.first_ref && row.last_ref ? `${row.first_ref}..${row.last_ref}` : "span unknown";
      return `- ${row.ref} ${refs} · ${checkpointTheme(row)}`;
    });

  const sections = [];
  if (rangeLines.length) {
    sections.push(`Checkpoint ranges (newest first):\n${rangeLines.join("\n")}`);
  }
  if (acceptance.length) {
    sections.push(
      `User constraints / acceptance anchors:\n${acceptance.map((line) => `- ${line}`).join("\n")}`,
    );
  }
  if (pairEvidence.length) {
    sections.push(`Paired tool evidence:\n${pairEvidence.map((line) => `- ${line}`).join("\n")}`);
  }
  if (hints.length) sections.push(`High-signal search hints: ${quoteList(hints)}`);
  if (recentUser.length) {
    sections.push(`Recent user requests:\n${bulletList(recentUser, 3, 260)}`);
  }
  if (recentAssistant.length) {
    sections.push(`Recent assistant state:\n${bulletList(recentAssistant, 3, 240)}`);
  }
  if (detailLines.length) {
    sections.push(`Exact details seen in recent tool activity:\n${detailLines.map((line) => `- ${line}`).join("\n")}`);
  }
  if (checkpoint.summary) {
    sections.push(`Compaction summary excerpt:\n${shortBlock(checkpoint.summary, 700)}`);
  }
  sections.push(
    "Use vault_search/vault_recall before assuming a path, command, error string, earlier decision, or completed step is lost. Do not repeat completed work just because the summary omitted it. Do not call vault_compact in this turn unless the user asks.",
  );

  const tail = "</context_vault_manifest>";
  const body = sections.join("\n\n");
  const headText = (maxTokens < 500 ? compactHead : fullHead).join("\n");
  const budget = Math.max(
    16,
    maxTokens - estimateTokens(headText) - estimateTokens(tail) - 24,
  );
  const trimmed = truncateToTokens(body, budget, "\n…[manifest truncated]");
  return `${headText}\n${trimmed}\n${tail}`;
}

export function buildStartupContext(input = {}) {
  const thread = input.thread || {};
  const threadLine = thread.thread_id ? ` Thread: ${thread.thread_id}.` : "";
  return [
    "<context_vault>",
    `Local exact-memory archive is active.${threadLine}`,
    "Use vault_search({query, thread_id}) to find archived messages, commands, paths and errors; use vault_recall({refs, thread_id}) to fetch exact original text. vault_status() shows archive/compaction stats. Oversized recalls are written to a local file instead of being dumped into context.",
    "After compaction, search the archive before assuming a detail was lost.",
    "</context_vault>",
  ].join("\n");
}

export function buildFallbackCheckpoint(vault, threadId, trigger = "unknown") {
  const thread = vault.getThread(threadId);
  const messages = vault.recentMessages(threadId, 80);
  const first = vault.checkpointRangeStart(threadId);
  const last = messages[messages.length - 1] || null;
  const checkpoint = {
    ref: null,
    thread_id: threadId,
    trigger,
    created_at: new Date().toISOString(),
    message_count: vault.messageCount(threadId),
    summary: null,
    first_ref: first?.ref || null,
    last_ref: last?.ref || null,
    last_seq: last?.seq || null,
  };
  const manifest = buildManifest({
    thread,
    checkpoint,
    messages,
    checkpointCount: vault.checkpointCount(threadId),
    checkpoints: vault.listCheckpoints(threadId, 5),
    maxTokens: 1150,
  });
  const created = vault.createCheckpoint({
    threadId,
    trigger,
    reason: "fallback checkpoint",
    manifest,
    messageCount: checkpoint.message_count,
    firstRef: checkpoint.first_ref,
    lastRef: checkpoint.last_ref,
    lastSeq: checkpoint.last_seq,
  });
  const finalManifest = buildManifest({
    thread,
    checkpoint: created,
    messages,
    checkpointCount: vault.checkpointCount(threadId),
    checkpoints: vault.listCheckpoints(threadId, 5),
    maxTokens: 1150,
  });
  vault.updateCheckpoint(created.id, { manifest: finalManifest });
  return vault.get("SELECT * FROM checkpoints WHERE id = ?", created.id);
}
