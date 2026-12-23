import type { ConnectionState, RelayHandlerDeps } from "./ws-relay-handlers.js";
import { hasEstablishedSrpTransport } from "./ws-transport-auth.js";

/**
 * The identity whose grants govern what this socket may subscribe to: the
 * SRP identity once its proof established the transport, else the direct
 * login bound at upgrade. Null means the superuser. An `srp_hello` identity
 * that is still awaiting proof counts for nothing.
 */
export function authenticatedConnectionIdentity(
  connState: ConnectionState,
): string | null {
  if (hasEstablishedSrpTransport(connState)) return connState.username;
  return connState.directLoginUsername;
}

/**
 * The account whose draft-staging store this socket's uploads enter: the
 * limited username, or null for the superuser. The owner's relay identity is
 * the superuser, exactly as the tunneled routes resolve it, so a draft staged
 * here is the one those routes validate, materialize, and queue.
 */
export function draftStagingOwnerForConnection(
  connState: ConnectionState,
  superuserIdentity: string | null,
): string | null {
  const identity = authenticatedConnectionIdentity(connState);
  if (
    identity !== null &&
    hasEstablishedSrpTransport(connState) &&
    identity === superuserIdentity
  ) {
    return null;
  }
  return identity;
}

/**
 * The host-path probe this socket's rendering may use: none for a limited
 * user, to whom a linked host path would disclose that the file exists.
 */
export function hostPathResolverForConnection(
  connState: ConnectionState,
  deps: Pick<
    RelayHandlerDeps,
    "remoteAccessService" | "resolveAbsoluteFilePaths"
  >,
): RelayHandlerDeps["resolveAbsoluteFilePaths"] {
  const superuserIdentity = deps.remoteAccessService?.getUsername() ?? null;
  return draftStagingOwnerForConnection(connState, superuserIdentity) === null
    ? deps.resolveAbsoluteFilePaths
    : undefined;
}
