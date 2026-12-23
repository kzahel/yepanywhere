import type { ArtifactViewerStatus } from "@yep-anywhere/shared";
import { isLoopbackHostname } from "@yep-anywhere/shared/transcript/localAppUrls";

/**
 * The URL a framed artifact may have opened in a new tab: a file of the same
 * grant the frame was given, plain or as an explicit download. Anything else,
 * including another grant or origin, is refused with `undefined`.
 */
export function artifactTabUrl(
  requested: string,
  grantUrl: string,
): string | undefined {
  let url: URL;
  let grant: URL;
  try {
    url = new URL(requested);
    grant = new URL(grantUrl);
  } catch {
    return;
  }
  const token = /^\/a\/[A-Za-z0-9_-]+\//.exec(grant.pathname)?.[0];
  if (
    !token ||
    url.origin !== grant.origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(token) ||
    url.pathname.length === token.length ||
    !["", "?download=true"].includes(url.search)
  )
    return;
  url.hash = "";
  return url.href;
}

/**
 * The URL a framed project app may have opened in a new tab: a page of the
 * app's own origin, the hand-off page's plain address. A private app's view
 * link carries its access in `ya_access`, which a new tab needs and the
 * hand-off page drops, so the view's own token is put back.
 */
export function appTabUrl(
  requested: string,
  viewUrl: string,
): string | undefined {
  let url: URL;
  let view: URL;
  try {
    url = new URL(requested);
    view = new URL(viewUrl);
  } catch {
    return;
  }
  if (
    url.origin !== view.origin ||
    url.username ||
    url.password ||
    url.search !== ""
  )
    return;
  url.hash = "";
  const access = view.searchParams.get("ya_access");
  if (access) url.searchParams.set("ya_access", access);
  return url.href;
}

export function artifactAudience(hostname: string): "local" | "public" {
  return isLoopbackHostname(hostname) ? "local" : "public";
}

export function artifactOrigin(
  config: ArtifactViewerStatus,
  audience: "local" | "public",
  clientUrl: string,
): string | undefined {
  const value = audience === "local" ? config.localOrigin : config.publicOrigin;
  if (!value) return;
  const origin = new URL(value);
  const client = new URL(clientUrl);
  if (
    origin.hostname === client.hostname ||
    !["http:", "https:"].includes(origin.protocol) ||
    (client.protocol === "https:" && origin.protocol !== "https:")
  )
    return;
  return origin.origin;
}

/** Only configured, isolated grant URLs are eligible for in-session viewing. */
export function isArtifactLink(
  href: string,
  config: ArtifactViewerStatus | undefined,
  clientUrl: string,
): boolean {
  if (!config) return false;
  let url: URL;
  try {
    url = new URL(href, clientUrl);
  } catch {
    return false;
  }
  return (
    !url.username &&
    !url.password &&
    /^\/a\/[A-Za-z0-9_-]+\/.+/.test(url.pathname) &&
    (["local", "public"] as const).some(
      (audience) => url.origin === artifactOrigin(config, audience, clientUrl),
    )
  );
}

/** No YA transport, credentials, grant token, or referrer crosses this probe. */
export async function probeArtifactOrigin(
  origin: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(`${origin}/health`, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok || (await response.json()).artifactViewer !== 1) {
    throw new Error("Artifact origin is unavailable");
  }
}
