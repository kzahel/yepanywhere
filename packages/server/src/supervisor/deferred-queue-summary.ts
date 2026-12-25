import type { SessionQueuedMessageSummary } from "@yep-anywhere/shared";
import type { DeferredQueueEntry } from "./deferred-queue-entries.js";

/**
 * One queued message as clients see it. `cancellable` applies to a compaction
 * entry: it is false once that compaction has been handed to the provider.
 */
export function summarizeDeferredEntry(
  entry: DeferredQueueEntry,
  cancellable: boolean,
): SessionQueuedMessageSummary {
  const attachmentCount =
    (entry.message.attachments?.length ?? 0) +
    (entry.message.images?.length ?? 0) +
    (entry.message.documents?.length ?? 0);

  return {
    ...(entry.compact
      ? {
          operation: "compact" as const,
          cancellable,
          ...(entry.compact.state !== "pending"
            ? {
                compactionGate: {
                  state: entry.compact.state,
                  ...(entry.compact.reason
                    ? { reason: entry.compact.reason }
                    : {}),
                },
              }
            : {}),
        }
      : {}),
    ...(entry.persistedQueueId
      ? {
          id: entry.persistedQueueId,
          kind: "patient" as const,
          status: "queued" as const,
        }
      : {}),
    tempId: entry.message.tempId,
    content: entry.message.text,
    timestamp: entry.timestamp,
    ...(entry.message.metadata ? { metadata: entry.message.metadata } : {}),
    ...(entry.message.attachments?.length
      ? { attachments: entry.message.attachments }
      : {}),
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
    ...(entry.compactionGate?.state === "compacting" ||
    entry.compactionGate?.state === "failed"
      ? {
          compactionGate: {
            state: entry.compactionGate.state,
            ...(entry.compactionGate.reason
              ? { reason: entry.compactionGate.reason }
              : {}),
          },
        }
      : {}),
  };
}
