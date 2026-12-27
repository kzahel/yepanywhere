import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const store = createLocalStorageBoolean(
  UI_KEYS.startedSessionsRailEnabled,
  false,
);

/** Whether sessions a session started through v0 get a rail of their own. */
export function useStartedSessionsRail() {
  const startedSessionsRailEnabled = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );
  return {
    startedSessionsRailEnabled,
    setStartedSessionsRailEnabled: store.set,
  };
}
