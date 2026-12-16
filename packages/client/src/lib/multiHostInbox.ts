/**
 * Merged multi-host Inbox and Recent selectors (docs/tactical/203, Slice 2).
 *
 * Every merged row carries its source (`hostId`, `relayUsername`,
 * `sourceKey`, …) and a `key` built from the source key and session id, so
 * colliding project and session ids on different hosts never alias. All
 * functions here are pure; React hooks feed them each host's live summary.
 */
import type { SessionInboxVisibility } from "@yep-anywhere/shared";
import type { InboxItem, InboxResponse } from "../api/client";
import type { SessionCollectionRecord } from "./clientSummaryCollections";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import { filterInboxItems, type InboxViewFilters } from "./inboxFilters";
import { type InboxSection, splitInboxSections } from "./inboxSections";
import { createEmptyInboxTierRecord, INBOX_TIERS } from "./inboxTiers";
import type {
  MultiHostWorkspaceHostState,
  MultiHostWorkspaceHostStatus,
} from "./multiHostWorkspace";
import { getRelayBasePath } from "./remoteRoutePaths";
import type { YaSourceRuntime } from "./sourceRuntime";

/** Section display order, matching the single-host Inbox page. */
export const MULTI_HOST_INBOX_SECTIONS: readonly InboxSection[] = [
  "needsAttention",
  "active",
  "background",
  "recentActivity",
  "unread8h",
  "unread24h",
];

export interface MultiHostSourceRef {
  hostId: string;
  relayUsername: string;
  hostDisplayName: string;
  /** Server-owned marker learned on the live connection, else null. */
  hostIcon: string | null;
  sourceKey: ClientSummarySourceKey;
}

export type MultiHostInboxItem = InboxItem &
  MultiHostSourceRef & {
    /** Stable React/selection key: source key plus session id. */
    key: string;
    /** This host has an unsent draft for the session. */
    hasDraft?: boolean;
  };

export type MultiHostInboxSections = Record<InboxSection, MultiHostInboxItem[]>;

export interface MultiHostInboxSource {
  host: MultiHostWorkspaceHostState;
  inbox: InboxResponse;
  /** Sessions with an unsent draft on this host. */
  draftSessionIds?: ReadonlySet<string>;
}

export interface MultiHostRecentSource {
  host: MultiHostWorkspaceHostState;
  records: readonly SessionCollectionRecord[];
}

export interface MultiHostRecentSession extends MultiHostSourceRef {
  key: string;
  sessionId: string;
  projectId: string;
  record: SessionCollectionRecord;
}

export interface MultiHostInboxCounts {
  needsAttention: number;
  total: number;
}

export interface MultiHostInboxTotals extends MultiHostInboxCounts {
  byHost: ReadonlyMap<string, MultiHostInboxCounts>;
}

/** Presentation status for a saved host row, chip or dot. */
export type MultiHostHostStatusKind =
  | "connected"
  | "connecting"
  | "offline"
  | "sign-in-required"
  | "paused";

/**
 * A host contributes rows while the pool holds its runtime: connected, or
 * reconnecting with its last accepted summary. Offline, signed-out and
 * unchecked hosts contribute nothing.
 */
export function isMultiHostSourceLive(
  host: MultiHostWorkspaceHostState,
): boolean {
  return (
    host.runtime !== null &&
    (host.status === "connected" || host.status === "connecting")
  );
}

export function multiHostHostStatusKind(
  status: MultiHostWorkspaceHostStatus | null,
): MultiHostHostStatusKind {
  switch (status) {
    case null:
      return "paused";
    case "connected":
      return "connected";
    case "connecting":
      return "connecting";
    case "sign-in-required":
      return "sign-in-required";
    default:
      return "offline";
  }
}

export function multiHostSourceRef(
  host: MultiHostWorkspaceHostState,
): MultiHostSourceRef {
  return {
    hostId: host.hostId,
    relayUsername: host.relayUsername,
    hostDisplayName: host.displayName,
    hostIcon: host.hostIdentity?.icon ?? null,
    sourceKey: host.sourceKey,
  };
}

/**
 * Relay usernames more than one saved host shares, so a relay URL naming one
 * of them needs the saved host id to say which host it means.
 */
