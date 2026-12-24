import styles from "./HostScopeDropdown.module.css";
import { useId } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useHostIdentity } from "../contexts/HostIdentityContext";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useOptionalMultiHostWorkspaceController } from "../contexts/MultiHostWorkspaceControllerContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { multiHostSignInPath } from "../hooks/useMultiHostHostActions";
import { useMultiHostWorkspaceEnabled } from "../hooks/useMultiHostWorkspacePreference";
import {
  openActiveHostsDialog,
  recordLastActiveWorkspaceHost,
} from "../hooks/useMultiHostWorkspaceUi";
import { type MessageKey, useI18n } from "../i18n";
import { getHostById } from "../lib/hostStorage";
import {
  hostScopedPath,
  stashHostScopeReturnState,
} from "../lib/hostScopeNavigation";
import {
  type MultiHostHostStatusKind,
  multiHostHostStatusKind,
} from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import {
  preservedRelayRouteState,
  relayRouteHostState,
} from "../lib/relayRouteHost";
import { getRelayBasePath } from "../lib/remoteRoutePaths";
import { MultiHostHostMarker, MultiHostStatusDot } from "./MultiHostHostMarker";
import { Button } from "./ui/Button";
import { Menu, MenuItem, MenuSeparator, useMenuTrigger } from "./ui/Menu";

export interface HostScopeDropdownProps {
  /**
   * This page on the chosen host, given that host's relay base path. By
   * default the current route's path moves to the host without its query.
   */
  pathFor?: (basePath: string) => string;
  /**
   * Page state the chosen host's page starts from (filters, an unsent
   * prompt), added beside the saved host id in route state.
   */
  stateFor?: (host: MultiHostWorkspaceHostState) => object | undefined;
  /** `header`: compact page-header trigger. `field`: a labeled form row. */
  variant?: "header" | "field";
  /** The visible label naming a `field` trigger. */
  labelId?: string;
}

/**
 * Whether host-scoped pages show the host selector: the multi-host workspace
 * is available here (remote web) and turned on. Observes only the opt-in,
 * and nothing at all where it is not requested or unavailable.
 */
export function useHostScopeEnabled(requested = true): boolean {
  const controller = useOptionalMultiHostWorkspaceController();
  return useMultiHostWorkspaceEnabled(requested && controller !== null);
}

/**
 * The current host of a host-scoped page, and a menu that moves the page to
 * another active workspace host over its warm connection (docs/tactical/203,
 * Slice 3). Renders nothing, and follows no pool state, unless the
 * experimental multi-host workspace is on.
 */
