import type { SessionQueuedMessageSummary } from "@yep-anywhere/shared";
import type { Process } from "../supervisor/Process.js";
import type { ApiSessionBusyness } from "./selection-contracts.js";

type ObservedProcess = Pick<
  Process,
  | "canSteer"
  | "getDeferredQueueSummary"
  | "getProviderRetentionSnapshot"
  | "turnStartedAt"
>;

function isBlockedCompaction(entry: SessionQueuedMessageSummary): boolean {
  const state = entry.compactionGate?.state;
  return state === "failed" || state === "unconfirmed";
}

/**
 * How soon a live session can take queued input, from memory alone, so that a
 * supervisor can poll it for every session it lists.
 */
export function sessionBusyness(
  process: ObservedProcess,
  now = Date.now(),
): { queuedInputs: number; busyness: ApiSessionBusyness } {
  const queue = process.getDeferredQueueSummary();
  const compactionBlocked = queue.some(isBlockedCompaction);
  const queuedByDelivery = { deferred: 0, patient: 0, steer: 0 };
  let oldestQueuedAt: string | null = null;
  for (const entry of queue) {
    if (entry.kind === "ya-command") continue;
    const intent = entry.metadata?.deliveryIntent ?? "deferred";
    queuedByDelivery[intent === "direct" ? "steer" : intent]++;
    const queuedAt = entry.metadata?.serverReceivedAt ?? entry.timestamp;
    if (
      oldestQueuedAt === null ||
      Date.parse(queuedAt) < Date.parse(oldestQueuedAt)
    )
      oldestQueuedAt = queuedAt;
  }
  const { turnStartedAt } = process;
  return {
    // Counts what will be delivered without anyone acting, for callers that
    // wait on it; a blocked compaction delivers nothing.
    queuedInputs: compactionBlocked
      ? 0
      : queue.filter((entry) => entry.status !== "paused-after-restart").length,
    busyness: {
      turnStartedAt: turnStartedAt?.toISOString() ?? null,
      inTurnDurationMs: turnStartedAt
        ? Math.max(0, now - turnStartedAt.getTime())
        : null,
      steerable: process.canSteer,
      queuedByDelivery,
      oldestQueuedAt,
      compactionBlocked,
      providerRetainingWork: process.getProviderRetentionSnapshot().retained,
    },
  };
}
