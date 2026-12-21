import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { useServerSettings } from "./useServerSettings";
import { useVersion } from "./useVersion";

/**
 * Where the indexed Media gallery stands for this source:
 * - `loading`: the capability or the setting is not yet known;
 * - `unsupported`: the server does not advertise the gallery;
 * - `disabled`: supported, but the operator has not opted in, so the
 *   `/api/media` routes would refuse every request with 403;
 * - `enabled`: supported and opted in through Settings → Storage.
 */
export type MediaGalleryAvailability =
  | "loading"
  | "unsupported"
  | "disabled"
  | "enabled";

export function useMediaGalleryAvailability(): MediaGalleryAvailability {
  const { version, loading: versionLoading } = useVersion();
  const { settings, isLoading: settingsLoading } = useServerSettings();
  if (!serverHasCapability(version, SERVER_CAPABILITIES.mediaGallery)) {
    return versionLoading ? "loading" : "unsupported";
  }
  if (settings?.mediaGallery?.enabled === true) return "enabled";
  // A settings read that failed leaves the gallery off: its routes would
  // refuse anyway, and the entry points stay hidden rather than flashing.
  return !settings && settingsLoading ? "loading" : "disabled";
}

/** Whether indexed Media gallery entry points may be shown and queried. */
export function useMediaGalleryEnabled(): boolean {
  return useMediaGalleryAvailability() === "enabled";
}
