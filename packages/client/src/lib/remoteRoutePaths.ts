import { isValidRelayUsername } from "@yep-anywhere/shared";

import {
  isDirectAppRouteSegment,
  isReservedRemoteRouteSegment,
} from "./remoteRouteSegments";

export {
  isDirectAppRouteSegment,
  isReservedRemoteRouteSegment,
} from "./remoteRouteSegments";

export interface RemoteRouteLocationParts {
  pathname: string;
  search?: string;
  hash?: string;
}

export const RELAY_ROUTE_PREFIX = "/-/relay";

/** The experimental merged Inbox across active hosts (docs/tactical/203). */
export const MULTI_HOST_INBOX_PATH = "/-/inbox";

/** The merged Inbox's host filter: a saved host id (or unambiguous username). */
export const MULTI_HOST_INBOX_HOST_PARAM = "host";

export function isMultiHostInboxPath(pathname: string): boolean {
  return (
    pathname === MULTI_HOST_INBOX_PATH ||
    pathname === `${MULTI_HOST_INBOX_PATH}/`
  );
}

function isDirectAppRoutePath(pathname: string): boolean {
  if (pathname === "/") return true;
  const firstSegment = pathname.split("/")[1];
  return firstSegment ? isDirectAppRouteSegment(firstSegment) : false;
}

/**
 * Whether the route's gate reuses the tab's current connection: relay and
 * direct app routes and the merged Inbox. Login, share and other routes
 * leave it unused.
 */
export function routeReusesConnection(pathname: string): boolean {
  return (
    isMultiHostInboxPath(pathname) ||
    isDirectAppRoutePath(pathname) ||
    getRelayUsernameFromRoute(pathname) !== null
  );
}

export function getRelayBasePath(relayUsername: string): string {
  return `${RELAY_ROUTE_PREFIX}/${encodeURIComponent(relayUsername)}`;
}

function formatRouteTarget(location: RemoteRouteLocationParts): string {
  return `${location.pathname}${location.search ?? ""}${location.hash ?? ""}`;
}

function parseSafeRouteTarget(
  target: string | null | undefined,
): RemoteRouteLocationParts | null {
  if (
    !target?.startsWith("/") ||
    target.startsWith("//") ||
    target.includes("\\")
  ) {
    return null;
  }

  try {
    const base = new URL("https://yep.invalid/");
    if (new URL(target, base).origin !== base.origin) return null;
  } catch {
    return null;
  }

  const hashIndex = target.indexOf("#");
  const beforeHash = hashIndex === -1 ? target : target.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : target.slice(hashIndex);
  const searchIndex = beforeHash.indexOf("?");
  const pathname =
    searchIndex === -1 ? beforeHash : beforeHash.slice(0, searchIndex);
  const search = searchIndex === -1 ? "" : beforeHash.slice(searchIndex);

  return { pathname: pathname || "/", search, hash };
}

function getRelayRouteTarget(
  location: RemoteRouteLocationParts,
  relayUsername: string,
): string {
  const pathname = location.pathname === "/" ? "/projects" : location.pathname;
  return `${getRelayBasePath(relayUsername)}${pathname}${location.search ?? ""}${location.hash ?? ""}`;
}

function decodeRelayUsernameSegment(
  encodedSegment: string | undefined,
): string | null {
  if (!encodedSegment) return null;

  try {
    const relayUsername = decodeURIComponent(encodedSegment);
    return isValidRelayUsername(relayUsername) ? relayUsername : null;
  } catch {
    return null;
  }
}

function getLegacyRelayUsername(pathname: string): string | null {
  const relayUsername = decodeRelayUsernameSegment(pathname.split("/")[1]);
  return relayUsername && !isReservedRemoteRouteSegment(relayUsername)
    ? relayUsername
    : null;
}

export function getRelayUsernameFromRoute(pathname: string): string | null {
  const segments = pathname.split("/");
  if (segments[1] === "-" && segments[2] === "relay") {
    return decodeRelayUsernameSegment(segments[3]);
  }
  return getLegacyRelayUsername(pathname);
}

export function getLegacyRelayRedirectTarget(
  location: RemoteRouteLocationParts,
): string | null {
  const relayUsername = getLegacyRelayUsername(location.pathname);
  if (!relayUsername) return null;

  const suffixIndex = location.pathname.indexOf("/", 1);
  const suffix =
    suffixIndex === -1 || location.pathname.slice(suffixIndex) === "/"
      ? "/projects"
      : location.pathname.slice(suffixIndex);
  return getRelayRouteTarget({ ...location, pathname: suffix }, relayUsername);
}

export function getRelayCanonicalRedirectTarget(
  location: RemoteRouteLocationParts,
  relayUsername: string | null | undefined,
): string | null {
  if (!relayUsername) return null;

  const relayBasePath = getRelayBasePath(relayUsername);
  if (
    location.pathname === relayBasePath ||
    location.pathname.startsWith(`${relayBasePath}/`)
  ) {
    return null;
  }

  if (isDirectAppRoutePath(location.pathname)) {
    return getRelayRouteTarget(location, relayUsername);
  }

  const legacyTarget = getLegacyRelayRedirectTarget(location);
  return getLegacyRelayUsername(location.pathname) === relayUsername
    ? legacyTarget
    : null;
}

export function getSafeRemoteReturnTarget(
  returnTo: string | null | undefined,
  relayUsername: string | null | undefined,
  options: {
    /** The multi-host workspace is on, so the merged Inbox is a target. */
    multiHostInbox?: boolean;
  } = {},
): string | null {
  const target = parseSafeRouteTarget(returnTo);
  if (!target) return null;

  if (target.pathname === "/login" || target.pathname.startsWith("/login/")) {
    return null;
  }

  if (isMultiHostInboxPath(target.pathname)) {
    return options.multiHostInbox ? formatRouteTarget(target) : null;
  }

  if (!relayUsername) {
    return isDirectAppRoutePath(target.pathname)
      ? formatRouteTarget(target)
      : null;
  }

  const canonicalTarget = getRelayCanonicalRedirectTarget(
    target,
    relayUsername,
  );
  if (canonicalTarget) return canonicalTarget;

  const relayBasePath = getRelayBasePath(relayUsername);
  const isActiveRelayTarget =
    target.pathname === relayBasePath ||
    target.pathname.startsWith(`${relayBasePath}/`);
  return isActiveRelayTarget ? formatRouteTarget(target) : null;
}

/**
 * An explicit relay sign-in/handoff must not land in another active source,
 * nor in another account on it: the form signs in as `as`, else as the relay
 * username, so a tab authenticated as a different principal stays on it.
 * Callers that do not know the authenticated principal omit it.
 */
export function matchesRelayLoginTarget(
  location: RemoteRouteLocationParts,
  currentRelayUsername: string | null,
  currentUrl: string | null,
  currentIdentity?: string | null,
): boolean {
  if (location.pathname !== "/login/relay") return true;
  const params = new URLSearchParams(location.search);
  const username = params.get("u");
  const relayUrl = params.get("r");
  const identity = params.get("as") || username;
  return (
    (!username || username === currentRelayUsername) &&
    (!relayUrl || relayUrl === currentUrl) &&
    (!identity || !currentIdentity || identity === currentIdentity)
  );
}
