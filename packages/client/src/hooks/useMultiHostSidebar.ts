import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { countMultiHostInbox } from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import {
  isMultiHostInboxPath,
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
  const { pathname } = useLocation();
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
  return enabled
    ? {
        enabled,
        inboxTo: MULTI_HOST_INBOX_PATH,
        inboxBasePath: "",
        inboxBadge: aggregated,
        mergedRecent: scope === "all",
      }
    : {
        enabled,
        inboxTo: "/inbox",
        inboxBasePath: basePath,
        inboxBadge: currentInboxCount,
        mergedRecent: false,
      };
}
