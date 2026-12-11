import type { SessionRelationshipEndpoint } from "@yep-anywhere/shared";
import type { SessionCollectionRecord } from "./clientSummaryCollections";
import { selectSessionCollectionRecord } from "./clientSummaryQueries";
import {
  type ClientSummarySourceKey,
  getClientSummaryStoreForSource,
} from "./clientSummaryStore";
import { loadSavedHosts, type SavedHost } from "./hostStorage";
import {
  multiHostSessionPath,
  sharedMultiHostRelayUsernames,
} from "./multiHostInbox";
import {
  RELAY_ROUTE_HOST_PARAM,
  type RelayRouteHostState,
  relayRouteHostState,
} from "./relayRouteHost";
import { RELAY_ROUTE_PREFIX } from "./remoteRoutePaths";
import { resolveSourceKeyForSavedHost } from "./sourceIdentity";

export type RemoteSessionRelationshipEndpoint = Extract<
  SessionRelationshipEndpoint,
  { kind: "remote-session" }
>;

export interface ResolvedRemoteSessionRelationship {
  hostLabel: string;
  title?: string;
  href?: string;
  linkState?: RelayRouteHostState;
  hostId?: string;
  sessionId: string;
  serverId: string;
}

type SavedRelayHost = SavedHost & {
  mode: "relay";
  relayUsername: string;
};

function isSavedRelayHost(host: SavedHost): host is SavedRelayHost {
  return (
    host.mode === "relay" &&
    typeof host.relayUsername === "string" &&
    host.relayUsername.length > 0
  );
}

function norm(value: string | undefined): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function hostMatchesEndpoint(
  host: SavedRelayHost,
  endpoint: RemoteSessionRelationshipEndpoint,
): number {
  const endpointRelay = norm(endpoint.relayUsername);
  const hostRelay = norm(host.relayUsername);
  if (endpointRelay && hostRelay === endpointRelay) return 3;
  const hostDisplay = norm(host.displayName);
  const labels = [norm(endpoint.serverLabel), norm(endpoint.serverHostname)];
  if (hostRelay && labels.includes(hostRelay)) return 2;
  if (hostDisplay && labels.includes(hostDisplay)) return 1;
  return 0;
}

function buildRemoteRelayHref(
  relayUsername: string,
  projectId: string,
  sessionId: string,
  hostId: string | undefined,
  sharedUsernames: ReadonlySet<string>,
): string {
  const basePath = multiHostSessionPath(relayUsername, projectId, sessionId);
  if (hostId && sharedUsernames.has(relayUsername)) {
    return `${basePath}?${RELAY_ROUTE_HOST_PARAM}=${encodeURIComponent(hostId)}`;
  }
  return basePath;
}

export function resolveRemoteSessionRelationship(input: {
  endpoint: RemoteSessionRelationshipEndpoint;
  currentBasePath: string;
  currentSourceKey: ClientSummarySourceKey;
  savedHosts?: readonly SavedHost[];
  lookupSummary?: (
    sourceKey: ClientSummarySourceKey,
    sessionId: string,
  ) => SessionCollectionRecord | undefined;
}): ResolvedRemoteSessionRelationship {
  const { endpoint, currentBasePath, currentSourceKey } = input;
  const isRelayContext = currentBasePath.startsWith(`${RELAY_ROUTE_PREFIX}/`);
  const savedRelayHosts = (input.savedHosts ?? loadSavedHosts().hosts).filter(
    isSavedRelayHost,
  );
  const sharedUsernames = sharedMultiHostRelayUsernames(savedRelayHosts);
  const lookup =
    input.lookupSummary ??
    ((sourceKey, sessionId) =>
      selectSessionCollectionRecord(
        getClientSummaryStoreForSource(sourceKey).getState(),
        sessionId,
      ));

  const cachedMatches = savedRelayHosts
    .map((host) => {
      const sourceKey = resolveSourceKeyForSavedHost(host);
      if (sourceKey === currentSourceKey) return null;
      const record = lookup(sourceKey, endpoint.sessionId);
      if (!record?.projectId) return null;
      return {
        host,
        projectId: record.projectId,
        title: record.customTitle || record.title || undefined,
        score: hostMatchesEndpoint(host, endpoint),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  let matchedCached: (typeof cachedMatches)[number] | undefined;
  if (cachedMatches.length === 1) {
    matchedCached = cachedMatches[0];
  } else if (cachedMatches.length > 1) {
    cachedMatches.sort((a, b) => b.score - a.score);
    if (cachedMatches[0]!.score > cachedMatches[1]!.score) {
      matchedCached = cachedMatches[0];
    }
  }

  let matchedSavedHost: SavedRelayHost | undefined = matchedCached?.host;
  if (!matchedSavedHost && savedRelayHosts.length > 0) {
    const scored = savedRelayHosts
      .filter((host) => resolveSourceKeyForSavedHost(host) !== currentSourceKey)
      .map((host) => ({ host, score: hostMatchesEndpoint(host, endpoint) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    if (
      scored.length === 1 ||
      (scored.length > 1 && scored[0]!.score > scored[1]!.score)
    ) {
      matchedSavedHost = scored[0]!.host;
    }
  }

  const hostText =
    endpoint.serverLabel ||
    endpoint.serverHostname ||
    matchedSavedHost?.displayName ||
    endpoint.relayUsername ||
    endpoint.serverId;
  const hostLabel = endpoint.serverIcon
    ? `${endpoint.serverIcon} ${hostText}`
    : hostText;

  if (matchedCached && isRelayContext) {
    const { host, projectId, title } = matchedCached;
    return {
      hostLabel,
      title,
      href: buildRemoteRelayHref(
        host.relayUsername,
        projectId,
        endpoint.sessionId,
        host.id,
        sharedUsernames,
      ),
      linkState: relayRouteHostState(host.id),
      hostId: host.id,
      sessionId: endpoint.sessionId,
      serverId: endpoint.serverId,
    };
  }

  if (isRelayContext && endpoint.projectId) {
    const relayUsername =
      endpoint.relayUsername ?? matchedSavedHost?.relayUsername;
    if (relayUsername) {
      const sameUsernameHosts = savedRelayHosts.filter(
        (host) => host.relayUsername === relayUsername,
      );
      const uniqueHost =
        matchedSavedHost?.relayUsername === relayUsername
          ? matchedSavedHost
          : sameUsernameHosts.length === 1
            ? sameUsernameHosts[0]
            : undefined;
      if (uniqueHost || !sharedUsernames.has(relayUsername)) {
        return {
          hostLabel,
          href: buildRemoteRelayHref(
            relayUsername,
            endpoint.projectId,
            endpoint.sessionId,
            uniqueHost?.id,
            sharedUsernames,
          ),
          ...(uniqueHost
            ? {
                linkState: relayRouteHostState(uniqueHost.id),
                hostId: uniqueHost.id,
              }
            : {}),
          sessionId: endpoint.sessionId,
          serverId: endpoint.serverId,
        };
      }
    }
  }

  return {
    hostLabel,
    sessionId: endpoint.sessionId,
    serverId: endpoint.serverId,
  };
}
