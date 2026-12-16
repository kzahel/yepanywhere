import { useMemo, useSyncExternalStore } from "react";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import {
  type InboxCreationFilter,
  parseInboxCreationFilter,
} from "../lib/inboxFilters";
import {
  createLocalStorageValue,
  type LocalStorageValueStore,
} from "../lib/localStorageValue";

export type { InboxCreationFilter } from "../lib/inboxFilters";

const stores = new Map<string, LocalStorageValueStore<InboxCreationFilter>>();

function filterStore(scope: string) {
  let store = stores.get(scope);
  if (!store) {
    store = createLocalStorageValue<InboxCreationFilter>(
      `yep-anywhere-inbox-created-via:${encodeURIComponent(scope)}`,
      "all",
      parseInboxCreationFilter,
    );
    stores.set(scope, store);
  }
  return store;
}

/** A remembered Inbox creation filter for one storage scope. */
export function useInboxCreationFilterForScope(scope: string) {
  const store = useMemo(() => filterStore(scope), [scope]);
  const filter = useSyncExternalStore(store.subscribe, store.read, store.read);
  return [filter, store.set] as const;
}

/** Remember the Inbox's creation filter separately for each server source. */
export function useInboxCreationFilter() {
  return useInboxCreationFilterForScope(useClientSummarySourceKey());
}
