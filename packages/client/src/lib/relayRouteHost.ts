/**
 * Saved-host identity carried in relay route history state
 * (docs/tactical/203). A relay URL names its host only by relay username,
 * which two saved hosts on different relays or accounts may share; links
 * from multi-host surfaces add the saved host id so the relay gate connects
 * to the host the user picked.
 */
import { getHostById, type SavedHost } from "./hostStorage";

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
