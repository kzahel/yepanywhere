import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const store = createLocalStorageBoolean(
  UI_KEYS.routerDashboardSidebarEnabled,
  false,
);

export function useRouterDashboardSidebar() {
  const routerDashboardSidebarEnabled = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );
  return {
    routerDashboardSidebarEnabled,
    setRouterDashboardSidebarEnabled: store.set,
  };
}
