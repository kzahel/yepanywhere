/**
 * Layout route for the experimental merged Inbox (`/-/inbox`,
 * docs/tactical/203).
 *
 * The route never dials. It borrows only a warm, checked workspace lease:
 * the route's current host, else the last active host, else the first
 * connected checked host, so the sidebar renders that host and host-scoped
 * links target it. When the borrowed host is unchecked (or the tab holds a
 * connection the workspace does not serve) it steps off that connection and
 * borrows another warm checked peer, or stands alone when none is ready.
 * Generic auto-resume waits while this route is shown, and the workspace UI
 * host releases the borrow when the user leaves for a route that does not
 * reuse the tab's connection. With the opt-in off this redirects to the
 * single-host Inbox.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Navigate, Outlet } from "react-router-dom";
import { StartupShell } from "../components/StartupShell";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useRemoteConnection } from "../contexts/RemoteConnectionContext";
import { useMultiHostWorkspaceEnabled } from "../hooks/useMultiHostWorkspacePreference";
import { useLastActiveWorkspaceHostId } from "../hooks/useMultiHostWorkspaceUi";
import { useI18n } from "../i18n";
import { selectDefaultWorkspaceHost } from "../lib/multiHostInbox";
import { getRelayBasePath } from "../lib/remoteRoutePaths";
import { ConnectedAppContent } from "../RemoteApp";

export function MultiHostInboxGate({
  standalone,
}: {
  /** Shown while no checked host is warm (no sidebar host yet). */
  standalone: ReactNode;
}) {
  const { t } = useI18n();
  const workspace = useMultiHostWorkspace();
  const { snapshot } = workspace;
  // The preference, not the pool snapshot: the pool mounts after first render.
  const enabled = useMultiHostWorkspaceEnabled(workspace.available);
  const {
    activeSourceKey,
    connection,
    currentHostId,
    currentRelayUsername,
    connectViaWorkspaceHost,
    disconnect,
    isConnecting,
  } = useRemoteConnection();
  const lastActiveHostId = useLastActiveWorkspaceHostId();
  const [borrowing, setBorrowing] = useState<string | null>(null);
  // Each target is tried once per pool snapshot: a lease that went cold (or
  // a borrow a newer attempt superseded) waits for the next snapshot instead
  // of looping against one that still lists the host as connected.
  const triedRef = useRef<{ hostId: string; snapshot: object } | null>(null);
  const hasConnectedRef = useRef(false);
  const poolReady = enabled && snapshot.enabled;
  const currentChecked =
    !!currentHostId &&
    snapshot.hosts.some((host) => host.hostId === currentHostId);
  const bound = !!connection && currentChecked;
  const targetHostId =
    selectDefaultWorkspaceHost(snapshot.hosts, [
      currentHostId,
      lastActiveHostId,
    ])?.hostId ?? null;

  useEffect(() => {
    if (!poolReady || !connectViaWorkspaceHost || bound) return;
    // An unchecked or unserved connection is released before borrowing, so
    // its retired socket closes and the sidebar never stays on it.
    if (connection) {
      disconnect(false);
      return;
    }
    if (!targetHostId) {
      // A terminal disconnect clears the connection but leaves the lease
      // and source; with no warm peer, release them so the Inbox shell no
      // longer reads from a host that cannot serve it.
      if ((activeSourceKey || currentHostId) && !borrowing && !isConnecting) {
        disconnect(false);
      }
      return;
    }
    if (borrowing === targetHostId) return;
    const tried = triedRef.current;
    if (tried?.hostId === targetHostId && tried.snapshot === snapshot) return;
    triedRef.current = { hostId: targetHostId, snapshot };
    setBorrowing(targetHostId);
    void connectViaWorkspaceHost(targetHostId, { warmOnly: true })
      .catch(() => {
        // The pool's next snapshot reports the host; the route retries then.
      })
      .finally(() => {
        setBorrowing((current) => (current === targetHostId ? null : current));
      });
  }, [
    activeSourceKey,
    borrowing,
    bound,
    connectViaWorkspaceHost,
    connection,
    currentHostId,
    disconnect,
    isConnecting,
    poolReady,
    snapshot,
    targetHostId,
  ]);

  if (!enabled) {
    const singleHostInbox = currentRelayUsername
      ? `${getRelayBasePath(currentRelayUsername)}/inbox`
      : "/inbox";
    return <Navigate to={singleHostInbox} replace />;
  }
  if (bound) {
    hasConnectedRef.current = true;
    return (
      <ConnectedAppContent>
        <Outlet />
      </ConnectedAppContent>
    );
  }
  const switching = !!targetHostId || !!borrowing;
  // Once shown, the shell stays mounted while the route moves to a peer.
  if (hasConnectedRef.current && switching) {
    return (
      <ConnectedAppContent>
        <Outlet />
      </ConnectedAppContent>
    );
  }
  if (!poolReady || switching) {
    return (
      <StartupShell phase="connection">
        {t("multiHostInboxConnecting")}
      </StartupShell>
    );
  }
  hasConnectedRef.current = false;
  return <>{standalone}</>;
}
