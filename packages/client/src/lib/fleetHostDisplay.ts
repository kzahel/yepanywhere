/** How a paired server is named and marked wherever a row mentions one. */

/** Stands in for a server that has no emoji of its own. */
const FLEET_HOST_ICON_FALLBACK = "🖥️";

export interface FleetHostDisplay {
  icon?: string;
  label?: string;
  hostname?: string;
}

export function fleetHostIcon(host: FleetHostDisplay | undefined): string {
  return host?.icon?.trim() || FLEET_HOST_ICON_FALLBACK;
}

/** The server's label, else its hostname, else `fallback`. */
export function fleetHostName(
  host: FleetHostDisplay | undefined,
  fallback: string,
): string {
  return host?.label?.trim() || host?.hostname?.trim() || fallback;
}

/** A peer launcher's remembered server details, as a host to display. */
export function peerLauncherHost(peer: {
  serverIcon?: string;
  serverLabel?: string;
  serverHostname?: string;
}): FleetHostDisplay {
  return {
    icon: peer.serverIcon,
    label: peer.serverLabel,
    hostname: peer.serverHostname,
  };
}
