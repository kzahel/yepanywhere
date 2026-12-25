import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import type { Process } from "../supervisor/Process.js";
import type { Message } from "../supervisor/types.js";
import { messageId } from "./session-message-id.js";

/** Why a same-session rewind did not happen, as its routes answer it. */
export type RewindFailure = {
  ok: false;
  error: string;
  status: 400 | 404 | 409;
};

/**
 * Refuse a rewind while another writer, a running turn or a queued message
 * would race it (topics/session-rewind.md).
 */
export function rewindActivityRefusal(
  process: Process | undefined,
  isExternal: boolean,
): RewindFailure | undefined {
  if (isExternal) {
    return {
      ok: false,
      error: "The session is being written by another process",
      status: 409,
    };
  }
  if (
    process &&
    (process.state.type === "in-turn" || process.state.type === "waiting-input")
  ) {
    return {
      ok: false,
      error:
        "Rewind is available after the current response completes. Nothing was changed.",
      status: 409,
    };
  }
  if (process && process.getDeferredQueueSummary().length > 0) {
    return {
      ok: false,
      error:
        "Cancel or deliver the queued messages before rewinding. Nothing was changed.",
      status: 409,
    };
  }
  return undefined;
}

/** What a rewind to `messages[cutIndex]` drops from the live conversation. */
export function rowsDroppedByRewind(
  messages: readonly Message[],
  cutIndex: number,
): {
  /** Whether any addressable row follows the cut. */
  hasTail: boolean;
  droppedTurnCount: number;
  droppedFromMessageId: string | undefined;
  droppedPromptIds: string[];
} {
  let droppedTurnCount = 0;
  let droppedFromMessageId: string | undefined;
  const droppedPromptIds: string[] = [];
  for (let index = cutIndex + 1; index < messages.length; index++) {
    const message = messages[index];
    if (!message || message.rewoundGroupId) continue;
    if (isRealUserTurn(message)) {
      droppedTurnCount += 1;
      const id = messageId(message);
      if (id) {
        droppedFromMessageId ??= id;
        droppedPromptIds.push(id);
      }
    }
  }
  const hasTail = messages
    .slice(cutIndex + 1)
    .some((message) => !message.rewoundGroupId && Boolean(messageId(message)));
  return { hasTail, droppedTurnCount, droppedFromMessageId, droppedPromptIds };
}
