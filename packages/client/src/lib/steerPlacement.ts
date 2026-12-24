import type { Message } from "../types";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";

/** What a steer's own bubble can still say once it moves to where it landed. */
export interface SteerTiming {
  sentAt: string;
  receivedAt: string;
  /** End of the last assistant text written before the message was sent. */
  hadSeen?: string;
}

interface DeliveredSteer extends Message {
  deferredSource?: unknown;
  queueDeliveredAt?: unknown;
  queueDeliveredAfterId?: unknown;
  steerTiming?: SteerTiming;
}

const HAD_SEEN_CHARS = 280;
const placedMessages = new WeakMap<readonly Message[], Message[]>();
/** One clone per steer, so an unchanged row keeps its rendered identity. */
const movedSteers = new WeakMap<Message, Message>();

function deliveredAt(message: Message): string | undefined {
  const steer = message as DeliveredSteer;
  return steer.deferredSource === "queue-operation" &&
    typeof steer.queueDeliveredAt === "string" &&
    typeof message.timestamp === "string"
    ? steer.queueDeliveredAt
    : undefined;
}

function assistantText(message: Message): string | undefined {
  if (message.type !== "assistant") return;
  const content = message.message?.content ?? message.content;
  if (typeof content === "string") return content.trim() || undefined;
  if (!Array.isArray(content)) return;
  return (
    content
      .map((block) =>
        block.type === "text" && typeof block.text === "string"
          ? block.text
          : "",
      )
      .join("\n")
      .trim() || undefined
  );
}

function textBefore(messages: readonly Message[], index: number) {
  for (let at = index - 1; at >= 0; at--) {
    const text = assistantText(messages[at]!);
    if (!text) continue;
    return text.length > HAD_SEEN_CHARS
      ? `…${text.slice(-HAD_SEEN_CHARS).trimStart()}`
      : text;
  }
  return undefined;
}

/**
 * The row a steer landed after. The provider's own anchor decides; a window
 * without that row falls back to the last row written before the delivery.
 */
function landingIndex(
  messages: readonly Message[],
  index: number,
  received: string,
  indexById: ReadonlyMap<string, number>,
): number {
  const anchor = (messages[index] as DeliveredSteer).queueDeliveredAfterId;
  const anchored =
    typeof anchor === "string" ? indexById.get(anchor) : undefined;
  if (anchored !== undefined) return Math.max(anchored, index);
  const receivedMs = Date.parse(received);
  let landing = index;
  for (let at = index + 1; at < messages.length; at++) {
    const row = messages[at]!;
    // A later steer's own row says when it was sent, not what was happening.
    if (deliveredAt(row)) continue;
    const written = Date.parse(row.timestamp ?? "");
    if (written > receivedMs) break;
    if (Number.isFinite(written)) landing = at;
  }
  return landing;
}

/**
 * Shows each delivered steer where the agent received it, directly above the
 * reply that could first answer it, instead of where it was sent. Steers that
 * landed together keep their send order. Only the view changes: stored order,
 * ids and paging cursors stay as the server gave them.
 */
export function placeSteersWhereReceived(messages: Message[]): Message[] {
  const cached = placedMessages.get(messages);
  if (cached) return cached;
  let indexById: Map<string, number> | undefined;
  const landings = new Map<number, Message[]>();
  const moved = new Set<number>();
  messages.forEach((message, index) => {
    const received = deliveredAt(message);
    if (!received) return;
    indexById ??= new Map(messages.map((row, at) => [getMessageId(row), at]));
    const landing = landingIndex(messages, index, received, indexById);
    // Passing only other steers is no move: nothing the agent wrote lies between.
    let passes = false;
    for (let at = index + 1; at <= landing && !passes; at++)
      passes = !deliveredAt(messages[at]!);
    if (!passes) return;
    let steer = movedSteers.get(message);
    if (!steer) {
      steer = {
        ...message,
        steerTiming: {
          sentAt: message.timestamp!,
          receivedAt: received,
          hadSeen: textBefore(messages, index),
        },
      } as Message;
      movedSteers.set(message, steer);
    }
    moved.add(index);
    const group = landings.get(landing);
    if (group) group.push(steer);
    else landings.set(landing, [steer]);
  });
  const placed = moved.size
    ? messages.flatMap((message, index) => [
        ...(moved.has(index) ? [] : [message]),
        ...(landings.get(index) ?? []),
      ])
    : messages;
  placedMessages.set(messages, placed);
  return placed;
}

export function getSteerTiming(
  sourceMessages: readonly Message[],
): SteerTiming | undefined {
  return (sourceMessages[0] as DeliveredSteer | undefined)?.steerTiming;
}
