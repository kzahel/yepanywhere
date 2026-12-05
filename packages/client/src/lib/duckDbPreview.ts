import { useSyncExternalStore } from "react";
import { createLocalStorageBoolean } from "./localStorageValue";
import { UI_KEYS } from "./storageKeys";

export const duckDbPreview = createLocalStorageBoolean(
  UI_KEYS.duckDbPreview,
  true,
);

export function useDuckDbPreview() {
  return useSyncExternalStore(
    duckDbPreview.subscribe,
    duckDbPreview.read,
    duckDbPreview.read,
  );
}
