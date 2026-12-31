import type { DeliveredBySession, Message } from "./message.js";

export type PromptSender = DeliveredBySession | { memberKey: string };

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
): PromptSender | undefined {
  for (const message of sourceMessages) {
    if (message.type !== "user") continue;
    if (message.deliveredBy?.memberKey) return message.deliveredBy;
    if (message.deliveredBySession?.sessionId)
      return message.deliveredBySession;
    const sessionId = liveSenderId(message);
    if (sessionId) return { sessionId };
  }
  return undefined;
}

/**
 * Who a user turn speaks for. The `user` ages questions and answers blocking
 * ones. A `peer`, such as this session's boss, only answers what it quotes.
 * Nobody speaks in an automatic one. `delivered` says that a record kept
 * beside the transcript names another session as the sender.
 */
export function turnSpeaker(
  sourceMessages: readonly Message[],
  delivered = false,
): "user" | "peer" | undefined {
  const meta = sourceMessages[0]?.messageMetadata;
  const { origin, hidden } =
    meta && typeof meta === "object"
      ? (meta as { origin?: unknown; hidden?: unknown })
      : {};
  if (origin === "automation" || hidden === true) return undefined;
  return delivered ||
    origin === "coordination" ||
    getDeliveredBySession(sourceMessages)
    ? "peer"
    : "user";
}
