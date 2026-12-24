import type { ConnectionState } from "./ws-relay-connection-state.js";
import { shouldMarkInternalWsAuthenticated } from "./ws-transport-auth.js";

const MAX_ACTIVE_REQUESTS = 256;
const MAX_REQUEST_ID_LENGTH = 256;

// Only active requests count toward the per-connection limit. An aborted slot
// stays occupied until its handler settles, even if the route ignores abort.
const activeRequests = new WeakMap<
  ConnectionState,
  Map<string, AbortController>
>();

export function isRelayRequestCancelId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_REQUEST_ID_LENGTH
  );
}

export function trackRelayRequest(
  connection: ConnectionState,
  id: string,
): AbortController | "duplicate" | "busy" | undefined {
  if (!shouldMarkInternalWsAuthenticated(connection)) return;
  let requests = activeRequests.get(connection);
  if (!requests) {
    requests = new Map();
    activeRequests.set(connection, requests);
  }
  if (requests.has(id)) return "duplicate";
  if (requests.size >= MAX_ACTIVE_REQUESTS) return "busy";
  const controller = new AbortController();
  requests.set(id, controller);
  return controller;
}

export function finishRelayRequest(
  connection: ConnectionState,
  id: string,
): void {
  const requests = activeRequests.get(connection);
  requests?.delete(id);
  if (!requests?.size) activeRequests.delete(connection);
}

export function cancelRelayRequest(
  connection: ConnectionState,
  id: string,
): boolean {
  const controller = activeRequests.get(connection)?.get(id);
  if (!controller || controller.signal.aborted) return false;
  controller.abort();
  return true;
}

export function abortRelayRequests(connection: ConnectionState): void {
  const requests = activeRequests.get(connection);
  activeRequests.delete(connection);
  for (const controller of requests?.values() ?? []) controller.abort();
}
