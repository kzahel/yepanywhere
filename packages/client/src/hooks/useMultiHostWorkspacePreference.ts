import { useSyncExternalStore } from "react";
import {
  readMultiHostWorkspaceEnabled,
  readMultiHostWorkspacePreferences,
  setMultiHostWorkspaceEnabled,
  setMultiHostWorkspaceHostIds,
  subscribeMultiHostWorkspaceEnabled,
  subscribeMultiHostWorkspacePreferences,
} from "../lib/multiHostWorkspacePreference";

export {
  MULTI_HOST_WORKSPACE_DEFAULT_HOST_LIMIT,
  readMultiHostWorkspacePreferences,
  selectMultiHostWorkspaceHosts,
  setMultiHostWorkspaceEnabled,
  setMultiHostWorkspaceHostIds,
} from "../lib/multiHostWorkspacePreference";
export type { MultiHostWorkspacePreferences } from "../lib/multiHostWorkspacePreference";

/** Experimental multi-host workspace opt-in and checked-host selection. */
export function useMultiHostWorkspacePreference() {
  const preferences = useSyncExternalStore(
    subscribeMultiHostWorkspacePreferences,
    readMultiHostWorkspacePreferences,
    readMultiHostWorkspacePreferences,
  );
  return {
    enabled: preferences.enabled,
    hostIds: preferences.hostIds,
    setEnabled: setMultiHostWorkspaceEnabled,
    setHostIds: setMultiHostWorkspaceHostIds,
  };
}

const subscribeNothing = () => () => {};
const readDisabled = () => false;

/**
 * The opt-in, observed only where the workspace exists. Local and native
 * modes pass `false` and subscribe to nothing.
 */
export function useMultiHostWorkspaceEnabled(available: boolean): boolean {
  return useSyncExternalStore(
    available ? subscribeMultiHostWorkspaceEnabled : subscribeNothing,
    available ? readMultiHostWorkspaceEnabled : readDisabled,
    available ? readMultiHostWorkspaceEnabled : readDisabled,
  );
}
