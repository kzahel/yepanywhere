import type { InboxItem } from "../api/inbox";
import { useI18n } from "../i18n";
import {
  fleetHostIcon,
  fleetHostName,
  peerLauncherHost,
} from "../lib/fleetHostDisplay";
import { describeProviderRuntimeStatus } from "../lib/providerRuntimeStatus";
import { formatSessionRelativeTime } from "../lib/sessionAge";
import { ProviderBadge } from "./ProviderBadge";
import { SessionProviderPhasePill } from "./SessionProviderPhase";
import { Badge, type BadgeTone } from "./ui/Badge";
import styles from "./InboxSessionMetadata.module.css";

const VISIBLE_LABEL_PILLS = 3;

const VISIBILITY_BADGES = {
  "active-only": {
    label: "inboxVisibilityActiveOnly",
    tooltip: "inboxVisibilityActiveOnlyTooltip",
  },
  "attention-only": {
    label: "inboxVisibilityAttentionOnly",
    tooltip: "inboxVisibilityAttentionOnlyTooltip",
  },
} as const;

/**
 * Subdued label pills and a non-default Inbox visibility. An unlabeled
 * session with default visibility renders nothing.
 */
function InboxSessionLabels({ item }: { item: InboxItem }) {
  const { t } = useI18n();
  const labels = item.labels ?? [];
  const visibility =
    item.inboxVisibility && item.inboxVisibility !== "default"
      ? VISIBILITY_BADGES[item.inboxVisibility]
      : null;
  if (labels.length === 0 && !visibility) return null;
  const shown = labels.slice(0, VISIBLE_LABEL_PILLS);
  const hidden = labels.length - shown.length;
  return (
    <span className={styles.labels} data-inbox-session-labels>
      {visibility && (
        <Badge size="small" tooltip={t(visibility.tooltip)}>
          {t(visibility.label)}
        </Badge>
      )}
      {shown.map((label) => (
        <Badge key={label} size="small" className={styles.label}>
          {label}
        </Badge>
      ))}
      {hidden > 0 && (
        <Badge
          size="small"
          tooltip={t("inboxSessionLabels", { labels: labels.join(", ") })}
        >
          +{hidden}
        </Badge>
      )}
    </span>
  );
}

/** Which other server launched the session, when one did. */
function InboxPeerLauncher({ peer }: { peer: InboxItem["createdByPeer"] }) {
  const { t } = useI18n();
  if (!peer) return null;
  const host = peerLauncherHost(peer);
  const name = fleetHostName(host, t("fleetPeerFallback"));
  const hint = peer.titleHint?.trim();
  return (
    <Badge
      size="small"
      className={styles.peer}
      tooltip={
        hint
          ? t("inboxViaPeerTooltipTitled", { title: hint, peer: name })
          : t("inboxViaPeerTooltip", { peer: name })
      }
      data-testid="inbox-peer-launcher"
    >
      <span className={styles.peerText}>
        {t("inboxViaPeer", { peer: `${fleetHostIcon(host)} ${hint || name}` })}
      </span>
    </Badge>
  );
}

export function InboxSessionMetadata({
  item,
  showProjectName,
  showActivity,
  badge,
}: {
  item: InboxItem;
  showProjectName: boolean;
  showActivity: boolean;
  badge?: { label: string; tone: BadgeTone } | null;
}) {
  const { t } = useI18n();
  const config = item.modelConfig;
  const runtime = item.providerRuntimeStatus
    ? describeProviderRuntimeStatus(item.providerRuntimeStatus, t)
    : null;
  return (
    <span className={styles.root} data-inbox-session-meta>
      <span className={styles.details}>
        {showProjectName && (
          <span className={styles.project} title={item.projectName}>
            {item.projectName}
          </span>
        )}
        <span className={styles.age}>
          {formatSessionRelativeTime(item.updatedAt)}
        </span>
        {runtime && (
          <Badge
            tone={runtime.tone === "danger" ? "danger" : "warning"}
            size="small"
            role="status"
            tooltip={runtime.title}
            className={styles.runtime}
            data-testid="inbox-provider-runtime-status"
          >
            {runtime.summary}
          </Badge>
        )}
        {badge && (
          <Badge tone={badge.tone} size="small">
            {t(badge.label as never)}
          </Badge>
        )}
        <InboxPeerLauncher peer={item.createdByPeer} />
        <InboxSessionLabels item={item} />
        {showActivity && item.providerPhase && (
          <span className={styles.activity}>
            <SessionProviderPhasePill providerPhase={item.providerPhase} />
          </span>
        )}
      </span>
      {config && (config.model || config.thinking || config.effort) && (
        <span className={styles.model} data-inbox-model>
          <span className={styles.fullModel}>
            <ProviderBadge {...config} showThinking />
          </span>
          <span className={styles.shortModel}>
            <ProviderBadge {...config} showThinking condensed />
          </span>
        </span>
      )}
    </span>
  );
}
