import {
  type CodexEventMsgEntry,
  type CodexResponseItemEntry,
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

interface SavedCompaction {
  id: string;
  turnId?: string;
  named?: boolean;
  closed?: boolean;
}

/** Pairs the entries of one rollout, taken in order, with their saved rows. */
class SavedCopyPairing {
  readonly byStreamedId = new Map<string, string>();
  readonly byStreamedToolId = new Map<string, string>();
  private readonly compactions: SavedCompaction[] = [];
  private readonly openExecCalls = new Map<string, string>();
  private turnId: string | undefined;

  /** `compactionIds`: one saved row per `compacted` record, in order. */
  constructor(private readonly compactionIds: readonly string[]) {}

  take(entry: CodexSessionEntry): void {
    switch (entry.type) {
      case "compacted": {
        const id = this.compactionIds[this.compactions.length];
        if (id) this.compactions.push({ id, turnId: this.turnId });
        return;
      }
      case "response_item":
        this.takeResponseItem(entry.payload);
        return;
      case "turn_context": {
        this.turnId = entry.payload.turn_id ?? this.turnId;
        // A tail read starting at a compaction can learn its turn from a
        // turn_context written before any later task_started.
        const last = this.compactions.at(-1);
        if (last && !last.closed && this.turnId) last.turnId ??= this.turnId;
        return;
      }
      case "event_msg":
        this.takeEvent(entry.payload);
    }
  }

  private takeResponseItem(payload: CodexResponseItemEntry["payload"]): void {
    const callTurn = getCodexResponseItemTurnId(payload);
    if (
      payload.type === "custom_tool_call" &&
      payload.name === "exec" &&
      payload.call_id &&
      callTurn
    ) {
      this.openExecCalls.set(payload.call_id, callTurn);
    } else if (payload.type === "custom_tool_call_output" && payload.call_id) {
      this.openExecCalls.delete(payload.call_id);
    }
  }

  private takeEvent(payload: CodexEventMsgEntry["payload"]): void {
    if (payload.type === "task_started") {
      this.closeLastCompaction();
      this.turnId = payload.turn_id;
    } else if (payload.type === "task_complete") {
      this.closeLastCompaction();
      this.turnId = undefined;
    } else if (payload.type === "item_completed" && payload.turn_id) {
      const item = payload.item as { type?: unknown; id?: unknown } | null;
      if (typeof item?.id !== "string") return;
      if (item.type === "CommandExecution")
        this.pairExecution(item.id, payload.turn_id);
      else if (item.type === "ContextCompaction")
        this.pairCompaction(item.id, payload.turn_id);
    }
  }

  /** A new turn must never retroactively claim an unnamed earlier compaction. */
  private closeLastCompaction(): void {
    const last = this.compactions.at(-1);
    if (last) last.closed = true;
  }

  private pairExecution(itemId: string, turnId: string): void {
    const openInTurn = [...this.openExecCalls]
      .filter(([, callTurn]) => callTurn === turnId)
      .map(([callId]) => callId);
    if (openInTurn.length === 1)
      this.byStreamedToolId.set(itemId, openInTurn[0]!);
  }

  private pairCompaction(itemId: string, turnId: string): void {
    const last = this.compactions.at(-1);
    if (
      last &&
      !last.named &&
      !last.closed &&
      (last.turnId === undefined || last.turnId === turnId)
    ) {
      last.named = true;
      this.byStreamedId.set(`${itemId}-${turnId}`, last.id);
    }
  }

  unnamedCompactionsByTurn(): Map<string, string[]> {
    const byTurn = new Map<string, string[]>();
    for (const { id, turnId, named } of this.compactions)
      if (turnId && !named)
        byTurn.set(turnId, [...(byTurn.get(turnId) ?? []), id]);
    return byTurn;
  }
}

export function codexSavedCopies(
  entries: readonly CodexSessionEntry[],
  messages: readonly Message[],
): CodexSavedCopies {
  const pairing = new SavedCopyPairing(
    messages
      .map(getMessageId)
      .filter((id) => id.startsWith("codex-compacted-")),
  );
  for (const entry of entries) pairing.take(entry);
  return {
    byStreamedId: pairing.byStreamedId,
    byStreamedToolId: pairing.byStreamedToolId,
    compactionsByTurn: pairing.unnamedCompactionsByTurn(),
  };
}
