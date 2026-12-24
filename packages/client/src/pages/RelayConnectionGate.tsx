/**
 * RelayConnectionGate - Layout route for relay host connections.
 *
 * Used as a layout route for /-/relay/:relayUsername/* in remote-main.tsx.
 * Manages the relay connection lifecycle:
 * - Extracts relayUsername from URL
 * - Looks up saved host by username
 * - Initiates connection if host found with valid session
 * - Redirects to login if no saved session
 * - Once connected, renders ConnectedAppContent + child routes via Outlet
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Outlet, useLocation, useParams } from "react-router-dom";
import { HostOfflineModal } from "../components/HostOfflineModal";
import { HostScopeReturnState } from "../components/HostScopeReturnState";
import { StartupShell } from "../components/StartupShell";
import {
  type AutoResumeError,
  useRemoteConnection,
} from "../contexts/RemoteConnectionContext";
import {
  getHostById,
  getHostByRelayUsername,
  hostForScope,
} from "../lib/hostStorage";
import { debugLog } from "../lib/diagnostics/debugLog";
import { useOptionalMultiHostWorkspaceController } from "../contexts/MultiHostWorkspaceControllerContext";
import { readRelayRouteHostFromLocation } from "../lib/relayRouteHost";
import { ConnectedAppContent } from "../RemoteApp";
import { useI18n } from "../i18n";

import { getResumeError } from "../lib/connection/resumeErrors";
import { useResumeRecovery } from "../hooks/useResumeRecovery";
import { signInRequiredState } from "../hooks/useSignInRequiredNotice";
import {
  canRetryResume,
  categorizeResumeError,
  requiresResumeLogin,
} from "../lib/connection/remoteErrors";

type ConnectionState =
  | "checking"
  | "connecting"
  | "connected"
  | "no_host"
  | "no_session"
  | "error";

/** Create an AutoResumeError from an exception */
function createAutoResumeError(
  err: unknown,
  relayUsername: string,
  relayUrl?: string,
): AutoResumeError {
  const message =
    getResumeError(err)?.message ??
    (err instanceof Error ? err.message : String(err));
  const reason = categorizeResumeError(err);

  return {
    reason,
    mode: "relay",
    relayUsername,
    serverUrl: relayUrl,
    message,
  };
}

/**
 * Layout route that manages relay connection and renders child routes when connected.
 *
 * A relay URL names its host by relay username, which saved hosts on
 * different relays or accounts may share. Links from multi-host surfaces
 * carry the saved host id in route state, or a new tab's `?host=` parameter
 * (lib/relayRouteHost). It selects
 * the host and sticks for later same-username navigation without state;
 * moving to another saved host behind the same username remounts the gate,
 * so the previous host's page never stays mounted over the new connection.
 */
export function RelayConnectionGate() {
  const { relayUsername } = useParams<{ relayUsername: string }>();
  const location = useLocation();
  const { currentHostId } = useRemoteConnection();
  const selectionRef = useRef<{
    relayUsername: string | undefined;
    hostId: string | null;
    generation: number;
  } | null>(null);
  const previous = selectionRef.current;
  const sameUsername = previous?.relayUsername === relayUsername;
  const routeHostId =
    readRelayRouteHostFromLocation(location, relayUsername)?.id ??
    (sameUsername ? (previous?.hostId ?? null) : null);
  let generation = previous?.generation ?? 0;
  if (
    sameUsername &&
    routeHostId &&
    routeHostId !== (previous?.hostId ?? currentHostId)
  ) {
    generation += 1;
  }
  selectionRef.current = { relayUsername, hostId: routeHostId, generation };
  return (
    <RelayConnectionGateForHost key={generation} routeHostId={routeHostId} />
  );
}

