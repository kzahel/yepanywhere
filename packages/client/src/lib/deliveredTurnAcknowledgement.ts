import { api } from "../api/client";

type MarkSessionSeen = typeof api.markSessionSeen;

/**
 * Clears one delivered cross-session turn's receipt. The server keeps a
 * receipt it could not match, so a false answer is a failed acknowledgement.
 */
export async function acknowledgeDeliveredTurn(
  sessionId: string,
  messageId: string,
  markSessionSeen: MarkSessionSeen = api.markSessionSeen,
): Promise<void> {
  const seen = await markSessionSeen(
    sessionId,
    undefined,
    messageId,
    messageId,
  );
  if (seen.acknowledged === false) {
    throw new Error(`Delivered turn ${messageId} was not acknowledged`);
  }
}
