import { useMemo, useSyncExternalStore } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import type { FleetLayout } from "../lib/fleetInboxHierarchy";
import {
  createLocalStorageValue,
  type LocalStorageValueStore,
} from "../lib/localStorageValue";

const stores = new Map<string, LocalStorageValueStore<FleetLayout>>();

function layoutStore(sourceKey: string) {
  let store = stores.get(sourceKey);
  if (!store) {
    store = createLocalStorageValue<FleetLayout>(
      `yep-anywhere-fleet-inbox-layout:${encodeURIComponent(sourceKey)}`,
      "grouped",
      (raw) => (raw === "flat" || raw === "grouped" ? raw : undefined),
    );
    stores.set(sourceKey, store);
  }
  return store;
}

/**
 * Remember the Fleet Inbox's Grouped or Flat choice for each hub. It starts
 * Grouped, because launches across servers are what the fleet view is for.
 */
export function useFleetInboxLayout() {
  const sourceKey = useClientSummarySourceKey();
  const store = useMemo(() => layoutStore(sourceKey), [sourceKey]);
  const layout = useSyncExternalStore(store.subscribe, store.read, store.read);
  return [layout, store.set] as const;
}
