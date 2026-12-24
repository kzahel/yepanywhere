import { useSyncExternalStore } from "react";
import {
  readMultiHostWorkspaceEnabled,
  subscribeMultiHostWorkspaceEnabled,
} from "../lib/multiHostWorkspacePreference";

export { setMultiHostWorkspaceEnabled } from "../lib/multiHostWorkspacePreference";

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
