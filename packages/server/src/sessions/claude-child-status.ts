import type { AgentStatus, ClaudeSessionEntry } from "@yep-anywhere/shared";

interface AssistantTurn {
  stop_reason?: unknown;
  content?: unknown;
}

function blockTypes(content: unknown): unknown[] {
  return Array.isArray(content)
    ? content.map((block) => (block as { type?: unknown } | null)?.type)
    : typeof content === "string" && content
      ? ["text"]
      : [];
}

function isInterruptMarker(content: unknown): boolean {
  const last = Array.isArray(content) ? content.at(-1) : undefined;
  const text = typeof content === "string" ? content : last?.text;
  return (
    typeof text === "string" && text.startsWith("[Request interrupted by user")
  );
}

/**
 * How far a Claude child transcript got. The native file has no closing
 * record: the last conversation row decides. Claude writes each content
 * block as its own row carrying the whole message's `stop_reason`, so a
 * final message is complete only once its text row is there.
 */
export function claudeChildTranscriptStatus(
  entries: readonly ClaudeSessionEntry[],
): AgentStatus {
  if (entries.length === 0) return "pending";
  let last: ClaudeSessionEntry | undefined;
  for (const entry of entries)
    if (entry.type === "user" || entry.type === "assistant") last = entry;
  if (last?.type === "user")
    return isInterruptMarker(last.message?.content) ? "interrupted" : "running";
  if (last?.type !== "assistant") return "running";
  if (last.isApiErrorMessage === true) return "failed";
  const { stop_reason: stopReason, content } = last.message as AssistantTurn;
  const blocks = blockTypes(content);
  return (stopReason === "end_turn" || stopReason === "stop_sequence") &&
    blocks.includes("text") &&
    !blocks.includes("tool_use")
    ? "completed"
    : "running";
}