export function HostScopeDropdown(props: HostScopeDropdownProps) {
  return useHostScopeEnabled() ? <HostScopeMenu {...props} /> : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

type HostScopeStatus = MultiHostHostStatusKind | "current";

const STATUS_KEYS: Record<HostScopeStatus, MessageKey> = {
  current: "hostScopeStatusCurrent",
  connected: "hostScopeStatusWarm",
  connecting: "activeHostsStatusConnecting",
  offline: "activeHostsStatusOffline",
  "sign-in-required": "activeHostsStatusSignInRequired",
  paused: "activeHostsStatusPaused",
};

interface HostScopeRow {
  hostId: string;
  displayName: string;
  relayUsername: string;
  relayUrl: string | undefined;
  icon: string | null;
  dot: MultiHostHostStatusKind;
  status: HostScopeStatus;
  /** The pooled host to switch to; null for an unchecked current host. */
  host: MultiHostWorkspaceHostState | null;
}

function relayLabel(relayUrl: string | undefined, withPath: boolean): string {
  if (!relayUrl) return "";
  try {
    const url = new URL(relayUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return withPath && path ? `${url.host}${path}` : url.host;
  } catch {
    return relayUrl;
  }
}

/**
 * Successively more specific names for a saved host's relay endpoint: its
 * relay, the relay with its path, then the signed-in account, then a stable
 * piece of the saved host id, which always differs.
 */
function hostQualifiers(row: HostScopeRow): string[] {
  const relay = relayLabel(row.relayUrl, true);
  const account = getHostById(row.hostId)?.srpUsername;
  return [
    relayLabel(row.relayUrl, false),
    relay,
    account ? `${relay} ${account}` : relay,
    `${relay} #${row.hostId.slice(-6)}`,
    `${relay} #${row.hostId}`,
  ];
}

/**
 * The qualifier that tells apart saved hosts sharing a relay username: the
 * least specific name no other such host shares.
 */
function hostQualifier(
  row: HostScopeRow,
  rows: readonly HostScopeRow[],
): string | null {
  const peers = rows.filter(
    (other) =>
      other.hostId !== row.hostId && other.relayUsername === row.relayUsername,
  );
  if (peers.length === 0) return null;
  const own = hostQualifiers(row);
  const theirs = peers.map(hostQualifiers);
  const level = own.findIndex(
    (name, index) => !theirs.some((other) => other[index] === name),
  );
  return own[level === -1 ? own.length - 1 : level] ?? null;
}

function buildRows(
  hosts: readonly MultiHostWorkspaceHostState[],
  currentHostId: string | null,
  liveIcon: string | null,
  connected: boolean,
): HostScopeRow[] {
  const rows: HostScopeRow[] = hosts.map((host) => {
    const current = host.hostId === currentHostId;
    const dot = multiHostHostStatusKind(host.status);
    return {
      hostId: host.hostId,
      displayName: host.displayName,
      relayUsername: host.relayUsername,
      relayUrl: host.relayUrl,
      icon: host.hostIdentity?.icon ?? (current ? liveIcon : null),
      dot,
      status: current ? "current" : dot,
      host,
    };
  });
  // A page on a host that is not checked still names its own host, so the
  // trigger never goes blank while the user is working there.
  const saved =
    currentHostId && !rows.some((row) => row.hostId === currentHostId)
      ? getHostById(currentHostId)
      : undefined;
  if (saved?.relayUsername) {
    rows.unshift({
      hostId: saved.id,
      displayName: saved.displayName,
      relayUsername: saved.relayUsername,
      relayUrl: saved.relayUrl,
      icon: liveIcon,
      dot: connected ? "connected" : "connecting",
      status: "current",
      host: null,
    });
  }
  return rows;
}

function ChevronIcon() {
  return (
    <svg
      className={styles.chevron}
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function HostScopeMenu({
  pathFor,
  stateFor,
  variant = "header",
  labelId,
}: HostScopeDropdownProps) {
  const { t } = useI18n();
  const { hosts } = useMultiHostWorkspace().snapshot;
  const navigate = useNavigate();
  const location = useLocation();
  const { pathname } = location;
  const remote = useOptionalRemoteConnection();
  const { icon: liveIcon } = useHostIdentity();
  const { open, close, anchorRef, triggerProps } = useMenuTrigger();
  const valueId = useId();
  const currentHostId = remote?.currentHostId ?? null;
  const rows = buildRows(hosts, currentHostId, liveIcon, !!remote?.connection);
  const current = rows.find((row) => row.status === "current") ?? null;

  const account = (row: HostScopeRow) => {
    const qualifier = hostQualifier(row, rows);
    return qualifier
      ? t("hostScopeAccountQualified", {
          account: row.relayUsername,
          qualifier,
        })
      : t("hostScopeAccount", { account: row.relayUsername });
  };

  /**
   * Names this entry's saved host before leaving it. A page opened from a
   * bare relay URL has no host id in its entry, and Back would otherwise
   * reopen whichever saved host behind this relay username was used last.
   */
  const stampCurrentEntry = () => {
    if (!currentHostId || preservedRelayRouteState(location.state)) return;
    const hostState = relayRouteHostState(currentHostId);
    const entry: unknown = window.history.state;
    if (isRecord(entry) && entry.key === location.key) {
      // A browser history entry: patch the router's state in place, keeping
      // what pages store beside it (All Sessions' remembered controls).
      window.history.replaceState(
        {
          ...entry,
          usr: { ...(isRecord(entry.usr) ? entry.usr : {}), ...hostState },
        },
        "",
      );
      return;
    }
    void navigate(
      { pathname, search: location.search, hash: location.hash },
      {
        replace: true,
        state: {
          ...(isRecord(location.state) ? location.state : {}),
          ...hostState,
        },
      },
    );
  };

  const select = (row: HostScopeRow) => {
    const host = row.host;
    if (row.status === "current" || !host) return;
    recordLastActiveWorkspaceHost(host.hostId);
    const basePath = getRelayBasePath(host.relayUsername);
    const path = pathFor
      ? pathFor(basePath)
      : hostScopedPath(pathname, basePath);
    stampCurrentEntry();
    if (row.status === "sign-in-required") {
      // The login returns by URL alone; the page's state (filters, unsent
      // text) waits in this tab for that host's page.
      const carried = stateFor?.(host);
      if (carried) {
        stashHostScopeReturnState(
          host.hostId,
          path.split(/[?#]/)[0] ?? path,
          carried,
        );
      }
      void navigate(multiHostSignInPath(host.hostId, path));
      return;
    }
    // The saved host id picks this host even when another saved host
    // shares its relay username (lib/relayRouteHost).
    navigate(path, {
      state: { ...stateFor?.(host), ...relayRouteHostState(host.hostId) },
    });
  };

  const field = variant === "field";
  const currentName = current?.displayName ?? t("hostScopeChooseHost");
  return (
    <>
      <Button
        {...triggerProps}
        variant="outline"
        size="small"
        className={field ? styles.fieldTrigger : styles.headerTrigger}
        data-selected={open}
        aria-label={
          field ? undefined : t("hostScopeTriggerLabel", { host: currentName })
        }
        aria-labelledby={field && labelId ? `${labelId} ${valueId}` : undefined}
        data-host-scope-trigger={current?.hostId ?? ""}
      >
        <span className={styles.triggerBody}>
          {current?.icon ? (
            <MultiHostHostMarker
              icon={current.icon}
              displayName={current.displayName}
            />
          ) : null}
          <span
            id={valueId}
            className={`${styles.name}${current?.icon && !field ? ` ${styles.nameBesideIcon}` : ""}`}
          >
            {currentName}
          </span>
          {field && current ? (
            <span className={styles.account}>{account(current)}</span>
          ) : null}
        </span>
        <ChevronIcon />
      </Button>
      <Menu
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        placement={field ? "bottom-start" : "bottom-end"}
        selection="highlight"
        aria-label={t("hostScopeMenuLabel")}
        data-host-scope-menu
      >
        {rows.map((row) => (
          <MenuItem
            key={row.hostId}
            kind="radio"
            checked={row.status === "current"}
            icon={<MultiHostStatusDot status={row.dot} />}
            description={t("hostScopeRowDescription", {
              account: account(row),
              status: t(STATUS_KEYS[row.status]),
            })}
            data-host-scope-host={row.hostId}
            data-host-scope-status={row.status}
            onSelect={() => select(row)}
          >
            <span className={styles.rowLabel}>
              {row.icon ? (
                <MultiHostHostMarker
                  icon={row.icon}
                  displayName={row.displayName}
                />
              ) : null}
              <span className={styles.rowName}>{row.displayName}</span>
            </span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onSelect={openActiveHostsDialog} data-host-scope-choose>
          {t("hostScopeChooseActiveHosts")}
        </MenuItem>
      </Menu>
    </>
  );
}
