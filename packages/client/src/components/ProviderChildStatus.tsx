import type { ReactNode } from "react";
import { useI18n } from "../i18n";
import type { ProviderChildDisplayStatus } from "../lib/providerChildStatus";
import styles from "./ProviderChildStatus.module.css";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";

/** The words for a native subagent's status, wherever one is shown. */
export const PROVIDER_CHILD_STATUS_LABELS = {
  running: "providerChildRunning",
  completed: "providerChildCompleted",
  failed: "providerChildFailed",
  interrupted: "providerChildInterrupted",
  finished: "providerChildFinished",
} as const satisfies Record<ProviderChildDisplayStatus, string>;

/** Words for screen readers only, beside a mark that shows the same. */
export function SpokenStatus({ children }: { children: ReactNode }) {
  return <span className={styles.spokenOnly}>{children}</span>;
}

/** A child's status, for screen readers only. */
export function SpokenProviderChildStatus({
  status,
}: {
  status: ProviderChildDisplayStatus;
}) {
  const { t } = useI18n();
  return <SpokenStatus>{t(PROVIDER_CHILD_STATUS_LABELS[status])}</SpokenStatus>;
}

/**
 * A native subagent's status beside its name. A child that ended without a
 * problem is the quiet case: its status is read out but not drawn, unless
 * `showSettled` asks for the word.
 */
export function ProviderChildStatusBadge({
  status,
  showSettled = false,
}: {
  status: ProviderChildDisplayStatus;
  showSettled?: boolean;
}) {
  const { t } = useI18n();
  const label = t(PROVIDER_CHILD_STATUS_LABELS[status]);
  switch (status) {
    case "running":
      return <ThinkingIndicator variant="pill" label={label} />;
    case "failed":
      return (
        <Badge size="small" tone="danger">
          {label}
        </Badge>
      );
    case "interrupted":
      return (
        <Badge size="small" tone="warning">
          {label}
        </Badge>
      );
    default:
      return showSettled ? (
        <Badge size="small">{label}</Badge>
      ) : (
        <SpokenProviderChildStatus status={status} />
      );
  }
}
