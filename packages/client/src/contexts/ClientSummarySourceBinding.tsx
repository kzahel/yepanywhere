import { type ReactNode, useLayoutEffect, useMemo } from "react";
import { useLocation } from "react-router-dom";
import { ClientSummarySourceKeyContext } from "../lib/clientSummarySourceKey";
import {
  getCurrentClientSummarySourceKey,
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY,
  setCurrentClientSummarySourceKey,
  type ClientSummarySourceKey,
} from "../lib/clientSummaryStore";
import { getHostById, getHostByRelayUsername } from "../lib/hostStorage";
import {
  resolveSourceKeyForDirectUrl,
  resolveSourceKeyForSavedHost,
} from "../lib/sourceIdentity";
import {
  getSourceRuntimeRegistry,
  type SourceTransportRegistration,
} from "../lib/sourceRuntime";
import {
  getRelayUsernameFromRoute,
  isDirectAppRouteSegment,
  isMultiHostInboxPath,
} from "../lib/remoteRoutePaths";
import { useOptionalRemoteConnection } from "./RemoteConnectionContext";

const NON_HOST_ROUTE_SEGMENTS = new Set(["login", "remote", "share"]);

const LOCAL_TRANSPORT_REGISTRATION: SourceTransportRegistration = {
  kind: "localhost",
};
const SECURE_TRANSPORT_REGISTRATION: SourceTransportRegistration = {
  kind: "secure",
};

export interface ClientSummarySourceRemoteState {
  currentDirectUrl: string | null;
  currentHostId: string | null;
  currentRelayUsername?: string | null;
  activeSourceKey?: ClientSummarySourceKey | null;
}

function firstPathSegment(pathname: string): string {
  const rawSegment = pathname.replace(/^\/+/, "").split("/")[0] ?? "";
  try {
    return decodeURIComponent(rawSegment);
  } catch {
    return rawSegment;
  }
}

export function resolveClientSummarySourceKey(options: {
  pathname: string;
  remote: ClientSummarySourceRemoteState | null;
}): ClientSummarySourceKey {
  const { pathname, remote } = options;
  if (!remote) {
    return LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
  }

  const currentHost = remote.currentHostId
    ? getHostById(remote.currentHostId)
    : undefined;

  // The merged Inbox renders the shell over the workspace host it borrowed;
  // bind to that host's source once the borrow has landed on its saved host.
  if (isMultiHostInboxPath(pathname)) {
    return currentHost?.mode === "relay" &&
      remote.activeSourceKey &&
      remote.activeSourceKey === resolveSourceKeyForSavedHost(currentHost)
      ? remote.activeSourceKey
      : REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY;
  }

  const relayUsername = getRelayUsernameFromRoute(pathname);
  if (relayUsername) {
    if (remote.activeSourceKey && remote.currentRelayUsername === relayUsername)
      return remote.activeSourceKey;
    // Saved hosts may share a relay username; the tab's selected host wins.
    const host =
      currentHost?.mode === "relay" &&
      currentHost.relayUsername === relayUsername
        ? currentHost
        : getHostByRelayUsername(relayUsername);
    return host
      ? resolveSourceKeyForSavedHost(host)
      : REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY;
  }

  const segment = firstPathSegment(pathname);
  if (
    NON_HOST_ROUTE_SEGMENTS.has(segment) ||
    (segment !== "" && !isDirectAppRouteSegment(segment))
  ) {
    return REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY;
  }

  if (remote.activeSourceKey && remote.currentDirectUrl)
    return remote.activeSourceKey;
  if (currentHost?.mode === "direct") {
    return resolveSourceKeyForSavedHost(currentHost);
  }

  if (remote.currentDirectUrl) {
    return resolveSourceKeyForDirectUrl(remote.currentDirectUrl);
  }

  return REMOTE_NONE_CLIENT_SUMMARY_SOURCE_KEY;
}

function ClientSummarySourceSync({
  sourceKey,
  transportRegistration,
}: {
  sourceKey: ClientSummarySourceKey;
  transportRegistration: SourceTransportRegistration;
}): null {
  useLayoutEffect(() => {
    getSourceRuntimeRegistry().registerSourceTransport(
      sourceKey,
      transportRegistration,
    );
    if (getCurrentClientSummarySourceKey() !== sourceKey) {
      setCurrentClientSummarySourceKey(sourceKey);
    }
  }, [sourceKey, transportRegistration]);

  return null;
}

export function ClientSummarySourceBinding({
  children,
}: {
  children?: ReactNode;
} = {}): ReactNode {
  const remote = useOptionalRemoteConnection();
  const location = useLocation();
  const hasRemote = remote !== null;
  const currentDirectUrl = remote?.currentDirectUrl ?? null;
  const currentHostId = remote?.currentHostId ?? null;
  const currentRelayUsername = remote?.currentRelayUsername ?? null;
  const activeSourceKey = remote?.activeSourceKey ?? null;
  const sourceKey = useMemo(
    () =>
      remote?.nativeSource?.sourceKey ??
      resolveClientSummarySourceKey({
        pathname: location.pathname,
        remote: hasRemote
          ? {
              currentDirectUrl,
              currentHostId,
              currentRelayUsername,
              activeSourceKey,
            }
          : null,
      }),
    [
      currentDirectUrl,
      currentHostId,
      currentRelayUsername,
      activeSourceKey,
      hasRemote,
      location.pathname,
      remote?.nativeSource,
    ],
  );

  const transportRegistration =
    remote?.nativeSource?.registration ??
    (hasRemote ? SECURE_TRANSPORT_REGISTRATION : LOCAL_TRANSPORT_REGISTRATION);

  const sync = (
    <ClientSummarySourceSync
      sourceKey={sourceKey}
      transportRegistration={transportRegistration}
    />
  );

  if (children === undefined) {
    return sync;
  }

  return (
    <ClientSummarySourceKeyContext.Provider value={sourceKey}>
      {sync}
      {children}
    </ClientSummarySourceKeyContext.Provider>
  );
}
