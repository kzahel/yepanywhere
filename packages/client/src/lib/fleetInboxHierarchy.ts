/**
 * Fleet Inbox rows as creation trees across paired servers
 * (topics/inbox.md#fleet-inbox-in-the-client). Pure and linear in the rows.
 *
 * Two servers can hold the same session id, so nothing here is identified by
 * a bare session id: every row, creator link, parent and count is keyed by
 * `${serverId}:${sessionId}`. Grouping itself is the single-host Inbox's,
 * given rows whose identity fields hold those keys.
 */
import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { inboxAncestorVisible } from "./inboxFilters";
import {
  flatInboxSections,
  groupInboxSections,
  type InboxHierarchyItem,
  type InboxTreeGroup,
  type InboxTreeSections,
} from "./inboxHierarchy";
import { splitInboxSections } from "./inboxSections";
import { INBOX_TIERS, type InboxTier } from "./inboxTiers";
import { withStableRowOrder } from "./stableRowOrder";

export const fleetSessionKey = (serverId: string, sessionId: string) =>
  `${serverId}:${sessionId}`;

/**
 * One fleet session in the shape the Inbox tree code groups. `sessionId` and
 * `createdBySessionId` are composite keys here, never ids to send to a
 * server; the session's own ids are on `item`.
 */
export interface FleetRow extends InboxHierarchyItem {
  item: FleetInboxItem;
}

export type FleetTreeGroup = InboxTreeGroup<FleetRow>;
export type FleetTreeSections = InboxTreeSections<FleetRow>;
export type FleetLayout = "grouped" | "flat";

export interface FleetFilters {
  /** Keep rows that run on this server. */
  serverId?: string;
  /** Keep rows of projects with this name, on any server. */
  projectName?: string;
}

function creatorKey(item: FleetInboxItem): string | undefined {
  if (item.createdBy)
    return fleetSessionKey(item.createdBy.serverId, item.createdBy.sessionId);
  return item.createdBySessionId
    ? fleetSessionKey(item.serverId, item.createdBySessionId)
    : undefined;
}

function fleetRow(item: FleetInboxItem): FleetRow {
  return {
    sessionId: fleetSessionKey(item.serverId, item.sessionId),
    createdBySessionId: creatorKey(item),
    pendingInputType: item.pendingInputType,
    activity: item.activity,
    providerPhase: item.providerPhase,
    item,
  };
}

/** A snapshot's rows under their composite keys. */
export interface FleetInboxIndex {
  tiers: Record<InboxTier, FleetRow[]>;
  /** Ancestors that are in no tier. */
  parents: ReadonlyMap<string, FleetRow>;
  /** Every tier row and ancestor. */
  rows: ReadonlyMap<string, FleetRow>;
  hiddenChildCounts: Readonly<Record<string, number>>;
}

export function indexFleetInbox(response: FleetInboxResponse): FleetInboxIndex {
  const rows = new Map<string, FleetRow>();
  const tier = (items: readonly FleetInboxItem[]) =>
    items.map((item) => {
      const row = fleetRow(item);
      if (!rows.has(row.sessionId)) rows.set(row.sessionId, row);
      return row;
    });
  const tiers = {
    needsAttention: tier(response.needsAttention),
    active: tier(response.active),
    recentActivity: tier(response.recentActivity),
    unread8h: tier(response.unread8h),
    unread24h: tier(response.unread24h),
  };
  const parents = new Map<string, FleetRow>();
  for (const item of Object.values(response.parents ?? {})) {
    const row = fleetRow(item);
    if (rows.has(row.sessionId)) continue;
    rows.set(row.sessionId, row);
    parents.set(row.sessionId, row);
  }
  return {
    tiers,
    parents,
    rows,
    hiddenChildCounts: response.hiddenChildCounts ?? {},
  };
}

const itemKey = (item: FleetInboxItem) =>
  fleetSessionKey(item.serverId, item.sessionId);

/**
 * `next` with each tier's rows in the order `shown` has them: rows new to a
 * tier go at its end, and a row that changed tier is new to the other one.
 */
export function keepFleetRowOrder(
  shown: FleetInboxResponse,
  next: FleetInboxResponse,
): FleetInboxResponse {
  const ordered = { ...next };
  for (const tier of INBOX_TIERS)
    ordered[tier] = withStableRowOrder(
      next[tier],
      shown[tier].map(itemKey),
      itemKey,
    );
  return ordered;
}

/** No snapshot yet. */
export const EMPTY_FLEET_INDEX: FleetInboxIndex = indexFleetInbox({
  revision: 0,
  observedAt: "",
  hosts: [],
  needsAttention: [],
  active: [],
  recentActivity: [],
  unread8h: [],
  unread24h: [],
});

function matchesFilters(row: FleetRow, filters: FleetFilters): boolean {
  return (
    (!filters.serverId || row.item.serverId === filters.serverId) &&
    (!filters.projectName || row.item.projectName === filters.projectName)
  );
}

/**
 * The ancestors of `kept` rows that are not kept themselves. The host filter
 * says where work runs, not who started it, so an ancestor on another server
 * still heads its tree, as does one whose own row the filter left out. The
 * project filter applies to ancestors as to any row: one outside the project
 * is not shown, and its children become top-level. So do those of an ancestor
 * whose own Inbox visibility hides it.
 */
