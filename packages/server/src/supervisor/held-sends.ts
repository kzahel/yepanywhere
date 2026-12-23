import type { UserMessage } from "../sdk/types.js";
import type { DeferredQueueEntry } from "./deferred-queue-entries.js";

/**
 * A Send (steer or direct) keeps its intent when a compaction makes it wait
 * in the deferred queue. Sends reach the agent in the order sent: a later one
 * never passes a waiting one, and adjacent ones are released together.
 * An effort modifier owns a whole turn, so it queues as ordinary input.
 */
export function isSend(message: UserMessage): boolean {
  const intent = message.metadata?.deliveryIntent;
  return (
    (intent === "steer" || intent === "direct") &&
    !message.queuedCompact &&
    !message.metadata?.turnEffort
  );
}

/** Whether this Send must wait behind Sends already waiting. */
export function waitsBehindHeldSends(
  message: UserMessage,
  queue: readonly DeferredQueueEntry[],
): boolean {
  return isSend(message) && queue.some((entry) => isSend(entry.message));
}

/** The queue without the Sends that a compaction ahead of them still holds. */
export function withoutSendsBehindCompaction(
  queue: readonly DeferredQueueEntry[],
): DeferredQueueEntry[] {
  const compactIndex = queue.findIndex((entry) => entry.compact);
  return queue.filter(
    (entry, index) =>
      compactIndex === -1 || index < compactIndex || !isSend(entry.message),
  );
}

/** The waiting Sends that lead the queue, which one boundary releases. */
export function leadingSends(
  deliverable: readonly DeferredQueueEntry[],
): DeferredQueueEntry[] {
  const end = deliverable.findIndex((entry) => !isSend(entry.message));
  return deliverable.slice(0, end === -1 ? undefined : end);
}
