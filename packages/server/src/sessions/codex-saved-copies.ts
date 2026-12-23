import {
  type CodexSessionEntry,
  getCodexResponseItemTurnId,
} from "@yep-anywhere/shared";
import {
  getMessageId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";

/**
 * Codex streams a compaction, and each command run from code mode, under an
 * item ID its saved row does not use. The rollout records those item IDs too,
 * so a streamed row pairs with its saved copy by what Codex wrote.
 */
export interface CodexSavedCopies {
  /** Streamed ID to the ID of the saved row that holds it. */
  byStreamedId: ReadonlyMap<string, string>;
  /** Saved compactions whose item ID is missing, in order, by turn. */
  compactionsByTurn: ReadonlyMap<string, readonly string[]>;
}

export function codexSavedCopies(
  entries: readonly CodexSessionEntry[],
  messages: readonly Message[],
): CodexSavedCopies {
  // One such row per `compacted` record, in order.
  const compactionIds = messages
    .map(getMessageId)
    .filter((id) => id.startsWith("codex-compacted-"));
  const byStreamedId = new Map<string, string>();
  const compactions: Array<{ id: string; turnId?: string; named?: boolean }> =
    [];
  const execCalls = new Map<string, string>();
  let turnId: string | undefined;
  for (const entry of entries) {
    if (entry.type === "compacted") {
      const id = compactionIds[compactions.length];
      if (id) compactions.push({ id, turnId });
      continue;
    }
    if (entry.type === "response_item") {
      const { payload } = entry;
      const callTurn = getCodexResponseItemTurnId(payload);
      if (
        payload.type === "custom_tool_call" &&
        payload.name === "exec" &&
        payload.call_id &&
        callTurn
      )
        execCalls.set(callTurn, payload.call_id);
      continue;
    }
    if (entry.type === "turn_context") {
      turnId = entry.payload.turn_id ?? turnId;
    } else if (entry.type === "event_msg") {
      const { payload } = entry;
      if (payload.type === "task_started") turnId = payload.turn_id;
      else if (payload.type === "task_complete") turnId = undefined;
      else if (payload.type === "item_completed" && payload.turn_id) {
        const item = payload.item as { type?: unknown; id?: unknown } | null;
        if (typeof item?.id !== "string") continue;
        const call = execCalls.get(payload.turn_id);
        const compaction = compactions.at(-1);
        if (item.type === "CommandExecution" && call)
          byStreamedId.set(item.id, call);
        else if (
          item.type === "ContextCompaction" &&
          compaction &&
          !compaction.named
        ) {
          compaction.named = true;
          byStreamedId.set(`${item.id}-${payload.turn_id}`, compaction.id);
        }
      }
    }
    // A tail read starts at the compaction, so its turn is named only after it.
    const last = compactions.at(-1);
    if (last && turnId) last.turnId ??= turnId;
  }
  const compactionsByTurn = new Map<string, string[]>();
  for (const { id, turnId: turn, named } of compactions)
    if (turn && !named)
      compactionsByTurn.set(turn, [...(compactionsByTurn.get(turn) ?? []), id]);
  return { byStreamedId, compactionsByTurn };
}
