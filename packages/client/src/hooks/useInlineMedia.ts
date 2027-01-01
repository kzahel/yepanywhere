import { useSyncExternalStore } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { createLocalStorageBoolean } from "../lib/localStorageValue";
import { UI_KEYS } from "../lib/storageKeys";

const store = createLocalStorageBoolean(
  UI_KEYS.inlineMediaExpandedByDefault,
  false,
);
const galleryStore = createLocalStorageBoolean(
  UI_KEYS.compactMultiImageGalleries,
  true,
);

export const setInlineMediaExpandedPreference = store.set;

export function useInlineMedia() {
  const storedExpandedByDefault = useSyncExternalStore(
    store.subscribe,
    store.read,
    store.read,
  );
  // A public share is read for what the session showed, and its viewers have no
  // settings page, so its images start expanded. Its video and audio come from
  // someone's machine and may be dozens of recordings: each waits to be asked.
  const inShare = usePublicShareContext() !== null;
  const inlineMediaExpandedByDefault = inShare || storedExpandedByDefault;
  const inlinePlayersExpandedByDefault = !inShare && storedExpandedByDefault;
  const compactMultiImageGalleries = useSyncExternalStore(
    galleryStore.subscribe,
    galleryStore.read,
    galleryStore.read,
  );
  return {
    compactMultiImageGalleries,
    inlineMediaExpandedByDefault,
    inlinePlayersExpandedByDefault,
    setCompactMultiImageGalleries: galleryStore.set,
    setInlineMediaExpandedByDefault: store.set,
  };
}
