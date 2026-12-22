import { isYaSessionId } from "@yep-anywhere/shared";
import {
  type DeliveredBySession,
  getMessageIds,
  type Message as TranscriptMessage,
} from "@yep-anywhere/shared/transcript/message";
import type { Principal } from "../auth/principal.js";
import { deliveredUserTurns } from "../metadata/non-human-user-turn.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { Message } from "../supervisor/types.js";

type MessageIdentity = Pick<
  TranscriptMessage,
  "type" | "uuid" | "id" | "inputMessageIds"
>;

const MAX_SENDER_TITLE_LENGTH = 120;

/**
 * A sender's id, project and title can name work outside a limited user's
 * projects, so like creator ids they are operator provenance.
 * See topics/inbox.md#per-turn-sender-link.
 */
function readsDeliveredTurnSenders(principal: Principal): boolean {
  return principal.kind === "superuser";
}

/** Saved metadata and identity only; a sender never costs a transcript read. */
function describeSender(
  sessionId: string,
  service: SessionMetadataService,
): DeliveredBySession {
  const metadata = service.getMetadata(sessionId);
  const projectId =
    metadata?.workingProjectId ??
    (isYaSessionId(sessionId)
      ? service.identities?.resolveYa(sessionId)?.projectId
      : undefined);
  const title =
    metadata?.customTitle ||
    metadata?.initialPrompt
      ?.trim()
      .slice(0, MAX_SENDER_TITLE_LENGTH)
      .replace(/\s+/g, " ");
  return {
    sessionId,
    ...(projectId ? { projectId } : {}),
    ...(title ? { title } : {}),
  };
}

/**
 * Give a session read its cross-session senders, or remove them for a reader
 * who may not see them. Edits `messages` in place, so they must be the
 * response's own copies, never rows a transcript cache shares.
 */
export function projectDeliveredTurnSenders(
  messages: Message[],
  options: {
    sessionId: string;
    service: SessionMetadataService | undefined;
    principal: Principal;
    publicShare: boolean;
  },
): void {
  if (options.publicShare || !readsDeliveredTurnSenders(options.principal))
    redactSenders(messages);
  else attributeSenders(messages, options.sessionId, options.service);
}

function attributeSenders(
  messages: Message[],
  sessionId: string,
  service: SessionMetadataService | undefined,
): void {
  if (!service) return;
  const turns = deliveredUserTurns(service.getMetadata(sessionId));
  if (!turns.length) return;
  const senderIds = new Map(
    turns.map((turn) => [turn.messageId, turn.sourceSessionId]),
  );
  const senders = new Map<string, DeliveredBySession>();
  for (const message of messages) {
    if (message.type !== "user") continue;
    // A combined turn can hold several deliveries; the latest names the sender,
    // as it does for the delivery receipt.
    let senderId: string | undefined;
    const { type, uuid, id, inputMessageIds } = message as MessageIdentity;
    for (const messageId of getMessageIds({ type, uuid, id, inputMessageIds }))
      senderId = senderIds.get(messageId) ?? senderId;
    if (!senderId || senderId === sessionId) continue;
    let sender = senders.get(senderId);
    if (!sender) {
      sender = describeSender(senderId, service);
      senders.set(senderId, sender);
    }
    message.deliveredBySession = sender;
  }
}

/** Live user echoes carry the sender id in their delivery metadata. */
function redactSenders(messages: Message[]): void {
  for (const message of messages) {
    const metadata = message.messageMetadata;
    if (!metadata || typeof metadata !== "object") continue;
    if (!("sourceSessionId" in metadata)) continue;
    const { sourceSessionId: _sender, ...rest } = metadata;
    message.messageMetadata = rest;
  }
}
