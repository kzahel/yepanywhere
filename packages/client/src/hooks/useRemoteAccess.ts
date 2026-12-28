/**
 * Hook for managing remote access settings.
 *
 * Remote access allows connecting to the yepanywhere server from outside
 * the local network, directly or via a relay server.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJSON } from "../api/client";
import {
  type ConnectionImpactScope,
  isConnectionImpactDeclined,
  withImpactConfirmation,
} from "../api/connectionImpact";
import { useConnectionImpactConfirmation } from "./useConnectionImpactConfirmation";

interface RelayConfig {
  /** Relay server URL (e.g., wss://relay.yepanywhere.com/ws) */
  url: string;
  /** Username for relay registration */
  username: string;
}

interface RelayResponse {
  relay: RelayConfig | null;
  enabled?: boolean;
  savedRelayUrl?: string | null;
}

interface ConfigureOptions {
  username?: string;
  relayEnabled?: boolean;
  relayUrl?: string;
}

export type RelayStatus =
  | "disconnected"
  | "connecting"
  | "registering"
  | "waiting"
  | "rejected";

interface RelayStatusInfo {
  status: RelayStatus;
  error: string | null;
  reconnectAttempts: number;
}

interface RemoteAccessConfig {
  /** Whether remote access is enabled */
  enabled: boolean;
  username?: string | null;
  configured?: boolean;
  relayEnabled?: boolean;
  savedRelayUrl?: string | null;
}

interface RemoteSession {
  sessionId: string;
  username: string;
  createdAt: string;
  lastUsed: string;
  /** Browser profile ID that created this session */
  browserProfileId?: string;
  /** User agent string of device that created this session */
  userAgent?: string;
  /** Origin URL where this session was created from */
  origin?: string;
  /** When the session was last actively connected */
  lastConnectedAt?: string;
}

interface UseRemoteAccessResult {
  /** Current remote access configuration */
  config: RemoteAccessConfig | null;
  /** Current relay configuration */
  relayConfig: RelayConfig | null;
  /** Current relay connection status */
  relayStatus: RelayStatusInfo | null;
  /** Active remote sessions */
  sessions: RemoteSession[];
  /** Whether the config is loading */
  loading: boolean;
  /** Error message if any */
  error: string | null;
  /*
   * Changes that can end this client's own Remote Access connection ask
   * before applying (topics/connection-safe-settings.md). A declined prompt
   * rejects with ConnectionImpactDeclinedError and changes nothing; pass one
   * scope to the calls of a single save so it asks once.
   *
   * Each change resolves once the server has applied it, to whether the
   * resulting state was then loaded; false leaves the state from before it.
   */
  /** Set the password and optionally change the identity and relay mode. */
  configure: (
    password: string,
    options?: ConfigureOptions,
    scope?: ConnectionImpactScope,
  ) => Promise<boolean>;
  /** Enable remote access (must be configured first) */
  enable: () => Promise<boolean>;
  /** Disable remote access */
  disable: () => Promise<boolean>;
  /** Clear credentials without disabling */
  clearCredentials: () => Promise<boolean>;
  /** Update relay configuration */
  updateRelayConfig: (
    config: RelayConfig & { enabled?: true },
    scope?: ConnectionImpactScope,
  ) => Promise<boolean>;
  /** Switch to Direct-only while preserving credentials. */
  disableRelay: (scope?: ConnectionImpactScope) => Promise<boolean>;
  /** Clear relay configuration */
  clearRelayConfig: () => Promise<boolean>;
  /** Revoke a specific session */
  revokeSession: (sessionId: string) => Promise<boolean>;
  /** Revoke all sessions */
  revokeAllSessions: () => Promise<boolean>;
  /** Refresh the configuration; false when it could not be loaded. */
  refresh: () => Promise<boolean>;
}

