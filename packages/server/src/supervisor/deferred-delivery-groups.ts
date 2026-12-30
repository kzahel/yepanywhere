import { parseSlashCommandSubmission } from "../sdk/slashCommandEmulation.js";
import type { UserMessage } from "../sdk/types.js";
import type { DeferredQueueEntry } from "./deferred-queue-entries.js";
import type { DeferredDeliverySettings } from "./deferredDeliverySettings.js";
import { composeTimeAnchors } from "./composeTimeAnchor.js";

/** A delivered turn has one sender and one set of visibility metadata. */
export function sameSender(a: UserMessage, b: UserMessage): boolean {
  return (
    a.metadata?.sourceSessionId === b.metadata?.sourceSessionId &&
    a.metadata?.sentByUser === b.metadata?.sentByUser &&
    (a.metadata?.origin ?? "user") === (b.metadata?.origin ?? "user") &&
    !!a.metadata?.hidden === !!b.metadata?.hidden &&
    a.automaticSource === b.automaticSource
  );
}

export function senderGroups<T extends DeferredQueueEntry | UserMessage>(
  entries: T[],
): T[][] {
  const message = (entry: DeferredQueueEntry | UserMessage) =>
    "message" in entry ? entry.message : entry;
  const groups: T[][] = [];
  for (const entry of entries) {
    const last = groups.at(-1);
    if (last && sameSender(message(last[0]!), message(entry))) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

/**
 * Whether two messages of one user steer can be one turn. Sessions and the user
 * can share it. A limited user's words stay apart from another person's, a turn
 * has one permission mode, and a provider command works only at a turn's start.
 */
function canShareSteer(a: UserMessage, b: UserMessage): boolean {
  return (
    a.metadata?.sentByUser === b.metadata?.sentByUser &&
    !!a.metadata?.hidden === !!b.metadata?.hidden &&
    a.automaticSource === b.automaticSource &&
    a.mode === b.mode &&
    !parseSlashCommandSubmission(a.text) &&
    !parseSlashCommandSubmission(b.text)
  );
}

/** The leading entries of one user steer that go as one turn. */
function leadingUserSteer(
  entries: readonly DeferredQueueEntry[],
): DeferredQueueEntry[] {
  const first = entries[0];
  if (!first?.userSteer) return [];
  const end = entries.findIndex(
    ({ userSteer, message }, index) =>
      index > 0 &&
      (userSteer?.id !== first.userSteer?.id ||
        !canShareSteer(entries[index - 1]!.message, message)),
  );
  return entries.slice(0, end === -1 ? undefined : end);
}

type JoinSettings = Pick<
  DeferredDeliverySettings,
  "joinWindowSeconds" | "combineSteered"
>;

/**
 * Leading run of entries whose consecutive compose times are within the
 * join window. With the default window of 0 the group is always a single
 * entry, so queued turns deliver one per boundary. A sender or mode change
 * starts a new group; otherwise a large window approximates "always join".
 * What a person steered together is one group whatever the window, or one
 * group each when steered messages are not combined.
 */
export function leadingJoinGroup(
  entries: DeferredQueueEntry[],
  delivery: JoinSettings,
): DeferredQueueEntry[] {
  const steered = leadingUserSteer(entries);
  if (steered.length > 0)
    return delivery.combineSteered ? steered : steered.slice(0, 1);
  const group = [entries[0]!];
  const windowMs = delivery.joinWindowSeconds * 1000;
  // 0 means never join, even for sends composed in the same millisecond.
  if (windowMs <= 0 || entries[0]!.message.metadata?.turnEffort) return group;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i]!.message.metadata?.turnEffort) break;
    if (entries[i]!.userSteer) break;
    if (!sameSender(entries[0]!.message, entries[i]!.message)) break;
    if (entries[i]!.message.mode !== entries[0]!.message.mode) break;
    const gapMs =
      composedAtMsForEntry(entries[i]!) - composedAtMsForEntry(entries[i - 1]!);
    // NaN gaps (unparseable timestamps) compare false and end the group.
    if (!(gapMs <= windowMs)) break;
    group.push(entries[i]!);
  }
  return group;
}

/** Every turn `entries` make under these settings, in order. */
export function joinGroups(
  entries: DeferredQueueEntry[],
  delivery: JoinSettings,
): DeferredQueueEntry[][] {
  const groups: DeferredQueueEntry[][] = [];
  for (let next = 0; next < entries.length; next += groups.at(-1)!.length)
    groups.push(leadingJoinGroup(entries.slice(next), delivery));
  return groups;
}

/**
 * Server-clock epoch ms a deferred message was composed/queued. Prefers the
 * route-stamped `serverReceivedAt` and falls back to the queue-entry
 * timestamp — both server clock, so the delta against delivery time (now) has
 * no skew.
 */
function composedAtMsForEntry(entry: DeferredQueueEntry): number {
  const serverReceivedAt = entry.message.metadata?.serverReceivedAt;
  const fromMetadata = serverReceivedAt ? Date.parse(serverReceivedAt) : NaN;
  if (Number.isFinite(fromMetadata)) return fromMetadata;
  return Date.parse(entry.timestamp);
}

/**
 * Compose-time anchor string per deferred entry, computed at delivery (now).
 * Parallel to `entries`; each element is the `(Ns ago)` / `(Ms later)` prefix
 * or null when below threshold — or always null when anchors are off
 * (the default; YEP_COMPOSE_ANCHORS=1 opts in). See
 * topics/compose-time-context-anchors.md.
 */
export function deferredComposeAnchors(
  entries: DeferredQueueEntry[],
  settings: Pick<DeferredDeliverySettings, "composeAnchors" | "turnTimestamps">,
): (string | null)[] {
  if (!settings.composeAnchors) {
    return entries.map(() => null);
  }
  // With absolute [sent …] stamps on every chunk, relative elapsed text
  // is derivable and suppressed; only the had-seen needle survives.
  const elapsedVisible = settings.turnTimestamps === "off";
  return composeTimeAnchors(
    entries.map((entry) => composedAtMsForEntry(entry)),
    Date.now(),
    entries.map((entry) => entry.lastSeenHead ?? null),
    elapsedVisible,
  );
}
