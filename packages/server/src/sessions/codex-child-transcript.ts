import type { AgentStatus, CodexSessionEntry } from "@yep-anywhere/shared";

/** The child facts its own native rollout header records. */
export interface CodexChildHeader {
  id: string;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  /** Codex's `subagent_history_start_ordinal`: the child's first own record. */
  historyStartOrdinal?: number;
}

/**
 * The task name the parent chose (the last segment of `agent_path`), else
 * Codex's random nickname, else the role.
 */
export function codexChildName(
  child: Omit<CodexChildHeader, "id">,
): string | undefined {
  const task = child.agentPath?.split("/").filter(Boolean).at(-1);
  return task || child.agentNickname || child.agentRole || undefined;
}

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function entryTurnId(entry: CodexSessionEntry): string | undefined {
  if (entry.type !== "event_msg" && entry.type !== "turn_context")
    return undefined;
  const turnId = (entry.payload as { turn_id?: unknown }).turn_id;
  return typeof turnId === "string" && UUID_V7.test(turnId)
    ? turnId.toLowerCase()
    : undefined;
}

/** Index of the child's first own record, or 0 when it cannot be proven. */
function ownHistoryStart(
  entries: readonly CodexSessionEntry[],
  child: CodexChildHeader,
): number {
  const start = child.historyStartOrdinal;
  if (start !== undefined) {
    const ordered = entries.every(
      (entry, index) =>
        entry.ordinal !== undefined &&
        (index === 0 || entry.ordinal > entries[index - 1]!.ordinal!),
    );
    if (!ordered) return 0;
    const index = entries.findIndex((entry) => entry.ordinal! >= start);
    return index === -1 ? entries.length : index;
  }

  // Codex versions without that field: a fork repeats its parent's header.
  // Ids are UUIDv7, so a turn older than the child belongs to its parent.
  if (
    !UUID_V7.test(child.id) ||
    !entries.some(
      (entry, index) =>
        index > 0 &&
        entry.type === "session_meta" &&
        entry.payload.id !== child.id,
    )
  )
    return 0;
  const childId = child.id.toLowerCase();
  let ownStart = 0;
  for (const [index, entry] of entries.entries()) {
    const turnId = entryTurnId(entry);
    if (!turnId) continue;
    if (turnId >= childId) break;
    ownStart = index + 1;
  }
  return ownStart;
}

/**
 * A child's rollout without the parent history a fork copies in front of it.
 * The leading header stays. Everything stays when the boundary is unproven.
 */
export function ownCodexChildEntries(
  entries: CodexSessionEntry[],
  child: CodexChildHeader,
): CodexSessionEntry[] {
  const start = ownHistoryStart(entries, child);
  if (start === 0) return entries;
  return entries.filter(
    (entry, index) =>
      index >= start || (index === 0 && entry.type === "session_meta"),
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
