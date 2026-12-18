import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const store = createLocalStorageBoolean(
  UI_KEYS.sidebarNestCreatedSessionsEnabled,
  false,
);

export function useSidebarNestCreatedSessions() {
  const sidebarNestCreatedSessionsEnabled = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );
  return {
    sidebarNestCreatedSessionsEnabled,
    setSidebarNestCreatedSessionsEnabled: store.set,
  };
}

export const getSidebarNestCreatedSessionsEnabled = store.read;
