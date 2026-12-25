import { DEFAULT_RELAY_CHANNEL, type RelayChannel } from "@yep-anywhere/shared";
import { debugLog } from "../diagnostics/debugLog";
import { openRelayClientSocket } from "./RelayClientSocket";
import type { RelaySocketFactory } from "./secureConnectionTypes";
import type { SecureConnectionSocket } from "./SecureConnectionSocket";

/**
 * Open a relay socket paired with the server. A socket that arrives after the
 * caller's lifetime ended is closed, never handed back, so a reconnect still
 * opening when its connection closes cannot outlive it.
 */
export async function connectRelaySocket(
  relayUrl: string,
  relayUsername: string,
  channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  openSocket: RelaySocketFactory = openRelayClientSocket,
  signal?: AbortSignal,
): Promise<SecureConnectionSocket> {
  const ws = await openSocket({
    relayUrl,
    relayUsername,
    channel,
    signal,
    onOpen: () => {
      debugLog(
        `[SecureConnection] Relay connected, sending client_connect (${channel})`,
      );
    },
  });
  if (signal?.aborted) {
    ws.close();
    signal.throwIfAborted();
  }
  debugLog("[SecureConnection] Relay paired with server");
  return ws;
}
