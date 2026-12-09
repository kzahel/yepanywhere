import type { NonHumanUserTurn } from "@yep-anywhere/shared";
import type { SessionMetadata } from "./SessionMetadataService.js";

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
