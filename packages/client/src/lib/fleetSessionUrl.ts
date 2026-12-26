/**
 * Browser addresses for sessions on another paired server. A peer's page is
 * that server's own web UI, reached the way this tab reaches its server:
 * through the relay when this tab is on the relay, directly otherwise.
 */
import { isValidRelayUsername } from "@yep-anywhere/shared";
import { getRelayBasePath, RELAY_ROUTE_PREFIX } from "./remoteRoutePaths";

/** How this tab is viewing its own server. */
export interface FleetViewer {
  /** The relay base path of the server being viewed; "" when direct. */
  basePath: string;
  /** The origin serving this client. */
  origin: string;
  /** Whether that origin serves `/-/relay/<user>` routes. */
  servesRelayRoutes: boolean;
  /** Router path to browser path (basename or hash routing). */
  browserPath?: (routerPath: string) => string;
}

/** The link hints a host or a peer launcher carries. */
export interface FleetWebTarget {
  relayUsername?: string;
  directUrl?: string;
}

function isRelayViewer(viewer: FleetViewer): boolean {
  return viewer.basePath.startsWith(`${RELAY_ROUTE_PREFIX}/`);
}

/** Only an http(s) origin is a link; anything else is not followed. */
function directBaseUrl(directUrl: string | undefined): string | null {
  if (!directUrl) return null;
  try {
    const url = new URL(directUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function relayBaseUrl(
  relayUsername: string | undefined,
  viewer: FleetViewer,
): string | null {
  // Anything else, such as "..", could leave the relay route.
  if (!relayUsername || !isValidRelayUsername(relayUsername)) return null;
  if (!isRelayViewer(viewer) && !viewer.servesRelayRoutes) return null;
  const path = getRelayBasePath(relayUsername);
  return `${viewer.origin}${viewer.browserPath?.(path) ?? path}`;
}

/**
 * Where a peer's web UI lives for this viewer, without a trailing slash, or
 * null when no address is known. A relay viewer prefers the relay route and a
 * direct viewer the peer's direct origin, each falling back to the other.
 */
export function fleetHostBaseUrl(
  target: FleetWebTarget | undefined,
  viewer: FleetViewer,
): string | null {
  const relay = relayBaseUrl(target?.relayUsername, viewer);
  const direct = directBaseUrl(target?.directUrl);
  return isRelayViewer(viewer) ? (relay ?? direct) : (direct ?? relay);
}

function sessionPath(projectId: string, sessionId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export type FleetSessionLink =
  /** A session on the server being viewed: an in-app router path. */
  | { kind: "local"; to: string }
  /** A session on a peer: an absolute URL for a new tab. */
  | { kind: "external"; href: string }
  /** A peer session with no known web address. */
  | { kind: "none" };

/** The link for one Fleet Inbox row. */
export function fleetSessionLink(
  session: { projectId: string; sessionId: string },
  host: { local: boolean; webTarget?: FleetWebTarget } | undefined,
  viewer: FleetViewer,
): FleetSessionLink {
  const path = sessionPath(session.projectId, session.sessionId);
  if (host?.local) return { kind: "local", to: `${viewer.basePath}${path}` };
  const base = fleetHostBaseUrl(host?.webTarget, viewer);
  return base ? { kind: "external", href: `${base}${path}` } : { kind: "none" };
}

/**
 * The page for a peer launcher. A launcher names a session but not its
 * project, and a session page needs both, so without a project this opens the
 * launching server's Inbox, where that session is listed while it is live.
 */
export function peerLauncherUrl(
  peer: FleetWebTarget & { sessionId: string; projectId?: string },
  viewer: FleetViewer,
): string | null {
  const base = fleetHostBaseUrl(peer, viewer);
  if (!base) return null;
  return peer.projectId
    ? `${base}${sessionPath(peer.projectId, peer.sessionId)}`
    : `${base}/inbox`;
}
