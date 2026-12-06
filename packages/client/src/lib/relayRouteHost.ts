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

/** The saved relay host that route state names for this relay username. */
export function readRelayRouteHost(
  state: unknown,
  relayUsername: string | undefined,
): SavedHost | null {
  const hostId =
    state && typeof state === "object" && "hostId" in state
      ? (state as { hostId: unknown }).hostId
      : null;
  if (typeof hostId !== "string" || !relayUsername) return null;
  const host = getHostById(hostId);
  return host?.mode === "relay" && host.relayUsername === relayUsername
    ? host
    : null;
}
