import type { SourceTransport } from "./transport/types";
import { artifactAudience } from "./artifactPreview";
import { createLocalStorageBoolean } from "./localStorageValue";
import { UI_KEYS } from "./storageKeys";

export const autoRunLocalHtmlPreview = createLocalStorageBoolean(
  UI_KEYS.autoRunLocalHtmlPreview,
  false,
);

/** The local switch never authorizes a relay or a custom artifact host. */
export function isLocalHtmlPreview(
  transport: SourceTransport,
  origin?: string,
) {
  if (
    !origin ||
    transport.kind !== "localhost" ||
    artifactAudience(window.location.hostname) !== "local"
  )
    return false;
  try {
    const url = new URL(origin);
    return (
      url.hostname === "artifacts.localhost" &&
      (url.protocol === "http:" || url.protocol === "https:")
    );
  } catch {
    return false;
  }
}
