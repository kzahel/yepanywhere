import type {
  SessionClearloopBadge,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import type { AgentActivity } from "../hooks/useFileActivity";
import type { SessionRowTitleTooltip } from "../hooks/useSessionRowHoverPreview";
import { useI18n } from "../i18n";
import { formatBriefAge, formatSessionRelativeTime } from "../lib/sessionAge";
import type {
  ContextUsage,
  PendingInputType,
  ProviderName,
  SessionStatus,
} from "../types";
import btwStyles from "./BtwSessionAppearance.module.css";
import { ClearloopRemainingBadge } from "./ClearloopRemainingBadge";
import { ContextUsageIndicator } from "./ContextUsageIndicator";
import { ProviderBadge } from "./ProviderBadge";
import { SessionAppBadge } from "./SessionAppBadge";
import styles from "./SessionListItem.module.css";
import { SessionRowStar } from "./SessionListItemAccessories";
import {
  SessionProviderPhaseMark,
  SessionProviderPhasePill,
} from "./SessionProviderPhase";
import { SessionStatusBadge } from "./StatusBadge";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge, type BadgeTone } from "./ui/Badge";

interface SessionBtwBadgeProps {
  /** Where the badge leads; an aside without a known parent stays inert. */
  parentHref: string | null;
  onClick: (event: React.MouseEvent<HTMLSpanElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLSpanElement>) => void;
}

function SessionBtwBadge({
  parentHref,
  onClick,
  onKeyDown,
}: SessionBtwBadgeProps) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: clickable variant has link role and keyboard handling; inert variant only shows the badge
    <span
      className={`${styles.sessionBadge} ${btwStyles.sessionBadgeBtw}`}
      data-session-badge-btw
      data-session-badge
      title={
        parentHref
          ? "Open parent session with this /btw aside visible"
          : "/btw aside session"
      }
      role={parentHref ? "link" : undefined}
      tabIndex={parentHref ? 0 : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      /btw
    </span>
  );
}

function SessionDraftBadges({
  hasDraft,
  hasProjectQueue,
}: {
  hasDraft: boolean;
  hasProjectQueue: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
      {hasDraft && (
        <Badge tone="warning" size="small">
          Draft
        </Badge>
      )}
      {hasProjectQueue && (
        <Badge
          size="small"
          role="img"
          aria-label={t("projectQueueSidebarBadge")}
          tooltip={t("projectQueueSidebarBadge")}
        >
          Q
        </Badge>
      )}
    </>
  );
}

interface SessionRowTitleProps {
  visibleTitle: string;
  tooltipAttributes: SessionRowTitleTooltip;
  isStarred: boolean | undefined;
  /** Undefined where the row may not change its star. */
  onUnstar: (() => void) | undefined;
  isNewSession: boolean;
  /** Set on /btw asides only. */
  btwBadge: SessionBtwBadgeProps | null;
  clearloop: SessionClearloopBadge | undefined;
  hasDraft: boolean;
  hasProjectQueue: boolean;
}

/** The title line of a card-mode row. */
export function SessionCardTitle({
  visibleTitle,
  tooltipAttributes,
  isStarred,
  onUnstar,
  isNewSession,
  btwBadge,
  clearloop,
  hasDraft,
  hasProjectQueue,
  titleContent,
  actionPadClassName,
  showThinking,
  providerPhase,
  isArchived,
}: SessionRowTitleProps & {
  titleContent: ReactNode;
  /** Keeps the title clear of the actions over the card's corner. */
  actionPadClassName: string | undefined;
  showThinking: boolean;
  providerPhase: SessionProviderPhase | undefined;
  isArchived: boolean | undefined;
}) {
  return (
    <strong
      className={`${styles.sessionListItemTitle} ${actionPadClassName}`}
      data-session-list-item__title
      {...tooltipAttributes}
    >
      {isStarred && <SessionRowStar size={12} onUnstar={onUnstar} />}
      {showThinking && (
        <SessionProviderPhaseMark
          phase={isNewSession ? undefined : providerPhase?.phase}
        />
      )}
      {btwBadge && <SessionBtwBadge {...btwBadge} />}
      {titleContent ?? (
        <span className={styles.cardTitleText}>{visibleTitle}</span>
      )}
      {clearloop !== undefined && <ClearloopRemainingBadge badge={clearloop} />}
      <SessionDraftBadges
        hasDraft={hasDraft}
        hasProjectQueue={hasProjectQueue}
      />
      {isArchived && <Badge size="small">Archived</Badge>}
    </strong>
  );
}

