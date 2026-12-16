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

function includeHiddenStore(scope: string) {
  let store = stores.get(scope);
  if (!store) {
    store = createLocalStorageValue<boolean>(
      `yep-anywhere-inbox-include-hidden:${encodeURIComponent(scope)}`,
      false,
      (raw) => (raw === "true" ? true : raw === "false" ? false : undefined),
    );
    stores.set(scope, store);
  }
  return store;
}

/**
 * A remembered Show hidden choice for one storage scope. Callers apply it
 * only to servers that advertise `session-labels`.
 */
export function useInboxIncludeHiddenForScope(scope: string) {
  const store = useMemo(() => includeHiddenStore(scope), [scope]);
  const value = useSyncExternalStore(store.subscribe, store.read, store.read);
  return [value, store.set] as const;
}

/**
 * Whether the Inbox shows sessions their Inbox visibility hides, remembered
 * separately for each server source.
 */
export function useInboxIncludeHiddenForSource(
  sourceKey: ClientSummarySourceKey,
) {
  return useInboxIncludeHiddenForScope(sourceKey);
}

export function useInboxIncludeHidden() {
  return useInboxIncludeHiddenForSource(useClientSummarySourceKey());
}
