import {
  type CreatedByPeerSummary,
  type FleetHostSummary,
  type FleetHostWebTarget,
  type FleetInboxItem,
  type FleetInboxResponse,
  type InboxItem,
  isValidRelayUsername,
} from "@yep-anywhere/shared";
import type { HostInbox } from "../core-api/inbox.js";
import type { PeerRoute } from "../peer-api/state.js";
import { readOutboundCreators } from "../sessions/created-session-parent-read.js";
import type { SessionRelationshipStore } from "../sessions/SessionRelationshipStore.js";

const tiers = [
  "needsAttention",
  "active",
  "recentActivity",
  "unread8h",
  "unread24h",
] as const;

export function webTarget(route?: PeerRoute, relayUsername?: string) {
  const target: FleetHostWebTarget = {};
  if (relayUsername && isValidRelayUsername(relayUsername))
    target.relayUsername = relayUsername;
  if (route?.kind === "relay") target.relayUrl = route.url;
  if (route?.kind === "direct") {
    const url = new URL(route.url);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    target.directUrl = url.origin;
  }
  return Object.keys(target).length ? target : undefined;
}

interface HostRows {
  host: FleetHostSummary;
  inbox?: HostInbox;
  outbound?: ReadonlyMap<string, string>;
}

/** Resolve remote targets only against this profile's authenticated outbound facts. */
export function localParents(
  self: string,
  peers: HostRows[],
  relationships: SessionRelationshipStore,
) {
  const ids = new Set<string>();
  for (const peer of peers) {
    const inbox = peer.inbox;
    if (!inbox) continue;
    const missing = [];
    for (const item of [
      ...tiers.flatMap((tier) => inbox[tier]),
      ...Object.values(inbox.parents ?? {}),
    ]) {
      if (item.createdBySessionId) continue;
      if (!item.createdByPeer) missing.push(item.sessionId);
      else if (item.createdByPeer.serverId === self)
        ids.add(item.createdByPeer.sessionId);
    }
    peer.outbound = readOutboundCreators(
      relationships,
      self,
      peer.host.serverId,
      missing,
    );
    for (const id of peer.outbound.values()) ids.add(id);
  }
  return [...ids];
}

/** Drops a relay name no relay would register, such as "..". */
function launcherHints(peer: CreatedByPeerSummary): CreatedByPeerSummary {
  const { relayUsername, ...rest } = peer;
  return relayUsername && isValidRelayUsername(relayUsername) ? peer : rest;
}

function normalize(
  self: string,
  { host, outbound }: HostRows,
  item: InboxItem,
): FleetInboxItem {
  const { serverId, stale } = host;
  const parent = outbound?.get(item.sessionId);
  const peer = item.createdByPeer;
  let createdBy: FleetInboxItem["createdBy"];
  if (item.createdBySessionId)
    createdBy = {
      serverId,
      sessionId: item.createdBySessionId,
      trust: "local-authenticated",
    };
  else if (peer)
    createdBy = {
      serverId: peer.serverId,
      sessionId: peer.sessionId,
      trust: "peer-attested",
    };
  else if (parent)
    createdBy = {
      serverId: self,
      sessionId: parent,
      trust: "local-authenticated",
    };
  // Fleet fields always belong to the hub, even with a newer peer row schema.
  return {
    ...item,
    ...(peer ? { createdByPeer: launcherHints(peer) } : {}),
    serverId,
    stale,
    createdBy,
  };
}

export function mergeInbox(
  revision: number,
  local: HostInbox,
  peers: HostRows[],
): FleetInboxResponse {
  const { id, relayUsername, ...metadata } = local.host;
  const sources: HostRows[] = [
    {
      host: {
        ...metadata,
        serverId: id,
        local: true,
        status: "connected",
        lastSyncedAt: local.observedAt,
        webTarget: webTarget(undefined, relayUsername),
      },
      inbox: local,
    },
    ...peers,
  ];
  const response: FleetInboxResponse = {
    revision,
    observedAt: new Date().toISOString(),
    hosts: sources.map((s) => s.host),
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  };
  const listed = new Map<string, FleetInboxItem>();
  const parents: Record<string, FleetInboxItem> = {};
  const counts: Record<string, number> = {};
  const cross = new Set<string>();
  for (const source of sources) {
    const { host, inbox } = source;
    if (!inbox) continue;
    const row = (item: InboxItem) => {
      const result = normalize(id, source, item);
      const parent = result.createdBy;
      if (parent && parent.serverId !== host.serverId)
        cross.add(`${parent.serverId}:${parent.sessionId}`);
      return result;
    };
    for (const tier of tiers)
      for (const item of inbox[tier]) {
        const value = row(item);
        listed.set(`${host.serverId}:${item.sessionId}`, value);
        response[tier].push(value);
      }
    for (const item of Object.values(inbox.parents ?? {}))
      parents[`${host.serverId}:${item.sessionId}`] = row(item);
    for (const [key, count] of Object.entries(inbox.hiddenChildCounts ?? {}))
      counts[`${host.serverId}:${key}`] = count;
  }
  for (const key of cross) {
    const parent = listed.get(key);
    if (parent) parents[key] = parent;
  }
  for (const tier of tiers)
    response[tier].sort(
      (a, b) =>
        (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
        a.serverId.localeCompare(b.serverId) ||
        a.sessionId.localeCompare(b.sessionId),
    );
  if (Object.keys(parents).length) response.parents = parents;
  if (Object.keys(counts).length) response.hiddenChildCounts = counts;
  return response;
}
