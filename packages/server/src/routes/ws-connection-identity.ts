import type { RemoteAccessService } from "../remote-access/RemoteAccessService.js";
import type { ConnectionState } from "./ws-relay-connection-state.js";
import { hasEstablishedSrpTransport } from "./ws-transport-auth.js";

/**
 * Who this socket acts for: a limited user, or the superuser when
 * `limitedUser` is null. It decides what the socket may subscribe to, which
 * activity events reach it, whose draft store its uploads enter, and whether
 * its rendering may look up host paths. Null means its login has lost all
 * authority: an owner login whose password or username was since replaced.
 *
 * The identity is the SRP one once its proof established the transport, else
 * the direct login bound at upgrade; an `srp_hello` identity still awaiting its
 * proof counts for nothing. Whether an SRP login is the owner's was settled by
 * that proof. Comparing names here instead would promote a limited user's
 * socket when the owner later takes that name. The tunneled routes resolve
 * both the same way.
 */
export function connectionIdentity(
  connState: ConnectionState,
  remoteAccessService:
    | Pick<RemoteAccessService, "isCurrentOwnerLogin">
    | undefined,
): { limitedUser: string | null } | null {
  if (!hasEstablishedSrpTransport(connState)) {
    return { limitedUser: connState.directLoginUsername };
  }
  const { username, srpPrincipal } = connState;
  if (!username || !srpPrincipal) return null;
  if (srpPrincipal.kind === "limited") return { limitedUser: username };
  return remoteAccessService?.isCurrentOwnerLogin({
    username,
    principal: srpPrincipal,
  })
    ? { limitedUser: null }
    : null;
}