/** Compact mode: single line with badges. */
export function SessionCompactTitleRow({
  visibleTitle,
  tooltipAttributes,
  isStarred,
  onUnstar,
  isNewSession,
  btwBadge,
  clearloop,
  hasDraft,
  hasProjectQueue,
  appKey,
}: SessionRowTitleProps & { appKey: string }) {
  return (
    <span
      className={styles.sessionListItemTitleRow}
      data-session-list-item__title-row
    >
      {isStarred && <SessionRowStar onUnstar={onUnstar} />}
      <span
        className={styles.sessionListItemTitleText}
        data-session-list-item__title-text
        {...tooltipAttributes}
      >
        {isNewSession && <ThinkingIndicator />}
        {btwBadge && <SessionBtwBadge {...btwBadge} />}
        <span>{visibleTitle}</span>
        {clearloop !== undefined && (
          <ClearloopRemainingBadge badge={clearloop} />
        )}
      </span>
      <SessionAppBadge appKey={appKey} />
      <SessionDraftBadges
        hasDraft={hasDraft}
        hasProjectQueue={hasProjectQueue}
      />
    </span>
  );
}

/** A card-mode row's default metadata line, left to right. */
export function SessionCardMetadata({
  provider,
  model,
  projectName,
  showTimestamp,
  updatedAt,
  createdAt,
  userTurnCount,
  systemTurnCount,
  executor,
  showContextUsage,
  contextUsage,
  customBadge,
  showProviderPhase,
  providerPhase,
  showStatusBadge,
  status,
  pendingInputType,
  activity,
  hasUnread,
}: {
  provider: ProviderName | undefined;
  model: string | undefined;
  /** Undefined where the row does not name its project. */
  projectName: string | undefined;
  showTimestamp: boolean;
  updatedAt: string | undefined;
  createdAt: string | undefined;
  userTurnCount: number | undefined;
  systemTurnCount: number | undefined;
  executor: string | undefined;
  showContextUsage: boolean;
  contextUsage: ContextUsage | undefined;
  customBadge: { label: string; tone: BadgeTone } | null | undefined;
  showProviderPhase: boolean;
  providerPhase: SessionProviderPhase | undefined;
  showStatusBadge: boolean;
  status: SessionStatus | undefined;
  pendingInputType: PendingInputType | undefined;
  activity: AgentActivity | undefined;
  hasUnread: boolean | undefined;
}) {
  const { t } = useI18n();
  // `formatBriefAge` returns null for unknown/default (epoch) timestamps, so a
  // missing creation time renders nothing rather than "Created 20625d ago".
  const briefAge = formatBriefAge(createdAt);
  return (
    <span className={styles.sessionListItemMeta} data-session-list-item__meta>
      {provider && (
        <ProviderBadge
          provider={provider}
          model={model}
          className={styles.sessionListItemProviderBadge}
          data-session-list-item__provider-badge
        />
      )}
      {projectName && (
        <span
          className={styles.sessionListItemProject}
          data-session-list-item__project
        >
          {projectName}
        </span>
      )}
      {showTimestamp && updatedAt && formatSessionRelativeTime(updatedAt)}
      {briefAge && (
        <span data-session-list-item__age="" title={t("sessionListAgeTitle")}>
          Created {briefAge} ago
        </span>
      )}
      {(userTurnCount != null || systemTurnCount != null) && (
        <span title="User / system (assistant) turns (cached)">
          U:{userTurnCount ?? 0} S:{systemTurnCount ?? 0}
        </span>
      )}
      {executor && (
        <Badge
          size="small"
          mono
          tooltip={`Running on ${executor}`}
          className={styles.executor}
        >
          <span className={styles.executorText}>{executor}</span>
        </Badge>
      )}
      {showContextUsage && (
        <ContextUsageIndicator usage={contextUsage} size={14} />
      )}
      {customBadge && (
        <Badge tone={customBadge.tone} size="small">
          {customBadge.label}
        </Badge>
      )}
      {showProviderPhase && providerPhase && (
        <SessionProviderPhasePill providerPhase={providerPhase} />
      )}
      {showStatusBadge && status && (
        <SessionStatusBadge
          status={status}
          pendingInputType={pendingInputType}
          hasUnread={hasUnread}
          activity={activity}
        />
      )}
    </span>
  );
}
