import { createHash } from "node:crypto";
import { claudeInputMessageIds } from "../sdk/providers/claude-delivery.js";
import {
  getMessageContent,
  isConversationEntry,
  type ClaudeSessionEntry,
} from "@yep-anywhere/shared";
import { withoutTrimFacts } from "@yep-anywhere/shared/transcript/trimFacts";
import type { ContentBlock, Message } from "../supervisor/types.js";

function normalizeClaudeQueueOperationContent(content: unknown): string {
  if (content === undefined) {
    return "";
  }

  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((item) => {
      if (typeof item === "string") {
        return item;
      }

      if (!item || typeof item !== "object") {
        return "";
      }

      const type = (item as { type?: unknown }).type;
      if (type === "text") {
        const text = (item as { text?: unknown }).text;
        return typeof text === "string" ? text : "";
      }
      if (type === "image") return "[Image]";
      if (type === "document") return "[Document]";
      if (type === "tool_result") return "[Tool Result]";

      return "";
    })
    .join("\n");
}

type QueueEntry = Extract<ClaudeSessionEntry, { type: "queue-operation" }>;
type QueueRemoval = Extract<QueueEntry, { operation: "remove" }>;

export function claudeQueueCommandUuid(raw: ClaudeSessionEntry) {
  const { commandUuid } = raw as { commandUuid?: unknown };
  return typeof commandUuid === "string" &&
    commandUuid.length > 0 &&
    commandUuid.length <= 128
    ? commandUuid
    : undefined;
}

// Store a fingerprint in the index skeleton so rebuilds can pair queue rows
// without retaining or rereading the original prompts.
export function claudeQueueContentKey(raw: ClaudeSessionEntry): string {
  const { queueContentKey } = raw as { queueContentKey?: string };
  if (queueContentKey !== undefined) return queueContentKey;
  if (raw.type !== "queue-operation" || !("content" in raw)) return "";
  const { content } = raw;
  const richContent =
    Array.isArray(content) &&
    content.some((item) => typeof item === "object" && item?.type !== "text");
  const text = normalizeClaudeQueueOperationContent(content).trim();
  if (!text) return "";
  return createHash("sha256")
    .update(richContent ? "blocks:" : "text:")
    .update(richContent ? JSON.stringify(content) : text)
    .digest("hex");
}

export function takePendingClaudeQueue<T>(
  pending: T[],
  removal: Extract<QueueEntry, { operation: "remove" | "dequeue" }>,
  entryOf: (item: T) => ClaudeSessionEntry,
): T | undefined {
  if (pending.length < 2 || removal.operation === "dequeue")
    return pending.shift();
  const key = claudeQueueContentKey(removal);
  const match = key
    ? pending.findIndex((item) => claudeQueueContentKey(entryOf(item)) === key)
    : -1;
  return match > 0 ? pending.splice(match, 1)[0] : pending.shift();
}

/** `afterId` is the last visible row written before the removal, if known. */
export function stampClaudeQueueDelivery(
  enqueue: ClaudeSessionEntry,
  removal: QueueRemoval,
  afterId?: string,
  deliveredOrder?: number,
): ClaudeSessionEntry {
  const commandUuid = claudeQueueCommandUuid(removal);
  return {
    ...enqueue,
    ...(afterId && { queueDeliveredAfterId: afterId }),
    ...(deliveredOrder !== undefined && {
      queueDeliveredOrder: deliveredOrder,
    }),
    ...(typeof removal.timestamp === "string" && {
      queueDeliveredAt: removal.timestamp,
    }),
    ...(commandUuid && { commandUuid }),
  };
}

export function convertClaudeMessage(
  raw: ClaudeSessionEntry,
  _index: number,
  orphanedToolUses: Set<string>,
): Message {
  if (raw.type === "queue-operation" && raw.operation === "enqueue") {
    const content = normalizeClaudeQueueOperationContent(raw.content).trim();
    const { queueContentKey: _queueContentKey, ...rawAny } = raw as Record<
      string,
      unknown
    >;
    const commandUuid = claudeQueueCommandUuid(raw);

    return {
      ...rawAny,
      inputMessageIds: commandUuid ? [commandUuid] : undefined,
      id: `queue-operation-${_index}-${raw.timestamp}`,
      type: "user",
      role: "user",
      content,
      message: {
        role: "user",
        content,
      },
      deferred: true,
      deferredSource: "queue-operation",
    };
  }

  // Normalize content blocks - pass through all fields but trim facts
  let content: string | ContentBlock[] | undefined;
  const rawContent = getMessageContent(raw);
  if (typeof rawContent === "string") {
    content = rawContent;
  } else if (Array.isArray(rawContent)) {
    // Pass through all fields from each content block
    // Filter out string items (which can appear in user message content)
    content = rawContent
      .filter((block) => typeof block !== "string")
      .map((block) => ({ ...(block as object) })) as ContentBlock[];
  }

  // Build message by spreading all raw fields, then override with normalized values
  // Use type assertion since we're converting to a looser Message type
  const rawAny = raw as Record<string, unknown>;
  const message: Message = {
    ...rawAny,
    inputMessageIds: claudeInputMessageIds(raw),
    // Include normalized content if message had content
    ...(isConversationEntry(raw) && {
      message: {
        ...(raw.message as Record<string, unknown>),
        ...(content !== undefined && { content }),
      },
    }),
    // Ensure type is set
    type: raw.type,
  };

  // Identify orphaned tool_use IDs in this message's content
  if (Array.isArray(content)) {
    const orphanedIds = content
      .filter(
        (b): b is ContentBlock & { id: string } =>
          b.type === "tool_use" &&
          typeof b.id === "string" &&
          orphanedToolUses.has(b.id),
      )
      .map((b) => b.id);

    if (orphanedIds.length > 0) {
      message.orphanedToolUseIds = orphanedIds;
    }
  }

  return withoutTrimFacts(message);
}
