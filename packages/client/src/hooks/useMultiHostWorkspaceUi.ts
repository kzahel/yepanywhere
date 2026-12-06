import { useSyncExternalStore } from "react";
import {
  type MultiHostRecentScope,
  readActiveHostsDialogOpen,
  readLastActiveWorkspaceHostId,
  readMultiHostRecentScopeChoice,
  setMultiHostRecentScope,
  subscribeActiveHostsDialog,
  subscribeLastActiveWorkspaceHost,
  subscribeMultiHostRecentScope,
} from "../lib/multiHostWorkspaceUi";

export {
  closeActiveHostsDialog,
  openActiveHostsDialog,
  recordLastActiveWorkspaceHost,
} from "../lib/multiHostWorkspaceUi";
export type { MultiHostRecentScope } from "../lib/multiHostWorkspaceUi";

const subscribeNothing = () => () => {};
const readNoChoice = () => null;

/** Whether the shared Active Hosts dialog is open. */
export function useActiveHostsDialogOpen(): boolean {
  return useSyncExternalStore(
    subscribeActiveHostsDialog,
    readActiveHostsDialogOpen,
    readActiveHostsDialogOpen,
  );
}

/** Saved-host id of the workspace host the user last worked on. */
export function useLastActiveWorkspaceHostId(): string | null {
  return useSyncExternalStore(
    subscribeLastActiveWorkspaceHost,
    readLastActiveWorkspaceHostId,
    readLastActiveWorkspaceHostId,
  );
}

/**
 * The sidebar Recent scope. Until the user chooses, the merged Inbox shows
 * All active hosts and host-scoped routes show the current host.
 */
export function useMultiHostRecentScope(
  onMergedInbox: boolean,
  /** False while the workspace is off: observe nothing. */
  enabled = true,
): [MultiHostRecentScope, (scope: MultiHostRecentScope) => void] {
  const choice = useSyncExternalStore(
    enabled ? subscribeMultiHostRecentScope : subscribeNothing,
    enabled ? readMultiHostRecentScopeChoice : readNoChoice,
    enabled ? readMultiHostRecentScopeChoice : readNoChoice,
  );
  return [
    choice ?? (onMergedInbox ? "all" : "current"),
    setMultiHostRecentScope,
  ];
}
