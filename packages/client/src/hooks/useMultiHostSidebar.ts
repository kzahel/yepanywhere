import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import {
  countMultiHostInbox,
  findMultiHostFilterHost,
} from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import {
  type RelayRouteHostState,
  relayRouteHostState,
} from "../lib/relayRouteHost";
import {
  getRelayBasePath,
  isMultiHostInboxPath,
  MULTI_HOST_INBOX_HOST_PARAM,
  MULTI_HOST_INBOX_PATH,
} from "../lib/remoteRoutePaths";
import { useMultiHostInboxSources } from "./useMultiHostInboxSources";
import { useMultiHostRecentScope } from "./useMultiHostWorkspaceUi";

const NO_HOSTS: readonly MultiHostWorkspaceHostState[] = [];

export interface MultiHostSidebarWiring {
  /** The experimental workspace is on; the sidebar shows its controls. */
  enabled: boolean;
  inboxTo: string;
  inboxBasePath: string;
  inboxBadge: number;
  /** All-hosts Recent replaces the current host's Last 24 Hours list. */
  mergedRecent: boolean;
  /** New Session opens on the Inbox's filtered host, else the current one. */
  newSessionBasePath: string;
  /** Names the saved host when relay usernames collide (lib/relayRouteHost). */
  newSessionState: RelayRouteHostState | undefined;
}

/**
 * The sidebar's multi-host wiring (docs/tactical/203). Off (the default, and
 * always in local and native modes) it returns the single-host values the
 * sidebar passed before and follows no host summaries.
 */
export function useMultiHostSidebar(
  basePath: string,
  currentInboxCount: number,
): MultiHostSidebarWiring {
  const { snapshot } = useMultiHostWorkspace();
  const { pathname, search } = useLocation();
  const remote = useOptionalRemoteConnection();
  const enabled = snapshot.enabled;
  const sources = useMultiHostInboxSources(enabled ? snapshot.hosts : NO_HOSTS);
  const aggregated = useMemo(
    () => countMultiHostInbox(sources).needsAttention,
    [sources],
  );
  const [scope] = useMultiHostRecentScope(
    isMultiHostInboxPath(pathname),
    enabled,
  );
  const onMergedInbox = enabled && isMultiHostInboxPath(pathname);
  const filterHost = onMergedInbox
    ? findMultiHostFilterHost(
        snapshot.hosts,
        new URLSearchParams(search).get(MULTI_HOST_INBOX_HOST_PARAM),
      )
    : null;
  const newSessionHostId = filterHost?.hostId ?? remote?.currentHostId;
  return enabled
    ? {
        enabled,
        inboxTo: MULTI_HOST_INBOX_PATH,
        inboxBasePath: "",
        inboxBadge: aggregated,
        mergedRecent: scope === "all",
        newSessionBasePath: filterHost
          ? getRelayBasePath(filterHost.relayUsername)
          : basePath,
        newSessionState: newSessionHostId
          ? relayRouteHostState(newSessionHostId)
          : undefined,
      }
    : {
        enabled,
        inboxTo: "/inbox",
        inboxBasePath: basePath,
        inboxBadge: currentInboxCount,
        mergedRecent: false,
        newSessionBasePath: basePath,
        newSessionState: undefined,
      };
}
