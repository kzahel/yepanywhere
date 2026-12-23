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
  /** Streamed compaction ID to the ID of the saved row that holds it. */
  byStreamedId: ReadonlyMap<string, string>;
  /** Unambiguous streamed CommandExecution item ID to its saved exec call_id. */
  byStreamedToolId: ReadonlyMap<string, string>;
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
  const byStreamedToolId = new Map<string, string>();
  const compactions: Array<{
    id: string;
    turnId?: string;
    named?: boolean;
    closed?: boolean;
  }> = [];
  const openExecCalls = new Map<string, string>();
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
      ) {
        openExecCalls.set(payload.call_id, callTurn);
      } else if (
        payload.type === "custom_tool_call_output" &&
        payload.call_id
      ) {
        openExecCalls.delete(payload.call_id);
      }
      continue;
    }
    if (entry.type === "turn_context") {
      turnId = entry.payload.turn_id ?? turnId;
      // A tail read starting at a compaction can learn its turn from a
      // turn_context written before any later task_started.
      const last = compactions.at(-1);
      if (last && !last.closed && turnId) last.turnId ??= turnId;
    } else if (entry.type === "event_msg") {
      const { payload } = entry;
      if (payload.type === "task_started") {
        // A new turn must never retroactively claim an unnamed earlier compaction.
        const last = compactions.at(-1);
        if (last) last.closed = true;
        turnId = payload.turn_id;
      } else if (payload.type === "task_complete") {
        const last = compactions.at(-1);
        if (last) last.closed = true;
        turnId = undefined;
      } else if (payload.type === "item_completed" && payload.turn_id) {
        const item = payload.item as { type?: unknown; id?: unknown } | null;
        if (typeof item?.id !== "string") continue;
        if (item.type === "CommandExecution") {
          const openInTurn = [...openExecCalls]
            .filter(([, callTurn]) => callTurn === payload.turn_id)
            .map(([callId]) => callId);
          if (openInTurn.length === 1)
            byStreamedToolId.set(item.id, openInTurn[0]!);
        } else if (item.type === "ContextCompaction") {
          const compaction = compactions.at(-1);
          if (
            compaction &&
            !compaction.named &&
            !compaction.closed &&
            (compaction.turnId === undefined ||
              compaction.turnId === payload.turn_id)
          ) {
            compaction.named = true;
            byStreamedId.set(`${item.id}-${payload.turn_id}`, compaction.id);
          }
        }
      }
    }
  }
  const compactionsByTurn = new Map<string, string[]>();
  for (const { id, turnId: turn, named } of compactions)
    if (turn && !named)
      compactionsByTurn.set(turn, [...(compactionsByTurn.get(turn) ?? []), id]);
  return { byStreamedId, byStreamedToolId, compactionsByTurn };
}
