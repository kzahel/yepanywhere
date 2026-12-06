import styles from "./MultiHostHostMarker.module.css";
import { useI18n } from "../i18n";
import type { MultiHostHostStatusKind } from "../lib/multiHostInbox";
import { Badge } from "./ui/Badge";

/**
 * A row's source host: the server-owned emoji when the live connection
 * reported one, otherwise a subtle pill with the host's display name. Never
 * invents or caches a marker (topics/host-identity.md).
 */
export function MultiHostHostMarker({
  icon,
  displayName,
}: {
  icon: string | null;
  displayName: string;
}) {
  const { t } = useI18n();
  const label = t("multiHostHostMarkerLabel", { host: displayName });
  if (icon) {
    return (
      <span
        className={styles.icon}
        role="img"
        aria-label={label}
        title={displayName}
        data-multi-host-marker="icon"
      >
        {icon}
      </span>
    );
  }
  return (
    <Badge
      size="small"
      className={styles.pill}
      tooltip={displayName}
      data-testid="multi-host-marker-name"
    >
      <span className={styles.pillText}>{displayName}</span>
    </Badge>
  );
}

const DOT_CLASSES: Record<MultiHostHostStatusKind, string | undefined> = {
  connected: styles.dotConnected,
  connecting: styles.dotConnecting,
  offline: styles.dotOffline,
  "sign-in-required": styles.dotSignIn,
  paused: styles.dotPaused,
};

/** Decorative live status dot; pair it with text or an accessible name. */
export function MultiHostStatusDot({
  status,
}: {
  status: MultiHostHostStatusKind;
}) {
  return (
    <span
      className={`${styles.dot} ${DOT_CLASSES[status] ?? ""}`}
      aria-hidden="true"
      data-host-status={status}
    />
  );
}