function RelayConnectionGateForHost({
  routeHostId,
}: {
  /** The saved host route state selected, when relay usernames collide. */
  routeHostId: string | null;
}) {
  const { t } = useI18n();
  const { relayUsername } = useParams<{ relayUsername: string }>();
  const location = useLocation();
  const {
    connection,
    connectViaRelay,
    connectViaWorkspaceHost,
    isAutoResuming,
    autoResumeError,
    setCurrentHostId,
    currentHostId,
    currentRelayUsername,
    activeAuthenticationScope,
    isIntentionalDisconnect,
    disconnect,
  } = useRemoteConnection();

  const workspace = useOptionalMultiHostWorkspaceController();
  const [state, setState] = useState<ConnectionState>("checking");
  const [error, setError] = useState<AutoResumeError | null>(null);
  const [lastConnectedRelayUsername, setLastConnectedRelayUsername] = useState<
    string | null
  >(null);
  const [dismissedError, setDismissedError] = useState<AutoResumeError | null>(
    null,
  );
  const returnTo = useMemo(
    () => `${location.pathname}${location.search}${location.hash}`,
    [location.hash, location.pathname, location.search],
  );
  const getRouteHost = useCallback(
    (username: string) => {
      const routeHost = routeHostId ? getHostById(routeHostId) : undefined;
      if (routeHost?.relayUsername === username) return routeHost;
      return activeAuthenticationScope?.mode === "relay" &&
        activeAuthenticationScope.relayUsername === username
        ? hostForScope(activeAuthenticationScope)
        : getHostByRelayUsername(username);
    },
    [activeAuthenticationScope, routeHostId],
  );
  const relayLoginTarget = useMemo(() => {
    const params = new URLSearchParams();
    if (relayUsername) {
      params.set("u", relayUsername);
    }
    // An explicitly selected saved host names its own relay and account;
    // otherwise the active scope (then the saved host) does.
    const selectedHost = routeHostId ? getHostById(routeHostId) : undefined;
    const scope =
      !selectedHost &&
      activeAuthenticationScope?.mode === "relay" &&
      activeAuthenticationScope.relayUsername === relayUsername
        ? activeAuthenticationScope
        : undefined;
    const host =
      selectedHost ?? (relayUsername ? getRouteHost(relayUsername) : null);
    const relayUrl = scope?.endpoint ?? host?.relayUrl;
    if (relayUrl) params.set("r", relayUrl);
    const identity = scope?.identity ?? selectedHost?.srpUsername;
    if (identity && identity !== relayUsername) params.set("as", identity);
    params.set("returnTo", returnTo);
    return `/login/relay?${params.toString()}`;
  }, [
    relayUsername,
    returnTo,
    activeAuthenticationScope,
    getRouteHost,
    routeHostId,
  ]);
  const routeRelayUsernameRef = useRef(relayUsername);
  routeRelayUsernameRef.current = relayUsername;
  const connectionAttemptRef = useRef(0);
  const pendingRelayUsernameRef = useRef<string | null>(null);
  // After a failed acquisition only Retry or recovery signals try again;
  // re-renders from the failure itself must not start another attempt.
  const failedRelayUsernameRef = useRef<string | null>(null);

  const startRelayConnection = useCallback(
    (
      host: NonNullable<ReturnType<typeof getHostByRelayUsername>>,
      targetRelayUsername: string,
      replacePending = false,
    ) => {
      if (
        !replacePending &&
        pendingRelayUsernameRef.current === targetRelayUsername
      ) {
        return;
      }
      if (!host.session || !host.relayUrl) {
        setState("no_session");
        return;
      }

      const attempt = connectionAttemptRef.current + 1;
      connectionAttemptRef.current = attempt;
      pendingRelayUsernameRef.current = targetRelayUsername;
      failedRelayUsernameRef.current = null;
      setState("connecting");
      setError(null);
      setDismissedError(null);
      setCurrentHostId(host.id);

      // A host the multi-host workspace keeps warm is borrowed, not dialed.
      const connecting =
        connectViaWorkspaceHost && workspace?.servesHost(host.id)
          ? connectViaWorkspaceHost(host.id)
          : connectViaRelay({
              relayUrl: host.relayUrl,
              relayUsername: host.relayUsername ?? targetRelayUsername,
              srpUsername: host.srpUsername,
              srpPassword: "",
              rememberMe: true,
              onStatusChange: () => {},
              session: host.session,
            });
      void connecting
        .then(() => {
          if (
            connectionAttemptRef.current !== attempt ||
            routeRelayUsernameRef.current !== targetRelayUsername
          ) {
            return;
          }
          pendingRelayUsernameRef.current = null;
          setLastConnectedRelayUsername(targetRelayUsername);
          setState("connected");
        })
        .catch((err) => {
          if (
            connectionAttemptRef.current !== attempt ||
            routeRelayUsernameRef.current !== targetRelayUsername
          ) {
            return;
          }
          pendingRelayUsernameRef.current = null;
          failedRelayUsernameRef.current = targetRelayUsername;
          const autoResumeError = createAutoResumeError(
            err,
            host.relayUsername ?? targetRelayUsername,
            host.relayUrl,
          );
          setError(autoResumeError);
          setState("error");
        });
    },
    [connectViaRelay, connectViaWorkspaceHost, setCurrentHostId, workspace],
  );

  useEffect(() => {
    return () => {
      connectionAttemptRef.current += 1;
      pendingRelayUsernameRef.current = null;
      disconnect(false);
    };
  }, [disconnect]);

  // Attempt to connect when username changes
  useEffect(() => {
    if (!relayUsername) {
      setState("no_host");
      return;
    }

    // If already connected, check if it's to the right host
    if (connection) {
      failedRelayUsernameRef.current = null;
      const currentHost = currentHostId ? getHostById(currentHostId) : null;
      const connectedRelayUsername =
        currentRelayUsername ?? currentHost?.relayUsername;

      // Another saved host behind the same relay username is a host switch.
      const otherSavedHost =
        !!routeHostId && !!currentHostId && currentHostId !== routeHostId;
      if (connectedRelayUsername === relayUsername && !otherSavedHost) {
        setLastConnectedRelayUsername(relayUsername);
        setDismissedError(null);
        setState("connected");
        return;
      }

      // If currentHostId is not set (e.g., after auto-resume from old storage),
      // try to find the host by relay username and set it
      if (!currentHostId) {
        const hostByUsername = getRouteHost(relayUsername);
        if (hostByUsername) {
          debugLog(
            `[RelayConnectionGate] Connection without hostId, setting to "${hostByUsername.id}" for "${relayUsername}"`,
          );
          setCurrentHostId(hostByUsername.id);
          setLastConnectedRelayUsername(relayUsername);
          setDismissedError(null);
          setState("connected");
          return;
        }
        debugLog(
          `[RelayConnectionGate] Connection without hostId and no saved host for "${relayUsername}", redirecting to login`,
        );
        disconnect(false);
        setState("no_host");
        return;
      }

      // Connected to a different host - disconnect and let the effect reconnect
      debugLog(
        `[RelayConnectionGate] Host mismatch: connected to "${connectedRelayUsername}" but URL wants "${relayUsername}", switching...`,
      );
      disconnect(false);
      setState("connecting");
      return;
    }

    // If user intentionally disconnected (e.g., clicked "Switch Host"),
    // don't try to reconnect - they're navigating away
    if (isIntentionalDisconnect) {
      debugLog(
        `[RelayConnectionGate] Intentional disconnect, not reconnecting to "${relayUsername}"`,
      );
      return;
    }

    // If auto-resume is in progress, wait for it — unless it is borrowing a
    // different workspace host, which this route then supersedes rather than
    // waiting on a slow peer.
    const autoResumeBorrowsOtherHost =
      !!workspace &&
      !!currentHostId &&
      workspace.servesHost(currentHostId) &&
      !!currentRelayUsername &&
      currentRelayUsername !== relayUsername;
    // A resume of another saved host behind this relay username does not
    // hold the host the route selected.
    const autoResumeResumesOtherSavedHost =
      !!routeHostId && !!currentHostId && currentHostId !== routeHostId;
    if (
      isAutoResuming &&
      !autoResumeBorrowsOtherHost &&
      !autoResumeResumesOtherSavedHost
    ) {
      debugLog(
        `[RelayConnectionGate] Auto-resume in progress, waiting... (relayUsername="${relayUsername}")`,
      );
      setState("connecting");
      return;
    }

    if (
      autoResumeError &&
      autoResumeError.mode === "relay" &&
      autoResumeError.relayUsername === relayUsername &&
      // Another saved host's failure under the same relay username.
      (!routeHostId ||
        !autoResumeError.hostId ||
        autoResumeError.hostId === routeHostId)
    ) {
      setError(autoResumeError);
      setState("error");
      return;
    }

    // Look up saved host by relay username
    const host = getRouteHost(relayUsername);
    debugLog(
      `[RelayConnectionGate] Looking up host for "${relayUsername}":`,
      host
        ? {
            id: host.id,
            hasSession: !!host.session,
            hasRelayUrl: !!host.relayUrl,
          }
        : "not found",
    );

    if (!host) {
      debugLog(
        `[RelayConnectionGate] No saved host for "${relayUsername}", redirecting to login`,
      );
      setState("no_host");
      return;
    }

    if (!host.session || !host.relayUrl) {
      debugLog(
        `[RelayConnectionGate] Host "${relayUsername}" has no session or relayUrl, redirecting to login`,
      );
      setState("no_session");
      return;
    }

    if (failedRelayUsernameRef.current === relayUsername) return;
    startRelayConnection(host, relayUsername);
  }, [
    relayUsername,
    autoResumeError,
    connection,
    isAutoResuming,
    currentHostId,
    currentRelayUsername,
    isIntentionalDisconnect,
    disconnect,
    startRelayConnection,
    setCurrentHostId,
    getRouteHost,
    routeHostId,
    workspace,
  ]);

  const retryConnection = () => {
    const targetRelayUsername = relayUsername ?? "";
    const host = getRouteHost(targetRelayUsername);
    if (host) {
      startRelayConnection(host, targetRelayUsername, true);
    } else {
      setState("no_session");
    }
  };

  useResumeRecovery(
    state === "error" &&
      !!error &&
      canRetryResume(error.reason) &&
      !connection &&
      !isAutoResuming &&
      !autoResumeError &&
      !isIntentionalDisconnect,
    retryConnection,
  );

  if (isIntentionalDisconnect) {
    return <Navigate to="/login" replace />;
  }

  if (state === "no_host" || state === "no_session") {
    return <Navigate to={relayLoginTarget} replace />;
  }

  // A route that connected successfully remains mounted through later network
  // failures. The error is presented as a sibling portal so dismissing it
  // reveals the exact in-memory page state that was already on screen.
  if (lastConnectedRelayUsername === relayUsername) {
    const visibleError =
      state === "error" && error && dismissedError !== error ? error : null;

    return (
      <>
        <ConnectedAppContent>
          <HostScopeReturnState hostId={currentHostId}>
            <Outlet />
          </HostScopeReturnState>
        </ConnectedAppContent>
        {visibleError && (
          <HostOfflineModal
            error={visibleError}
            onDismiss={() => setDismissedError(visibleError)}
            onRetry={retryConnection}
            onGoToLogin={() => setState("no_session")}
          />
        )}
      </>
    );
  }

  switch (state) {
    // Every transition to "connected" records its host, so reaching it here
    // means the state belongs to the host this URL just switched away from.
    // Mounting the new host's page now would let it type into, and fetch
    // through, a connection the effect is about to replace; the switch then
    // unmounts it and drops whatever the user typed after the last save.
    case "connected":
    case "checking":
    case "connecting":
      return (
        <StartupShell phase="connection">
          {t("remoteConnectingToHost", {
            host: relayUsername ?? "",
          })}
        </StartupShell>
      );

    case "error": {
      // With no page mounted there is nothing to preserve, so a confirmed
      // rejection goes straight to the login form, which explains why.
      if (error && requiresResumeLogin(error.reason)) {
        return (
          <Navigate
            to={relayLoginTarget}
            replace
            state={signInRequiredState(error.reason)}
          />
        );
      }
      const defaultError: AutoResumeError = {
        reason: "other",
        mode: "relay",
        relayUsername: relayUsername ?? "",
        message: "Connection failed",
      };
      return (
        <HostOfflineModal
          error={error ?? defaultError}
          onDismiss={() => setState("no_session")}
          onRetry={retryConnection}
          onGoToLogin={() => setState("no_session")}
        />
      );
    }
  }
}