export function useRemoteAccess(): UseRemoteAccessResult {
  const [config, setConfig] = useState<RemoteAccessConfig | null>(null);
  const [relayConfig, setRelayConfig] = useState<RelayConfig | null>(null);
  const [relayStatus, setRelayStatus] = useState<RelayStatusInfo | null>(null);
  const [sessions, setSessions] = useState<RemoteSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const confirmImpact = useConnectionImpactConfirmation();
  const latestRefresh = useRef<Promise<boolean>>(undefined);

  const load = useCallback(async (isLatest: () => boolean) => {
    try {
      const [configResponse, relayResponse, sessionsResponse] =
        await Promise.all([
          fetchJSON<RemoteAccessConfig>("/remote-access/config"),
          fetchJSON<RelayResponse>("/remote-access/relay"),
          fetchJSON<{ sessions: RemoteSession[] }>("/remote-access/sessions"),
        ]);
      if (!isLatest()) return false;
      const statusResponse =
        configResponse.relayEnabled === false
          ? null
          : await fetchJSON<RelayStatusInfo>("/remote-access/relay/status");
      if (!isLatest()) return false;
      setConfig(configResponse);
      setRelayConfig(relayResponse.relay);
      setRelayStatus(statusResponse);
      setSessions(sessionsResponse.sessions);
      setError(null);
      return true;
    } catch (err) {
      if (!isLatest()) return false;
      console.error("[useRemoteAccess] Failed to fetch config:", err);
      setError(err instanceof Error ? err.message : "Failed to fetch config");
      return false;
    }
  }, []);

  /** Load the current state. An overtaken refresh answers as the newest one. */
  const refresh = useCallback(async (): Promise<boolean> => {
    const run: Promise<boolean> = load(() => latestRefresh.current === run);
    latestRefresh.current = run;
    const loaded = await run;
    return latestRefresh.current === run
      ? loaded
      : ((await latestRefresh.current) ?? false);
  }, [load]);

  useEffect(() => {
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  }, [refresh]);

  /** Send a change that may disconnect this client, then refresh. */
  const change = useCallback(
    async (
      path: string,
      init: RequestInit,
      failure: string,
      options: { mayDisconnect: boolean; scope?: ConnectionImpactScope },
    ) => {
      try {
        await confirmImpact(
          (confirmed) =>
            fetchJSON(withImpactConfirmation(path, confirmed), init),
          options,
        );
      } catch (err) {
        if (isConnectionImpactDeclined(err)) throw err;
        const message = err instanceof Error ? err.message : failure;
        setError(message);
        throw new Error(message);
      }
      return refresh();
    },
    [confirmImpact, refresh],
  );

  const configure = useCallback(
    (
      password: string,
      options?: ConfigureOptions,
      scope?: ConnectionImpactScope,
    ) =>
      change(
        "/remote-access/configure",
        { method: "POST", body: JSON.stringify({ password, ...options }) },
        "Failed to configure remote access",
        { mayDisconnect: true, scope },
      ),
    [change],
  );

  const enable = useCallback(
    () =>
      change(
        "/remote-access/enable",
        { method: "POST" },
        "Failed to enable remote access",
        { mayDisconnect: false },
      ),
    [change],
  );

  const disable = useCallback(
    () =>
      change(
        "/remote-access/disable",
        { method: "POST" },
        "Failed to disable remote access",
        { mayDisconnect: true },
      ),
    [change],
  );

  const clearCredentials = useCallback(
    () =>
      change(
        "/remote-access/clear",
        { method: "POST" },
        "Failed to clear remote access credentials",
        { mayDisconnect: true },
      ),
    [change],
  );

  const updateRelayConfig = useCallback(
    (
      newConfig: RelayConfig & { enabled?: true },
      scope?: ConnectionImpactScope,
    ) =>
      change(
        "/remote-access/relay",
        { method: "PUT", body: JSON.stringify(newConfig) },
        "Failed to update relay configuration",
        { mayDisconnect: true, scope },
      ),
    [change],
  );

  const disableRelay = useCallback(
    (scope?: ConnectionImpactScope) =>
      change(
        "/remote-access/relay",
        { method: "PUT", body: JSON.stringify({ enabled: false }) },
        "Failed to disable relay",
        { mayDisconnect: true, scope },
      ),
    [change],
  );

  const clearRelayConfig = useCallback(
    () =>
      change(
        "/remote-access/relay",
        { method: "DELETE" },
        "Failed to clear relay configuration",
        { mayDisconnect: true },
      ),
    [change],
  );

  const revokeSession = useCallback(
    (sessionId: string) =>
      change(
        `/remote-access/sessions/${encodeURIComponent(sessionId)}`,
        { method: "DELETE" },
        "Failed to revoke session",
        // Usually another device's login; the server asks when it is ours.
        { mayDisconnect: false },
      ),
    [change],
  );

  const revokeAllSessions = useCallback(
    () =>
      change(
        "/remote-access/sessions",
        { method: "DELETE" },
        "Failed to revoke all sessions",
        { mayDisconnect: true },
      ),
    [change],
  );

  return {
    config,
    relayConfig,
    relayStatus,
    sessions,
    loading,
    error,
    configure,
    enable,
    disable,
    clearCredentials,
    updateRelayConfig,
    disableRelay,
    clearRelayConfig,
    revokeSession,
    revokeAllSessions,
    refresh,
  };
}
