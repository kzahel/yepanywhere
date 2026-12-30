import {
  type ComposerSteerTakes,
  stripPatientQueuePrefix,
} from "@yep-anywhere/shared";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import {
  type DeferredQueueEntry,
  hasPatientQueueIntent,
} from "./deferred-queue-entries.js";
import { needsOwnTurn, withDeadline } from "./delivery-deadlines.js";

/** A person's Steer from the composer. A v0 steer keeps to its own sender. */
export function isComposerSteer(message: UserMessage): boolean {
  return (
    message.metadata?.deliveryIntent === "steer" &&
    message.metadata.origin === "user" &&
    message.automaticSource === undefined
  );
}

/**
 * The queued entries a composer Steer takes with it, from any sender. Entries
 * behind one that needs a turn of its own stay, so that none of them passes it;
 * regular input may pass held patient input, as it does at a turn's end.
 */
export function queuedForComposerSteer(
  entries: readonly DeferredQueueEntry[],
  takes: ComposerSteerTakes,
): DeferredQueueEntry[] {
  if (takes === "none") return [];
  const taken: DeferredQueueEntry[] = [];
  let patientStays = takes === "regular";
  for (const entry of entries) {
    if (hasPatientQueueIntent(entry)) {
      patientStays ||= needsOwnTurn(entry);
      if (!patientStays) taken.push(entry);
    } else if (needsOwnTurn(entry)) break;
    else taken.push(entry);
  }
  return taken;
}

let steers = 0;

/**
 * Mark entries to steer now, as one turn or each by itself. They are due at
 * once, and what cannot go yet follows as soon as it can, in order. An entry that
 * names no permission mode runs under the standing one. Steering patient input
 * overrides its wait, so one recognized "when done" prefix no longer applies.
 */
export function markSteered(
  entries: readonly DeferredQueueEntry[],
  standingMode: PermissionMode,
  combine: boolean,
): void {
  steers++;
  const now = Date.now();
  for (const entry of entries) {
    entry.userSteer = {
      id: combine ? steers : ++steers,
      queuedAs: entry.userSteer?.queuedAs ?? entry.message,
    };
    const { text } = entry.message;
    entry.message = {
      ...withDeadline(entry.message, now),
      text: hasPatientQueueIntent(entry) ? stripPatientQueuePrefix(text) : text,
      mode: entry.message.mode ?? standingMode,
    };
    entry.steerRetryAt = undefined;
  }
}

/** Let an entry wait again as it was queued. */
export function forgetUserSteer(entry: DeferredQueueEntry): void {
  if (!entry.userSteer) return;
  entry.message = entry.userSteer.queuedAs;
  entry.userSteer = undefined;
  entry.steerRetryAt = undefined;
}
