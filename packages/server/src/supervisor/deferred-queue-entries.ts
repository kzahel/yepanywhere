import {
  isClaudeProviderName,
  clampPatientPatienceSeconds,
  DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS,
  type ProviderName,
  stripPatientQueuePrefix,
} from "@yep-anywhere/shared";
import type { UserMessage } from "../sdk/types.js";

function isClaudeSdkProvider(provider: ProviderName): boolean {
  return isClaudeProviderName(provider);
}

export type DeferredQueueEntry = {
  message: UserMessage;
  timestamp: string;
  compact?: {
    state: "pending" | "compacting" | "failed" | "unconfirmed";
    reason?: string;
  };
  /**
   * Needle of the assistant output the composer had last seen, captured
   * at enqueue (composition context is a queue-time fact, unlike elapsed
   * staleness which only exists at delivery). Quoted in the delivered
   * `(Ns ago, had seen: "…")` anchor when compose anchors are on.
   */
  lastSeenHead?: string;
  /** Epoch ms before which input that a provider worker refused is not steered. */
  steerRetryAt?: number;
  /**
   * Set once a person chose to steer this entry now: which entries that steer
   * holds, and the message as it was queued, should the steer be taken back.
   */
  userSteer?: { id: number; queuedAs: UserMessage };
  persistedQueueId?: string;
  /**
   * Compact-first gate of a patient entry carrying a threshold. `pending`
   * holds the entry until the Supervisor evaluates usage at its delivery
   * boundary; only `cleared` (or no gate) lets it deliver.
   */
  compactionGate?: {
    state: "pending" | "compacting" | "failed" | "cleared";
    reason?: string;
  };
};

/** Whether the user chose durable patient queue intent for this entry. */
export function hasPatientQueueIntent(
  entry: Pick<DeferredQueueEntry, "message">,
): boolean {
  return entry.message.metadata?.deliveryIntent === "patient";
}

/** Providers with native background retention use the verified-idle gate. */
export function usesPatientDeliveryPath(
  entry: Pick<DeferredQueueEntry, "message">,
  provider: ProviderName,
): boolean {
  return (
    hasPatientQueueIntent(entry) &&
    (isClaudeSdkProvider(provider) || provider === "antigravity")
  );
}

/**
 * Whether an entry goes to the provider at an ordinary turn end. Patient input
 * never does while the provider still retains work, on any provider: it waits
 * for the release, which delivers it at once unless its provider also uses the
 * verified-idle gate.
 */
export function deliversAtTurnEnd(
  entry: Pick<DeferredQueueEntry, "message">,
  provider: ProviderName,
  retained: boolean,
): boolean {
  return (
    !hasPatientQueueIntent(entry) ||
    (!retained && !usesPatientDeliveryPath(entry, provider))
  );
}

export function compactionGateFor(
  message: UserMessage,
): DeferredQueueEntry["compactionGate"] {
  return message.metadata?.deliveryIntent === "patient" &&
    message.metadata.compactAboveContextPercent !== undefined
    ? { state: "pending" }
    : undefined;
}

export function isCompactionGateOpen(entry: DeferredQueueEntry): boolean {
  return !entry.compactionGate || entry.compactionGate.state === "cleared";
}

/**
 * Drop every patient entry from the first one whose compaction gate is still
 * closed, so later patient thoughts never overtake a held topic shift.
 * Regular deferred entries keep passing patient ones, as they always have.
 */
export function withoutCompactionHeldPatientTail(
  entries: DeferredQueueEntry[],
): {
  deliverable: DeferredQueueEntry[];
  held: DeferredQueueEntry | null;
} {
  const heldIndex = entries.findIndex(
    (entry) => hasPatientQueueIntent(entry) && !isCompactionGateOpen(entry),
  );
  if (heldIndex === -1) return { deliverable: entries, held: null };
  return {
    deliverable: entries.filter(
      (entry, index) => index < heldIndex || !hasPatientQueueIntent(entry),
    ),
    held: entries[heldIndex]!,
  };
}

/** Quiet milliseconds this patient entry waits for after verified idle. */
export function patientPatienceMsForEntry(entry: DeferredQueueEntry): number {
  const patienceSeconds =
    clampPatientPatienceSeconds(entry.message.metadata?.patienceSeconds) ??
    DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS;
  return patienceSeconds * 1000;
}

/** Epoch ms from which this entry is steered in, or null without a deadline. */
export function deliveryDeadlineMs(
  entry: Pick<DeferredQueueEntry, "message">,
): number | null {
  const deadline = Date.parse(entry.message.metadata?.deliveryDeadlineAt ?? "");
  return Number.isFinite(deadline) ? deadline : null;
}

/**
 * A queued message rewritten for the steering lane with its exact text, for
 * input whose sender asked for that lane rather than a user overriding a wait.
 */
function toSteeredMessage(message: UserMessage): UserMessage {
  const {
    patienceSeconds: _patience,
    deliveryDeadlineAt: _deadline,
    ...metadata
  } = message.metadata ?? {};
  return { ...message, metadata: { ...metadata, deliveryIntent: "steer" } };
}

/**
 * What an entry says when it is steered. A person who steers patient input now
 * overrides its wait, so one recognized "when done" prefix no longer applies.
 */
export function steeredMessageOf(entry: DeferredQueueEntry): UserMessage {
  const message = toSteeredMessage(entry.message);
  return entry.userSteer && hasPatientQueueIntent(entry)
    ? { ...message, text: stripPatientQueuePrefix(message.text) }
    : message;
}
