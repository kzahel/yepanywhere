import type { DeliveredBySession } from "@yep-anywhere/shared/transcript/message";
import type { Message } from "../types";

function liveSenderId(message: Message): string | undefined {
  const metadata = message.messageMetadata;
  if (!metadata || typeof metadata !== "object") return undefined;
  const { sourceSessionId } = metadata as { sourceSessionId?: unknown };
  return typeof sourceSessionId === "string" && sourceSessionId
    ? sourceSessionId
    : undefined;
}

/**
 * The session that sent this user turn. A session read names it with its
 * project and title; a live echo carries only the sender's id.
 */
export function getDeliveredBySession(
  sourceMessages: readonly Message[],
): DeliveredBySession | undefined {
  for (const message of sourceMessages) {
    if (message.type !== "user") continue;
    if (message.deliveredBySession?.sessionId)
      return message.deliveredBySession;
    const sessionId = liveSenderId(message);
    if (sessionId) return { sessionId };
  }
  return undefined;
}
