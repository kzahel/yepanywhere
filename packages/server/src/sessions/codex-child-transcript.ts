import type { AgentStatus, CodexSessionEntry } from "@yep-anywhere/shared";

/** The child facts its own native rollout header records. */
export interface CodexChildHeader {
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
}

/**
 * The task name the parent chose (the last segment of `agent_path`), else
 * Codex's random nickname, else the role.
 */
export function codexChildName(child: CodexChildHeader): string | undefined {
  const task = child.agentPath?.split("/").filter(Boolean).at(-1);
  return task || child.agentNickname || child.agentRole || undefined;
}

/**
 * A child's rollout without the parent history a fork copies in front of it.
 * The child's own header, read with the records, names the ordinal of its
 * first own record. That header stays. Without it, or without ordinals to
 * find the place by, everything stays.
 */
export function ownCodexChildEntries(
  entries: CodexSessionEntry[],
  childId: string,
): CodexSessionEntry[] {
  const header = entries[0];
  if (header?.type !== "session_meta" || header.payload.id !== childId)
    return entries;
  const start = header.payload.subagent_history_start_ordinal;
  if (
    typeof start !== "number" ||
    entries.some(
      ({ ordinal }, index) =>
        ordinal === undefined ||
        (index > 0 && ordinal <= entries[index - 1]!.ordinal!),
    )
  )
    return entries;
  return entries.filter(
    (entry, index) => index === 0 || entry.ordinal! >= start,
  );
}

/** How the child's latest turn stands. */
export function codexChildTranscriptStatus(
  entries: readonly CodexSessionEntry[],
): AgentStatus {
  let status: AgentStatus = "pending";
  for (const entry of entries) {
    if (entry.type === "event_msg") {
      const { payload } = entry;
      if (payload.type === "task_started") status = "running";
      else if (payload.type === "task_complete")
        status = payload.error ? "failed" : "completed";
      else if (payload.type === "turn_aborted")
        status = payload.error ? "failed" : "interrupted";
    } else if (
      status === "pending" &&
      entry.type === "response_item" &&
      entry.payload.type === "message" &&
      entry.payload.role === "assistant"
    ) {
      // Old rollouts carry no turn events.
      status = "completed";
    }
  }
  return status;
}
