import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const store = createLocalStorageBoolean(UI_KEYS.steersWhereReceived, true);

/** Browser-local: show steers where the agent received them, not where sent. */
export function useSteerPlacement() {
  const steersWhereReceived = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );
  return { steersWhereReceived, setSteersWhereReceived: store.set };
}
