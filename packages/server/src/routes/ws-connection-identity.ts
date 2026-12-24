import type { ConnectionState } from "./ws-relay-connection-state.js";
import { hasEstablishedSrpTransport } from "./ws-transport-auth.js";

/**
 * The limited user this socket acts for, or null for the superuser. It decides
 * what the socket may subscribe to, which activity events reach it, whose draft
 * store its uploads enter, and whether its rendering may look up host paths.
 *
 * The identity is the SRP one once its proof established the transport, else
 * the direct login bound at upgrade; an `srp_hello` identity still awaiting its
 * proof counts for nothing. The owner's relay identity is the superuser only
 * when SRP proved it: a limited user may hold the same name, and logs in with
 * it directly as themselves. The tunneled routes resolve both the same way.
 */
export function limitedIdentityForConnection(
  connState: ConnectionState,
  superuserIdentity: string | null,
): string | null {
  if (!hasEstablishedSrpTransport(connState)) {
    return connState.directLoginUsername;
  }
  return connState.username === superuserIdentity ? null : connState.username;
}
