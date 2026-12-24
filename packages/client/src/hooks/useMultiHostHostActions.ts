import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { getHostById } from "../lib/hostStorage";

/**
 * The existing relay login form for one saved host, returning to `returnTo`.
 * The saved SRP account rides along (`as`, as the relay gate sends it) so a
 * limited user's expired host never defaults to the owner account. Another
 * host's login form stays reachable while this tab is connected.
 */
export function multiHostSignInPath(hostId: string, returnTo: string): string {
  const host = getHostById(hostId);
  const params = new URLSearchParams();
  if (host?.relayUsername) params.set("u", host.relayUsername);
  if (host?.relayUrl) params.set("r", host.relayUrl);
  if (host?.srpUsername && host.srpUsername !== host.relayUsername) {
    params.set("as", host.srpUsername);
  }
  params.set("returnTo", returnTo);
  return `/login/relay?${params.toString()}`;
}

/** Sign-in and host-manager navigation shared by workspace surfaces. */
export function useMultiHostHostActions() {
  const navigate = useNavigate();
  const location = useLocation();
  const remote = useOptionalRemoteConnection();
  const returnTo = `${location.pathname}${location.search}`;

  const signIn = useCallback(
    (hostId: string) => navigate(multiHostSignInPath(hostId, returnTo)),
    [navigate, returnTo],
  );

  // The host picker redirects a connected tab back into the app, so step
  // the route off its borrowed connection first. A non-intentional
  // disconnect keeps every pooled host signed in and warm.
  const manageHosts = useCallback(() => {
    remote?.disconnect(false);
    void navigate("/login");
  }, [navigate, remote]);

  return { signIn, manageHosts };
}
