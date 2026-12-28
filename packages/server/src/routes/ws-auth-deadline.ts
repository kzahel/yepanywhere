import type {
  ConnectionState,
  WSAdapter,
} from "./ws-relay-connection-state.js";

/** How long a socket that needs an SRP login may go without one. */
export const AUTHENTICATION_DEADLINE_MS = 30_000;

/**
 * Close a socket that has not logged in by the deadline. Any peer may open one
 * without a credential while Remote Access is enabled, so an idle one must not
 * hold server resources for as long as it likes.
 */
export function startAuthenticationDeadline(
  ws: WSAdapter,
  connState: ConnectionState,
): void {
  clearAuthenticationDeadline(connState);
  const timer = setTimeout(() => {
    connState.authenticationDeadline = undefined;
    ws.close(4008, "Authentication timeout");
  }, AUTHENTICATION_DEADLINE_MS);
  timer.unref?.();
  connState.authenticationDeadline = timer;
}

/** Stop the deadline, reporting whether one was running. */
export function clearAuthenticationDeadline(
  connState: ConnectionState,
): boolean {
  if (!connState.authenticationDeadline) return false;
  clearTimeout(connState.authenticationDeadline);
  connState.authenticationDeadline = undefined;
  return true;
}
