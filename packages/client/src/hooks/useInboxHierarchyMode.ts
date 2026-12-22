import { useMemo, useSyncExternalStore } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import {
  createLocalStorageValue,
  type LocalStorageValueStore,
} from "../lib/localStorageValue";

export type InboxHierarchyMode = "flat" | "grouped";

const stores = new Map<string, LocalStorageValueStore<InboxHierarchyMode>>();

function modeStore(sourceKey: string) {
  let store = stores.get(sourceKey);
  if (!store) {
    store = createLocalStorageValue<InboxHierarchyMode>(
      `yep-anywhere-inbox-hierarchy-mode:${encodeURIComponent(sourceKey)}`,
      "flat",
      (raw) => (raw === "flat" || raw === "grouped" ? raw : undefined),
    );
    stores.set(sourceKey, store);
  }
  return store;
}

/** Remember the Inbox's Flat or Grouped choice for each server source. */
export function useInboxHierarchyMode() {
  const sourceKey = useClientSummarySourceKey();
  const store = useMemo(() => modeStore(sourceKey), [sourceKey]);
  const mode = useSyncExternalStore(store.subscribe, store.read, store.read);
  return [mode, store.set] as const;
}
