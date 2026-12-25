import type { NonHumanUserTurn } from "@yep-anywhere/shared";
import type { SessionMetadata } from "./session-metadata-types.js";

/** Pending (unacknowledged) non-human user turn stored on session metadata. */
export function pendingNonHumanUserTurn(
  metadata: SessionMetadata | undefined,
): NonHumanUserTurn | undefined {
  const turn = metadata?.nonHumanUserTurn;
  if (!turn || turn.acknowledged) return undefined;
  return {
    messageId: turn.messageId,
    timestamp: turn.timestamp,
    sourceSessionId: turn.sourceSessionId,
  };
}

/**
 * Session row and event field carrying the pending non-human user turn.
 * Explicit null is the wire value for "no pending turn"; an omitted field
 * means unknown, so a caller without metadata storage still reports null.
 */
export function nonHumanUserTurnField(
  service:
    | { getMetadata(sessionId: string): SessionMetadata | undefined }
    | undefined,
  sessionId: string,
): NonHumanUserTurn | null {
  return pendingNonHumanUserTurn(service?.getMetadata(sessionId)) ?? null;
}

/** Cross-session senders kept per session; the oldest are dropped first. */
export const MAX_DELIVERED_USER_TURNS = 200;

/**
 * Recorded cross-session turns, oldest first. A receipt saved before this
 * history existed supplies its own turn. Its message id can differ from the
 * recorded one once that turn's durable id is known, so the same sender and
 * timestamp also identify it.
 */
export function deliveredUserTurns(
  metadata: SessionMetadata | undefined,
): readonly NonHumanUserTurn[] {
  const recorded = metadata?.deliveredUserTurns ?? [];
  const receipt = metadata?.nonHumanUserTurn;
  if (
    !receipt ||
    recorded.some(
      (turn) =>
        turn.messageId === receipt.messageId ||
        (turn.timestamp === receipt.timestamp &&
          turn.sourceSessionId === receipt.sourceSessionId),
    )
  )
    return recorded;
  const { messageId, timestamp, sourceSessionId } = receipt;
  return [...recorded, { messageId, timestamp, sourceSessionId }];
}

/**
 * Metadata after a delivered turn: the sender joins the history, and the turn
 * becomes the pending receipt unless it is a replay or older than the current
 * one. Returns the input object when nothing changed.
 */
export function withRecordedUserTurn(
  metadata: SessionMetadata,
  turn: NonHumanUserTurn,
): SessionMetadata {
  const previous = metadata.nonHumanUserTurn;
  const raisesReceipt =
    previous?.messageId !== turn.messageId &&
    (!previous || Date.parse(turn.timestamp) >= Date.parse(previous.timestamp));
  const history = deliveredUserTurns(metadata);
  const isRecorded = history.some(
    ({ messageId }) => messageId === turn.messageId,
  );
  if (!raisesReceipt && isRecorded) return metadata;
  return {
    ...metadata,
    deliveredUserTurns: (isRecorded
      ? [...history]
      : [...history, { ...turn }]
    ).slice(-MAX_DELIVERED_USER_TURNS),
    ...(raisesReceipt ? { nonHumanUserTurn: { ...turn } } : {}),
  };
}

/**
 * Metadata after a provider confirmed a turn's durable message id. The history
 * entry always moves to that id; the receipt moves only while it is pending, so
 * an acknowledgement keeps matching replays of the id it acknowledged. Returns
 * the input object when nothing changed.
 */
export function withResolvedUserTurnId(
  metadata: SessionMetadata,
  inputMessageId: string,
  durableMessageId: string,
): SessionMetadata {
  if (inputMessageId === durableMessageId) return metadata;
  const history = deliveredUserTurns(metadata);
  if (!history.some(({ messageId }) => messageId === inputMessageId))
    return metadata;
  const receipt = metadata.nonHumanUserTurn;
  return {
    ...metadata,
    deliveredUserTurns: history
      .filter(({ messageId }) => messageId !== durableMessageId)
      .map((turn) =>
        turn.messageId === inputMessageId
          ? { ...turn, messageId: durableMessageId }
          : turn,
      ),
    ...(receipt && !receipt.acknowledged && receipt.messageId === inputMessageId
      ? { nonHumanUserTurn: { ...receipt, messageId: durableMessageId } }
      : {}),
  };
}
