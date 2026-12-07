/**
 * Saved-host identity carried in relay route history state
 * (docs/tactical/203). A relay URL names its host only by relay username,
 * which two saved hosts on different relays or accounts may share; links
 * from multi-host surfaces add the saved host id so the relay gate connects
 * to the host the user picked. A new tab has no history state, so links it
 * opens carry the id in a `?host=` query parameter instead.
 */
import { getHostById, type SavedHost } from "./hostStorage";

/** Query parameter naming the saved host id on a relay route. */
export const RELAY_ROUTE_HOST_PARAM = "host";

export interface RelayRouteHostState {
  hostId: string;
}

export function relayRouteHostState(hostId: string): RelayRouteHostState {
  return { hostId };
}

function routeStateHostId(state: unknown): string | null {
  const hostId =
    state && typeof state === "object" && "hostId" in state
      ? (state as { hostId: unknown }).hostId
      : null;
  return typeof hostId === "string" ? hostId : null;
}

/**
 * The saved host id of the current entry, for a navigation within the same
 * host's page (a query or category change). History entries that drop it
 * would let Back or Forward reopen another saved host behind the same relay
 * username. Only the host id carries over, never one-shot page state.
 */
export function preservedRelayRouteState(
  state: unknown,
): RelayRouteHostState | undefined {
  const hostId = routeStateHostId(state);
  return hostId ? relayRouteHostState(hostId) : undefined;
}

/** The saved relay host that route state names for this relay username. */
export function readRelayRouteHost(
  state: unknown,
  relayUsername: string | undefined,
): SavedHost | null {
  const hostId = routeStateHostId(state);
  if (!hostId || !relayUsername) return null;
  const host = getHostById(hostId);
  return host?.mode === "relay" && host.relayUsername === relayUsername
    ? host
    : null;
}

/**
 * The saved relay host a relay location names: its route state, else a
 * `?host=` parameter (a link opened in a new tab). Either must match the
 * route's relay username.
 */
export function readRelayRouteHostFromLocation(
  location: { state: unknown; search?: string },
  relayUsername: string | undefined,
): SavedHost | null {
  const hostId = new URLSearchParams(location.search ?? "").get(
    RELAY_ROUTE_HOST_PARAM,
  );
  return (
    readRelayRouteHost(location.state, relayUsername) ??
    (hostId ? readRelayRouteHost({ hostId }, relayUsername) : null)
  );
}

/**
 * `href` with the route state's saved host id as a `?host=` parameter: for a
 * new tab, which has no history state, and for rendered links whose relay
 * username several saved hosts share, so a copied link or the browser's own
 * "open in new tab" still names the host. Other same-tab links keep the
 * canonical URL and carry the id in route state.
 */
export function relayRouteHostHref(href: string, state: unknown): string {
  const hostId = routeStateHostId(state);
  if (!hostId) return href;
  const url = new URL(href, "http://relay.invalid");
  url.searchParams.set(RELAY_ROUTE_HOST_PARAM, hostId);
  return `${url.pathname}${url.search}${url.hash}`;
}
