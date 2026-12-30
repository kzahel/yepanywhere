import type { UserMessage } from "../sdk/types.js";
import { sameSender } from "./deferred-delivery-groups.js";
import {
  type DeferredQueueEntry,
  deliveryDeadlineMs,
  hasPatientQueueIntent,
  isCompactionGateOpen,
} from "./deferred-queue-entries.js";
import { isOrderedSend } from "./held-sends.js";

/** Lets a turn that has just begun become steerable, and bounds re-checks. */
const MIN_CHECK_DELAY_MS = 250;
/** Longest delay a timer can hold; a later deadline is checked again then. */
const MAX_CHECK_DELAY_MS = 24 * 60 * 60 * 1000;
/** Wait before steering again input that a provider worker refused. */
const REFUSED_RETRY_MS = 30_000;

/** Whether an entry must begin a turn of its own, so it cannot be steered. */
function needsOwnTurn(entry: DeferredQueueEntry): boolean {
  return (
    !!entry.compact ||
    !isCompactionGateOpen(entry) ||
    !!entry.message.metadata?.turnEffort
  );
}

/**
 * A sender's queued input that must reach the agent before `message`, in queue
 * order. Null when `message` has to wait instead: behind a queued compaction
 * that is its sender's own or runs at the next turn end, or behind input of its
 * sender that cannot be steered.
 */
export function earlierFromSender(
  message: UserMessage,
  ahead: readonly DeferredQueueEntry[],
): DeferredQueueEntry[] | null {
  const own = ahead.filter((entry) => sameSender(entry.message, message));
  const waits =
    own.some(needsOwnTurn) ||
    ahead.some((entry) => entry.compact && !hasPatientQueueIntent(entry));
  return waits ? null : own;
}

/**
 * Every entry whose deadline has passed, with its sender's earlier entries, in
 * queue order. Entries that must wait for a turn boundary are left out.
 */
export function entriesDueForSteering(
  entries: readonly DeferredQueueEntry[],
  now: number,
): DeferredQueueEntry[] {
  const due = new Set<DeferredQueueEntry>();
  for (const [index, entry] of entries.entries()) {
    const deadline = deliveryDeadlineMs(entry);
    if (deadline === null || deadline > now || needsOwnTurn(entry)) continue;
    const earlier = earlierFromSender(entry.message, entries.slice(0, index));
    for (const member of earlier ? [...earlier, entry] : []) due.add(member);
  }
  return entries.filter((entry) => due.has(entry));
}

/** Input that a Send of its sender takes along, so that neither passes. */
export function takenAlongBySends(
  entries: readonly DeferredQueueEntry[],
): Set<DeferredQueueEntry> {
  return new Set(
    entries.flatMap((entry, index) =>
      isOrderedSend(entry.message)
        ? (earlierFromSender(entry.message, entries.slice(0, index)) ?? [])
        : [],
    ),
  );
}

export function withDeadline(message: UserMessage, at: number): UserMessage {
  return {
    ...message,
    metadata: {
      ...message.metadata,
      deliveryDeadlineAt: new Date(at).toISOString(),
    },
  };
}

/** A refused entry's deadline moves on, so refusals cannot repeat in a loop. */
export function postponeDeadline(
  entry: DeferredQueueEntry,
  now: number,
): DeferredQueueEntry {
  const deadline = deliveryDeadlineMs(entry);
  if (deadline === null || deadline > now + REFUSED_RETRY_MS) return entry;
  return {
    ...entry,
    message: withDeadline(entry.message, now + REFUSED_RETRY_MS),
  };
}

/**
 * One timer for the earliest delivery deadline in a process's queue. The owner
 * re-plans it on every queue and state change and clears it outside a turn.
 */
export class DeliveryDeadlineTimer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checkAt = Infinity;

  constructor(private readonly onDue: () => void) {}

  /**
   * Plan the next check. `after` leaves out deadlines already acted on, which
   * only a later queue or state change can make deliverable. A sooner check
   * already planned stands, so frequent changes cannot keep putting it off.
   */
  plan(entries: readonly DeferredQueueEntry[], after = -Infinity): void {
    const deadlines = entries
      .map(deliveryDeadlineMs)
      .filter((ms): ms is number => ms !== null && ms > after);
    if (deadlines.length === 0) {
      this.clear();
      return;
    }
    const now = Date.now();
    const delay = Math.min(
      Math.max(Math.min(...deadlines) - now, MIN_CHECK_DELAY_MS),
      MAX_CHECK_DELAY_MS,
    );
    if (this.checkAt <= now + delay) return;
    this.clear();
    this.checkAt = now + delay;
    this.timer = setTimeout(() => {
      this.clear();
      this.onDue();
    }, delay);
    this.timer.unref();
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.checkAt = Infinity;
  }
}
