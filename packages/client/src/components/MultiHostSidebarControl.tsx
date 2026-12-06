import styles from "./MultiHostSidebarControl.module.css";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { openActiveHostsDialog } from "../hooks/useMultiHostWorkspaceUi";
import { useI18n } from "../i18n";
import { Badge } from "./ui/Badge";
import { SidebarNavButton } from "./SidebarNavItem";

const MAX_ICONS = 3;

/**
 * Replaces Switch Host while the multi-host workspace is on: a compact
 * summary of the active hosts (their markers and connected count, with an
 * offline cue) that opens the shared Active Hosts dialog.
 */
export function MultiHostSidebarControl({
  onNavigate,
}: {
  /** Closes the mobile drawer before the dialog opens. */
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const { snapshot } = useMultiHostWorkspace();
  const connected = snapshot.hosts.filter(
    (host) => host.status === "connected",
  );
  const icons = connected
    .map((host) => host.hostIdentity?.icon)
    .filter((icon): icon is string => !!icon)
    .slice(0, MAX_ICONS);
  const unavailable = snapshot.offlineCount + snapshot.signInRequiredCount;
  const label = t("multiHostSidebarActiveHosts");
  const title = t(
    unavailable > 0
      ? "multiHostSidebarActiveHostsTitleUnavailable"
      : "multiHostSidebarActiveHostsTitle",
    {
      connected: connected.length,
      total: snapshot.hosts.length,
      unavailable,
    },
  );

  return (
    <SidebarNavButton
      data-multi-host-sidebar-control
      label={label}
      title={title}
      onClick={() => {
        onNavigate?.();
        openActiveHostsDialog();
      }}
      icon={
        <span className={styles.icon}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2" y="3" width="20" height="7" rx="2" />
            <rect x="2" y="14" width="20" height="7" rx="2" />
            <line x1="6" y1="6.5" x2="6.01" y2="6.5" />
            <line x1="6" y1="17.5" x2="6.01" y2="17.5" />
          </svg>
          {unavailable > 0 && (
            <span className={styles.alertDot} aria-hidden="true" />
          )}
        </span>
      }
      trailing={
        <>
          {icons.length > 0 && (
            <span className={styles.icons} aria-hidden="true">
              {icons.join("")}
            </span>
          )}
          <Badge
            shape="count"
            size="small"
            tone={unavailable > 0 ? "warning" : "neutral"}
            data-testid="multi-host-sidebar-count"
          >
            {`${connected.length}/${snapshot.hosts.length}`}
          </Badge>
        </>
      }
    />
  );
}
