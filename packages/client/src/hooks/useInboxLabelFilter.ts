import { useMemo, useSyncExternalStore } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import {
  parseInboxLabelFilter,
  serializeInboxLabelFilter,
} from "../lib/inboxFilters";
import {
  createLocalStorageValue,
  type LocalStorageValueStore,
} from "../lib/localStorageValue";

const stores = new Map<string, LocalStorageValueStore<string>>();

function labelFilterStore(scope: string) {
  let store = stores.get(scope);
  if (!store) {
    // The selection is stored as canonical JSON so the store keeps a
    // primitive snapshot and equal selections compare equal.
    store = createLocalStorageValue<string>(
      `yep-anywhere-inbox-labels:${encodeURIComponent(scope)}`,
      "[]",
      (raw) => serializeInboxLabelFilter(parseInboxLabelFilter(raw)),
    );
    stores.set(scope, store);
  }
  return store;
}

/** A remembered Inbox label selection for one storage scope. */
export function useInboxLabelFilterForScope(scope: string) {
  const store = useMemo(() => labelFilterStore(scope), [scope]);
  const raw = useSyncExternalStore(store.subscribe, store.read, store.read);
  const labels = useMemo(() => parseInboxLabelFilter(raw), [raw]);
  const setLabels = useMemo(
    () => (next: readonly string[]) =>
      store.set(serializeInboxLabelFilter(next)),
    [store],
  );
  return [labels, setLabels] as const;
}

/** Remember the Inbox's label filter separately for each server source. */
export function useInboxLabelFilter() {
  return useInboxLabelFilterForScope(useClientSummarySourceKey());
}
