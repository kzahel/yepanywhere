import styles from "./HostPickerPage.module.css";
import loginStyles from "./LoginLayout.module.css";
import { SelectableCard } from "../components/ui/SelectableCard";
/**
 * HostPickerPage - Saved hosts list and login mode selection.
 *
 * Shows:
 * - List of saved hosts with status indicators and quick connect
 * - "Add Host" section with relay/login/direct options
 */

import {
  categorizeResumeError,
  requiresResumeLogin,
} from "../lib/connection/remoteErrors";
import { getResumeError } from "../lib/connection/resumeErrors";
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Banner } from "../components/ui/Banner";
import { IconButton } from "../components/ui/Button";
import { confirmDialog } from "../components/ui/ConfirmDialog";
import { Spinner } from "../components/ui/Spinner";
import { YepAnywhereLogo } from "../components/YepAnywhereLogo";
import { useOptionalMultiHostWorkspaceController } from "../contexts/MultiHostWorkspaceControllerContext";
import { useRemoteConnection } from "../contexts/RemoteConnectionContext";
import { signInRequiredState } from "../hooks/useSignInRequiredNotice";
import { useI18n } from "../i18n";
import { loadSavedHosts, removeHost, type SavedHost } from "../lib/hostStorage";
import { relayEndpoints } from "../lib/connection/relayEndpoints";
import { relayRouteHostState } from "../lib/relayRouteHost";
import { getRelayBasePath } from "../lib/remoteRoutePaths";

type HostStatus = "online" | "offline" | "checking" | "unknown";

interface HostStatusMap {
  [hostId: string]: HostStatus;
}

function relayLoginPath(host: SavedHost): string {
  const params = new URLSearchParams();
  if (host.relayUsername) {
    params.set("u", host.relayUsername);
  }
  if (host.relayUrl) {
    params.set("r", host.relayUrl);
  }
  const query = params.toString();
  return `/login/relay${query ? `?${query}` : ""}`;
}

const STATUS_CLASSES = {
  online: styles.statusOnline,
  offline: styles.statusOffline,
  checking: styles.statusChecking,
  unknown: styles.statusUnknown,
};

