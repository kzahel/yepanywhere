import { useMemo, useSyncExternalStore } from "react";
import {
  type ClientSummarySourceKey,
  useClientSummarySourceKey,
} from "../lib/clientSummarySourceKey";
import {
  createLocalStorageValue,
  type LocalStorageValueStore,
} from "../lib/localStorageValue";

const stores = new Map<string, LocalStorageValueStore<boolean>>();

function includeHiddenStore(sourceKey: ClientSummarySourceKey) {
  let store = stores.get(sourceKey);
  if (!store) {
    store = createLocalStorageValue<boolean>(
      `yep-anywhere-inbox-include-hidden:${encodeURIComponent(sourceKey)}`,
      false,
      (raw) => (raw === "true" ? true : raw === "false" ? false : undefined),
    );
    stores.set(sourceKey, store);
  }
  return store;
}

/**
 * Whether the Inbox shows sessions their Inbox visibility hides, remembered
 * separately for each server source. Callers apply it only to servers that
 * advertise `session-labels`.
 */
export function useInboxIncludeHiddenForSource(
  sourceKey: ClientSummarySourceKey,
) {
  const store = useMemo(() => includeHiddenStore(sourceKey), [sourceKey]);
  const value = useSyncExternalStore(store.subscribe, store.read, store.read);
  return [value, store.set] as const;
}

export function useInboxIncludeHidden() {
  return useInboxIncludeHiddenForSource(useClientSummarySourceKey());
}