export function sharedMultiHostRelayUsernames(
  hosts: readonly { relayUsername: string }[],
): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { relayUsername } of hosts) {
    if (seen.has(relayUsername)) shared.add(relayUsername);
    seen.add(relayUsername);
  }
  return shared;
}

/** Unambiguous key for one session on one source. */
export function multiHostRowKey(
  sourceKey: ClientSummarySourceKey,
  sessionId: string,
): string {
  return JSON.stringify([sourceKey, sessionId]);
}

export function multiHostSessionPath(
  relayUsername: string,
  projectId: string,
  sessionId: string,
): string {
  return `${getRelayBasePath(relayUsername)}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * A merged row's per-session data from its own host's summary, for a
 * source-isolated session row (`SessionListItemSource`).
 */
export function multiHostInboxRowSource(item: MultiHostInboxItem): {
  sourceKey: ClientSummarySourceKey;
  nonHumanUserTurn: SessionCollectionRecord["nonHumanUserTurn"];
  asyncQuestionsRow: SessionCollectionRecord | null;
} {
  return {
    sourceKey: item.sourceKey,
    nonHumanUserTurn: item.nonHumanUserTurn,
    asyncQuestionsRow: item.asyncQuestions
      ? {
          id: item.sessionId,
          projectId: item.projectId,
          title: item.sessionTitle,
          customTitle: item.customTitle,
          updatedAt: item.updatedAt,
          asyncQuestions: item.asyncQuestions,
          observedAt: 0,
        }
      : null,
  };
}

// Entries exist only while an explicit write is pending, never as a cache.
const pendingReadWrites = new Map<string, Promise<unknown>>();

/**
 * Explicit read/unread for a merged row, written to the row's own host.
 * Writes for one session on one source go out in invocation order, as
 * `setSessionUnread` orders them for the current source, so a delayed read
 * cannot land after, and undo, a later unread. Equal session ids on other
 * hosts are independent.
 */
export async function setMultiHostSessionUnread(
  runtime: Pick<YaSourceRuntime, "sourceKey" | "transport">,
  sessionId: string,
  unread: boolean,
): Promise<void> {
  const key = multiHostRowKey(runtime.sourceKey, sessionId);
  const previous = pendingReadWrites.get(key);
  const write = (async () => {
    await previous?.catch(() => {});
    await runtime.transport.fetch(
      `/sessions/${encodeURIComponent(sessionId)}/mark-seen`,
      unread ? { method: "DELETE" } : { method: "POST", body: "{}" },
    );
  })();
  pendingReadWrites.set(key, write);
  try {
    await write;
  } finally {
    if (pendingReadWrites.get(key) === write) pendingReadWrites.delete(key);
  }
}

/**
 * Explicit metadata mutation (star, archive, rename, labels) for a merged row,
 * written directly to the row's own host transport. Send labels and Inbox
 * visibility only to a host advertising `session-labels`.
 */
export async function updateMultiHostSessionMetadata(
  runtime: Pick<YaSourceRuntime, "transport">,
  sessionId: string,
  updates: {
    title?: string;
    archived?: boolean;
    starred?: boolean;
    labels?: string[] | null;
    inboxVisibility?: SessionInboxVisibility | null;
  },
): Promise<void> {
  await runtime.transport.fetch(
    `/sessions/${encodeURIComponent(sessionId)}/metadata`,
    {
      method: "PUT",
      body: JSON.stringify(updates),
    },
  );
}

function timestampMs(value: string | undefined): number {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Most recently updated first; host then session id break ties. */
export function compareMultiHostInboxItems(
  left: MultiHostInboxItem,
  right: MultiHostInboxItem,
): number {
  return (
    timestampMs(right.updatedAt) - timestampMs(left.updatedAt) ||
    compareText(left.hostId, right.hostId) ||
    compareText(left.sessionId, right.sessionId) ||
    compareText(left.projectId, right.projectId)
  );
}

/**
 * Merge each live host's Inbox tiers into the single-host sections. With
 * `hostId`, only that host's rows are kept.
 */
export function mergeMultiHostInbox(
  sources: readonly MultiHostInboxSource[],
  hostId: string | null = null,
): MultiHostInboxSections {
  const tiers = createEmptyInboxTierRecord<MultiHostInboxItem[]>(() => []);
  for (const { host, inbox, draftSessionIds } of sources) {
    if (hostId !== null && host.hostId !== hostId) continue;
    const ref = multiHostSourceRef(host);
    for (const tier of INBOX_TIERS) {
      for (const item of inbox[tier]) {
        tiers[tier].push({
          ...item,
          ...ref,
          key: multiHostRowKey(ref.sourceKey, item.sessionId),
          ...(draftSessionIds?.has(item.sessionId) ? { hasDraft: true } : {}),
        });
      }
    }
  }
  for (const tier of INBOX_TIERS) tiers[tier].sort(compareMultiHostInboxItems);
  return splitInboxSections(tiers);
}

/** The merged sections narrowed by the Inbox view filters. */
export function filterMultiHostInboxSections(
  sections: MultiHostInboxSections,
  filters: InboxViewFilters,
): MultiHostInboxSections {
  const filtered = { ...sections };
  for (const section of MULTI_HOST_INBOX_SECTIONS) {
    filtered[section] = filterInboxItems(sections[section], filters);
  }
  return filtered;
}

export function countMultiHostInbox(
  sources: readonly MultiHostInboxSource[],
): MultiHostInboxTotals {
  const byHost = new Map<string, MultiHostInboxCounts>();
  let needsAttention = 0;
  let total = 0;
  for (const { host, inbox } of sources) {
    const hostTotal = INBOX_TIERS.reduce(
      (sum, tier) => sum + inbox[tier].length,
      0,
    );
    byHost.set(host.hostId, {
      needsAttention: inbox.needsAttention.length,
      total: hostTotal,
    });
    needsAttention += inbox.needsAttention.length;
    total += hostTotal;
  }
  return { needsAttention, total, byHost };
}

export function countMultiHostSections(
  sections: MultiHostInboxSections,
): number {
  return MULTI_HOST_INBOX_SECTIONS.reduce(
    (sum, section) => sum + sections[section].length,
    0,
  );
}

/** Recent sessions across live hosts, newest first, keyed per source. */
export function mergeMultiHostRecentSessions(
  sources: readonly MultiHostRecentSource[],
  limit = 30,
): MultiHostRecentSession[] {
  const merged: MultiHostRecentSession[] = [];
  for (const { host, records } of sources) {
    const ref = multiHostSourceRef(host);
    for (const record of records) {
      if (!record.projectId) continue;
      merged.push({
        ...ref,
        key: multiHostRowKey(ref.sourceKey, record.id),
        sessionId: record.id,
        projectId: record.projectId,
        record,
      });
    }
  }
  merged.sort(
    (left, right) =>
      timestampMs(right.record.updatedAt) -
        timestampMs(left.record.updatedAt) ||
      compareText(left.hostId, right.hostId) ||
      compareText(left.sessionId, right.sessionId),
  );
  return merged.slice(0, limit);
}

/**
 * The checked host a `?host=` filter names. Saved hosts on different relays
 * or accounts may share a relay username, so the filter carries the saved
 * host id; a relay username (an older or hand-written link) matches only
 * when it is unambiguous.
 */
export function findMultiHostFilterHost(
  hosts: readonly MultiHostWorkspaceHostState[],
  filter: string | null,
): MultiHostWorkspaceHostState | null {
  if (!filter) return null;
  const byId = hosts.find((host) => host.hostId === filter);
  if (byId) return byId;
  const byUsername = hosts.filter((host) => host.relayUsername === filter);
  return byUsername.length === 1 ? (byUsername[0] ?? null) : null;
}

/**
 * The host that host-scoped navigation from the merged Inbox targets: the
 * first connected host among `preferredHostIds` (the filtered host, the
 * route's current host, the last active host), else the first connected
 * checked host, else null.
 */
export function selectDefaultWorkspaceHost(
  hosts: readonly MultiHostWorkspaceHostState[],
  preferredHostIds: readonly (string | null | undefined)[] = [],
): MultiHostWorkspaceHostState | null {
  const connected = hosts.filter((host) => host.status === "connected");
  for (const hostId of preferredHostIds) {
    const match = hostId
      ? connected.find((host) => host.hostId === hostId)
      : undefined;
    if (match) return match;
  }
  return connected[0] ?? null;
}