export function HostPickerPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { isAutoResuming, connectViaRelay, connect, setCurrentHostId } =
    useRemoteConnection();
  const workspace = useOptionalMultiHostWorkspaceController();
  const [hosts, setHosts] = useState<SavedHost[]>([]);
  const [hostStatuses, setHostStatuses] = useState<HostStatusMap>({});
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Load hosts on mount
  useEffect(() => {
    const data = loadSavedHosts();
    setHosts(data.hosts);
  }, []);

  // Check if a relay host's server is online via the relay's HTTP API
  const checkRelayHostStatus = useCallback(
    async (host: SavedHost): Promise<HostStatus> => {
      if (!host.relayUrl || !host.relayUsername) return "unknown";

      try {
        const endpoints = relayEndpoints(host.relayUrl);
        if (!endpoints) return "offline";
        const res = await fetch(
          new URL(
            `online/${encodeURIComponent(host.relayUsername)}`,
            endpoints.httpBaseUrl,
          ),
          { signal: AbortSignal.timeout(5000) },
        );
        if (!res.ok) return "offline";
        const data = await res.json();
        return data.online ? "online" : "offline";
      } catch {
        return "offline";
      }
    },
    [],
  );

  // Check status for relay hosts
  useEffect(() => {
    const relayHosts = hosts.filter((h) => h.mode === "relay");
    if (relayHosts.length === 0) return;

    // Mark all as checking
    setHostStatuses((prev) => {
      const next = { ...prev };
      for (const host of relayHosts) {
        if (!next[host.id]) {
          next[host.id] = "checking";
        }
      }
      return next;
    });

    // Check each relay host status
    for (const host of relayHosts) {
      void checkRelayHostStatus(host).then((status) => {
        setHostStatuses((prev) => ({ ...prev, [host.id]: status }));
      });
    }
  }, [checkRelayHostStatus, hosts]);

  // Connect to a saved host
  const handleConnectHost = useCallback(
    async (host: SavedHost) => {
      setConnectingHostId(host.id);
      setError(null);

      try {
        if (host.mode === "relay") {
          if (!host.relayUrl || !host.relayUsername) {
            throw new Error(t("hostPickerMissingRelayConfiguration"));
          }

          // A host the multi-host workspace already holds warm opens on its
          // relay route, whose gate borrows the pooled lease instead of
          // dialing a duplicate socket.
          if (workspace?.getWarmConnection(host.id)) {
            void navigate(`${getRelayBasePath(host.relayUsername)}/projects`, {
              state: relayRouteHostState(host.id),
            });
            return;
          }
          // If host has a session, try to use it for auto-resume
          // Otherwise, navigate to relay login pre-filled
          if (host.session) {
            // Set current host ID before connecting so ConnectionGate knows where to redirect
            setCurrentHostId(host.id);
            await connectViaRelay({
              relayUrl: host.relayUrl,
              relayUsername: host.relayUsername,
              srpUsername: host.srpUsername,
              srpPassword: "", // Ignored when session is provided
              rememberMe: true,
              onStatusChange: () => {},
              session: host.session,
            });
            // ConnectionGate redirects to the host's canonical relay projects route.
          } else {
            // No session - go to relay login pre-filled
            void navigate(relayLoginPath(host));
          }
        } else {
          // Direct mode
          if (!host.wsUrl) {
            throw new Error(t("hostPickerMissingWebSocketUrl"));
          }

          if (host.session) {
            await connect(host.wsUrl, host.srpUsername, "", true);
            // Success - navigate to projects (direct mode doesn't use username URLs)
            void navigate("/projects");
          } else {
            // No session - go to direct login pre-filled
            void navigate("/login/direct");
          }
        }
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : t("hostPickerErrorConnectionFailed");
        const reason = categorizeResumeError(err);
        if (requiresResumeLogin(reason)) {
          // A received refusal requires fresh login under the existing policy.
          // The transport owns retirement of the exact attempted session.
          void navigate(
            host.mode === "relay" ? relayLoginPath(host) : "/login/direct",
            { state: signInRequiredState(reason) },
          );
          return;
        }
        // Transport/proof failures keep the session and leave retry to the user.
        setError(getResumeError(err)?.message ?? message);
      } finally {
        setConnectingHostId(null);
      }
    },
    [connectViaRelay, connect, navigate, setCurrentHostId, t, workspace],
  );

  // Delete a host
  const handleDeleteHost = useCallback(
    async (hostId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (
        await confirmDialog({
          title: t("hostPickerRemoveConfirmTitle"),
          message: t("hostPickerRemoveConfirm"),
          confirmLabel: t("hostPickerRemoveHost"),
          tone: "danger",
        })
      ) {
        await removeHost(hostId);
        setHosts((prev) => prev.filter((h) => h.id !== hostId));
      }
    },
    [t],
  );

  // Format last connected time
  const formatLastConnected = (isoString?: string): string => {
    if (!isoString) return "";
    try {
      const date = new Date(isoString);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMins = Math.floor(diffMs / 60000);
      const diffHours = Math.floor(diffMs / 3600000);
      const diffDays = Math.floor(diffMs / 86400000);

      if (diffMins < 1) return t("hostPickerLastConnectedJustNow");
      if (diffMins < 60)
        return t("hostPickerLastConnectedMinutes", { count: diffMins });
      if (diffHours < 24)
        return t("hostPickerLastConnectedHours", { count: diffHours });
      if (diffDays < 7)
        return t("hostPickerLastConnectedDays", { count: diffDays });
      return date.toLocaleDateString();
    } catch {
      return "";
    }
  };

  // If auto-resume is in progress, show a loading screen
  if (isAutoResuming) {
    return (
      <div className={loginStyles.page}>
        <div className={loginStyles.container}>
          <div className={loginStyles.logo}>
            <YepAnywhereLogo variant="login" />
          </div>
          <p className={loginStyles.subtitle}>{t("reconnecting")}</p>
          <div
            className={loginStyles.loading}
            data-testid="auto-resume-loading"
          >
            <Spinner size="large" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={loginStyles.page}>
      <div className={loginStyles.container}>
        <div className={loginStyles.logo}>
          <YepAnywhereLogo variant="login" />
        </div>

        {hosts.length > 0 && (
          <>
            <p className={loginStyles.subtitle}>{t("hostPickerSavedHosts")}</p>

            <div className={styles.list} data-testid="saved-hosts-list">
              {hosts.map((host) => {
                const status = hostStatuses[host.id] ?? "unknown";
                const isConnecting = connectingHostId === host.id;

                return (
                  <SelectableCard
                    key={host.id}
                    className={styles.item}
                    data-saved-host
                    onClick={() => handleConnectHost(host)}
                    disabled={isConnecting}
                    aria-busy={isConnecting}
                    data-testid={`host-item-${host.id}`}
                  >
                    <div className={styles.itemMain}>
                      <span
                        className={`${styles.status} ${STATUS_CLASSES[status]}`}
                        title={t(
                          `hostPickerStatus${status.charAt(0).toUpperCase()}${status.slice(1)}` as never,
                        )}
                      />
                      <span className={styles.name}>{host.displayName}</span>
                      <span className={styles.mode}>{host.mode}</span>
                    </div>
                    <div className={styles.itemMeta}>
                      {host.lastConnected && (
                        <span className={styles.lastConnected}>
                          {formatLastConnected(host.lastConnected)}
                        </span>
                      )}
                      <IconButton
                        size="small"
                        className={styles.delete}
                        onClick={(e) => handleDeleteHost(host.id, e)}
                        label={t("hostPickerRemoveHost")}
                        data-testid={`delete-host-${host.id}`}
                      >
                        &times;
                      </IconButton>
                    </div>
                    {isConnecting && (
                      <div className={styles.connecting}>
                        <Spinner />
                      </div>
                    )}
                  </SelectableCard>
                );
              })}
            </div>

            {error && (
              <Banner tone="error" data-testid="host-picker-error">
                {error}
              </Banner>
            )}

            <p className={`${loginStyles.subtitle} ${styles.addTitle}`}>
              {t("hostPickerAddNewHost")}
            </p>
          </>
        )}

        {hosts.length === 0 && (
          <p className={loginStyles.subtitle}>{t("hostPickerHowToConnect")}</p>
        )}

        <div className={loginStyles.modeOptions}>
          <SelectableCard
            className={loginStyles.modeOption}
            onClick={() => navigate("/login/relay")}
            data-testid="relay-mode-button"
          >
            <span className={loginStyles.modeOptionTitle}>
              {t("hostPickerRelayTitle")}
            </span>
            <span className={loginStyles.modeOptionDesc}>
              {t("hostPickerRelayDescription")}
            </span>
          </SelectableCard>

          <SelectableCard
            className={loginStyles.modeOption}
            variant="quiet"
            onClick={() => navigate("/login/direct")}
            data-testid="direct-mode-button"
          >
            <span className={loginStyles.modeOptionTitle}>
              {t("hostPickerDirectTitle")}
            </span>
            <span className={loginStyles.modeOptionDesc}>
              {t("hostPickerDirectDescription")}
            </span>
          </SelectableCard>
        </div>

        <p className={loginStyles.hint}>
          {hosts.length > 0
            ? t("hostPickerSavedHint")
            : t("hostPickerEmptyHint")}
        </p>
      </div>
    </div>
  );
}
