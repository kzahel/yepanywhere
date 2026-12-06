import styles from "./ActiveHostsDialog.module.css";
import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { useMultiHostHostActions } from "../hooks/useMultiHostHostActions";
import {
  closeActiveHostsDialog,
  recordLastActiveWorkspaceHost,
  useActiveHostsDialogOpen,
} from "../hooks/useMultiHostWorkspaceUi";
import { type MessageKey, useI18n } from "../i18n";
import {
  type MultiHostHostStatusKind,
  multiHostHostStatusKind,
} from "../lib/multiHostInbox";
import {
  isMultiHostInboxPath,
  routeReusesConnection,
} from "../lib/remoteRoutePaths";
import { MultiHostHostMarker, MultiHostStatusDot } from "./MultiHostHostMarker";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Dialog } from "./ui/Dialog";

export const MULTI_HOST_STATUS_KEYS: Record<
  MultiHostHostStatusKind,
  MessageKey
> = {
  connected: "activeHostsStatusConnected",
  connecting: "activeHostsStatusConnecting",
  offline: "activeHostsStatusOffline",
  "sign-in-required": "activeHostsStatusSignInRequired",
  paused: "activeHostsStatusPaused",
};

/**
 * Choose which saved relay hosts stay active in the multi-host workspace
 * (docs/tactical/203). Checking a host connects it into the shared pool;
 * unchecking drops its Inbox rows at once.
 */
export function ActiveHostsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const workspace = useMultiHostWorkspace();
  const { signIn, manageHosts } = useMultiHostHostActions();
  const { snapshot } = workspace;
  const statesById = new Map(snapshot.hosts.map((host) => [host.hostId, host]));
  const { sockets } = snapshot;
  const retryable = snapshot.offlineCount;

  return (
    <Dialog
      title={t("activeHostsTitle")}
      description={t("activeHostsDescription")}
      onClose={onClose}
      closeOnBackGesture
      data-testid="active-hosts-dialog"
      footerStart={
        <Button
          variant="link"
          onClick={() => {
            onClose();
            manageHosts();
          }}
        >
          {t("activeHostsManage")}
        </Button>
      }
      footer={
        <>
          {retryable > 1 && (
            <Button onClick={workspace.retryAllOffline}>
              {t("activeHostsRetryAll")}
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            {t("activeHostsDone")}
          </Button>
        </>
      }
    >
      <div className={styles.usage} data-testid="active-hosts-mux-usage">
        <Badge
          tone={sockets.muxHostCount > sockets.slotLimit ? "warning" : "accent"}
          shape="count"
        >
          {t("activeHostsMuxUsage", {
            used: sockets.muxHostCount,
            limit: sockets.slotLimit,
          })}
        </Badge>
        <span className={styles.usageNote}>
          {sockets.legacySocketCount > 0
            ? t("activeHostsMuxNoteWithWs", {
                limit: sockets.slotLimit,
                count: sockets.legacySocketCount,
              })
            : t("activeHostsMuxNote", { limit: sockets.slotLimit })}
        </span>
      </div>
      {snapshot.availableHosts.length === 0 ? (
        <p className={styles.empty}>{t("activeHostsEmpty")}</p>
      ) : (
        <ul className={styles.list}>
          {snapshot.availableHosts.map((available) => {
            const state = statesById.get(available.hostId);
            const status = multiHostHostStatusKind(
              available.checked ? (state?.status ?? "connecting") : null,
            );
            const needsSignIn =
              status === "sign-in-required" ||
              (!available.checked && !available.hasSession);
            return (
              <li
                key={available.hostId}
                className={styles.row}
                data-host-id={available.hostId}
              >
                <Checkbox
                  className={styles.choice}
                  checked={available.checked}
                  onCheckedChange={(checked) =>
                    workspace.setHostEnabled(available.hostId, checked)
                  }
                  label={
                    <span className={styles.hostName}>
                      {state?.hostIdentity?.icon ? (
                        <MultiHostHostMarker
                          icon={state.hostIdentity.icon}
                          displayName={available.displayName}
                        />
                      ) : null}
                      <span className={styles.hostNameText}>
                        {available.displayName}
                      </span>
                    </span>
                  }
                  description={`@${available.relayUsername}`}
                />
                <span
                  className={styles.status}
                  title={state?.errorMessage}
                  data-testid={`active-hosts-status-${available.hostId}`}
                >
                  <MultiHostStatusDot status={status} />
                  {t(MULTI_HOST_STATUS_KEYS[status])}
                </span>
                <span className={styles.actions}>
                  {status === "offline" && available.checked && (
                    <Button
                      size="small"
                      onClick={() => workspace.retryHost(available.hostId)}
                    >
                      {t("activeHostsRetry")}
                    </Button>
                  )}
                  {needsSignIn && (
                    <Button
                      size="small"
                      variant="outline"
                      onClick={() => {
                        onClose();
                        signIn(available.hostId);
                      }}
                    >
                      {t("activeHostsSignIn")}
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Dialog>
  );
}

/**
 * Mounted once beside the remote routes: shows the shared Active Hosts
 * dialog wherever it was opened from, and remembers the host the route is
 * working on so host-scoped navigation from the merged Inbox returns there.
 */
export function MultiHostWorkspaceUiHost() {
  const { snapshot } = useMultiHostWorkspace();
  const open = useActiveHostsDialogOpen();
  const remote = useOptionalRemoteConnection();
  const currentHostId = remote?.currentHostId ?? null;
  const enabled = snapshot.enabled;
  const { pathname } = useLocation();
  const previousPathRef = useRef(pathname);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;

  // The merged Inbox's borrow serves the next route only if that route
  // reuses the tab's connection; leaving for login, share or another page
  // releases it, so an unused lease never pins a retired socket.
  useEffect(() => {
    const left = previousPathRef.current;
    previousPathRef.current = pathname;
    if (!enabled || left === pathname || !isMultiHostInboxPath(left)) return;
    if (routeReusesConnection(pathname)) return;
    // A terminally disconnected lease keeps its source with no connection;
    // release by ownership, not by the connection alone.
    const current = remoteRef.current;
    if (
      current?.connection ||
      current?.isConnecting ||
      current?.activeSourceKey ||
      current?.currentHostId
    ) {
      current.disconnect(false);
    }
  }, [enabled, pathname]);
  const routeHostChecked =
    !!currentHostId &&
    snapshot.hosts.some((host) => host.hostId === currentHostId);

  useEffect(() => {
    if (enabled && currentHostId && routeHostChecked) {
      recordLastActiveWorkspaceHost(currentHostId);
    }
  }, [currentHostId, enabled, routeHostChecked]);

  useEffect(() => {
    if (!enabled) closeActiveHostsDialog();
  }, [enabled]);

  return enabled && open ? (
    <ActiveHostsDialog onClose={closeActiveHostsDialog} />
  ) : null;
}
