import type { SourceTransport } from "./transport/types";
import type { ArtifactViewerStatus } from "@yep-anywhere/shared";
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
  config?: ArtifactViewerStatus,
) {
  if (
    !config?.localOrigin ||
    transport.kind !== "localhost" ||
    artifactAudience(window.location.hostname) !== "local"
  )
    return false;
  try {
    const url = new URL(config.localOrigin);
    // Like ArtifactServer.isLocalHost, classify a shared host as public.
    return (
      (!config.publicOrigin ||
        new URL(config.publicOrigin).host !== url.host) &&
      url.hostname === "artifacts.localhost" &&
      (url.protocol === "http:" || url.protocol === "https:")
    );
  } catch {
    return false;
  }
}