function ancestorsOf(
  kept: ReadonlyMap<string, FleetRow>,
  index: FleetInboxIndex,
  filters: FleetFilters,
): Record<string, FleetRow> {
  const ancestors: Record<string, FleetRow> = {};
  for (const row of kept.values()) {
    let next = index.rows.get(row.createdBySessionId ?? "");
    // A kept or already collected ancestor has its own walk to the top, which
    // also ends a creation cycle.
    while (next && !kept.has(next.sessionId) && !ancestors[next.sessionId]) {
      if (filters.projectName && next.item.projectName !== filters.projectName)
        break;
      if (!inboxAncestorVisible(next.item, false)) break;
      ancestors[next.sessionId] = next;
      next = index.rows.get(next.createdBySessionId ?? "");
    }
  }
  return ancestors;
}

/**
 * The Fleet Inbox's sections. Grouped nests each session under its creator,
 * on whichever server that is; Flat gives every row its own card.
 */
export function buildFleetSections(
  index: FleetInboxIndex,
  layout: FleetLayout,
  filters: FleetFilters = {},
): FleetTreeSections {
  const filtered = {} as Record<InboxTier, FleetRow[]>;
  const kept = new Map<string, FleetRow>();
  for (const name of INBOX_TIERS) {
    filtered[name] = index.tiers[name].filter((row) =>
      matchesFilters(row, filters),
    );
    for (const row of filtered[name]) kept.set(row.sessionId, row);
  }
  const sections = splitInboxSections(filtered);
  if (layout === "flat") return flatInboxSections(sections);
  return groupInboxSections({
    sections,
    parents: ancestorsOf(kept, index, filters),
    hiddenChildCounts: index.hiddenChildCounts,
  });
}

/** The root keys of each section's cards. */
export type FleetCardOrder = Record<keyof FleetTreeSections, string[]>;

const cardKey = (group: FleetTreeGroup) => group.root.sessionId;

export function fleetCardOrder(sections: FleetTreeSections): FleetCardOrder {
  const order = {} as FleetCardOrder;
  for (const section of Object.keys(sections) as (keyof FleetTreeSections)[])
    order[section] = sections[section].map(cardKey);
  return order;
}

/**
 * `next` with the cards that `shown` lists in each section kept in that order.
 * Row order alone does not do this: a tree sits where its first listed member
 * does, so it would move down when that member finished before the others.
 */
export function keepFleetCardOrder(
  shown: FleetCardOrder,
  next: FleetTreeSections,
): FleetTreeSections {
  const ordered = { ...next };
  for (const section of Object.keys(next) as (keyof FleetTreeSections)[])
    ordered[section] = withStableRowOrder(
      next[section],
      shown[section],
      cardKey,
    );
  return ordered;
}

/**
 * The servers a tree's sessions run on, the root's first. A single entry
 * means the tree stays on one server.
 */
export function fleetHostSpread(group: FleetTreeGroup): string[] {
  return [
    ...new Set([
      group.root.item.serverId,
      ...group.children.map((child) => child.item.item.serverId),
    ]),
  ];
}

/** The servers a session was launched from and runs on, when they differ. */
export function fleetLaunchRoute(
  item: FleetInboxItem,
): { from: string; to: string } | null {
  const from = item.createdBy?.serverId;
  return from && from !== item.serverId ? { from, to: item.serverId } : null;
}

export interface FleetProjectOption {
  name: string;
  count: number;
}

/**
 * Projects with rows in the loaded tiers, by name, most rows first. Projects
 * of the same name on different servers share one entry, so a project worked
 * on across the fleet is one filter. The selected project is always offered.
 */
export function fleetProjectOptions(
  index: FleetInboxIndex,
  selected: string | undefined,
  limit = 8,
): FleetProjectOption[] {
  const counts = new Map<string, number>();
  for (const name of INBOX_TIERS) {
    for (const { item } of index.tiers[name]) {
      if (item.projectName)
        counts.set(item.projectName, (counts.get(item.projectName) ?? 0) + 1);
    }
  }
  const options = [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
  if (selected && !options.some((option) => option.name === selected))
    options.push({ name: selected, count: counts.get(selected) ?? 0 });
  return options;
}

export type FleetLiveCount = Record<"needsAttention" | "active", number>;

/** Each server's loaded rows in the two live tiers; none for a quiet server. */
export function fleetLiveCounts(
  index: FleetInboxIndex,
): ReadonlyMap<string, FleetLiveCount> {
  const counts = new Map<string, FleetLiveCount>();
  for (const tier of ["needsAttention", "active"] as const) {
    for (const { item } of index.tiers[tier]) {
      const count = counts.get(item.serverId) ?? {
        needsAttention: 0,
        active: 0,
      };
      count[tier] += 1;
      counts.set(item.serverId, count);
    }
  }
  return counts;
}

/** A host whose rows are current. */
export function isFleetHostWarm(host: FleetHostSummary): boolean {
  return host.status === "connected" && !host.stale;
}

export interface FleetConnectionSummary {
  total: number;
  warm: number;
  /** Connecting or retrying; rows may be cached. */
  reconnecting: number;
  /** Offline, unsupported or waiting on authorization. */
  unavailable: number;
}

export function summarizeFleetConnections(
  hosts: readonly FleetHostSummary[],
): FleetConnectionSummary {
  const summary = {
    total: hosts.length,
    warm: 0,
    reconnecting: 0,
    unavailable: 0,
  };
  for (const host of hosts) {
    if (isFleetHostWarm(host)) summary.warm += 1;
    else if (
      host.status === "connected" ||
      host.status === "connecting" ||
      host.status === "reconnecting"
    )
      summary.reconnecting += 1;
    else summary.unavailable += 1;
  }
  return summary;
}
