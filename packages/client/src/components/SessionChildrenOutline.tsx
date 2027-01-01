import { useCallback, useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { AgentActivity } from "../hooks/useFileActivity";
import { useProviderChildStatuses } from "../hooks/useProviderChildStatuses";
import { useI18n } from "../i18n";
import {
  providerChildActivityLevels,
  providerChildSessionHref,
  providerChildTitle,
} from "../lib/providerChildSessions";
import {
  type ProviderChildDisplayStatus,
  type ProviderChildTurn,
  providerChildTurn,
} from "../lib/providerChildStatus";
import { formatBriefAge } from "../lib/sessionAge";
import {
  rememberDistinctNativeViewer,
  sessionViewerHref,
} from "../lib/sessionViewerUrl";
import type { ProviderChildSessionSummary } from "../types";
import { getSessionDisplayTitle } from "../utils";
import {
  PROVIDER_CHILD_STATUS_LABELS,
  ProviderChildStatusBadge,
  SpokenProviderChildStatus,
} from "./ProviderChildStatus";
import styles from "./SessionChildrenOutline.module.css";
import type { SessionNavigationIntent } from "./sessionListItemTypes";
import { SessionProviderCue } from "./SessionProviderCue";
import { SessionProviderPhaseMark } from "./SessionProviderPhase";
import {
  getEffectiveSidebarActivity,
  isNestedCreatedSessionAlive,
  isNestedCreatedSessionNeedsAttention,
  type SidebarNestableSession,
} from "./sidebarCreatedSessionNesting";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";

export interface SessionChildrenSummary {
  hasChildren: boolean;
  totalCount: number;
  aliveCount: number;
  attentionCount: number;
  expanded: boolean;
  outlineId: string;
  listLabel: string;
  disclosureLabel: string;
  tooltip: string;
  collapsedAriaLabel: string;
  /** Each native child's shown status, by id. */
  childStatuses: ReadonlyMap<string, ProviderChildDisplayStatus>;
  toggleExpanded: () => void;
}

/**
 * The open state of a list of children: the user's, or open while the child
 * on screen is in it.
 */
export function useChildDisclosure(
  activeChildKey: string | null,
  kept?: { open: boolean; onOpenChange: (open: boolean) => void },
) {
  const [ownExpanded, setOwnExpanded] = useState(false);
  const userExpanded = kept?.open ?? ownExpanded;
  const setUserExpanded = kept?.onOpenChange ?? setOwnExpanded;
  const [dismissedActiveKey, setDismissedActiveKey] = useState<string | null>(
    null,
  );
  // Closed for this visit only; coming back to the child opens it again.
  if (dismissedActiveKey !== null && dismissedActiveKey !== activeChildKey)
    setDismissedActiveKey(null);
  const isAutoExpanded =
    activeChildKey !== null && activeChildKey !== dismissedActiveKey;
  const expanded = userExpanded || isAutoExpanded;

  const toggleExpanded = useCallback(() => {
    if (expanded) {
      setUserExpanded(false);
      if (activeChildKey !== null) {
        setDismissedActiveKey(activeChildKey);
      }
    } else {
      setUserExpanded(true);
      setDismissedActiveKey(null);
    }
  }, [activeChildKey, expanded, setUserExpanded]);

  return { expanded, toggleExpanded };
}

export function useSessionChildrenState({
  visibleTitle,
  parentActivity,
  childTurn = providerChildTurn(parentActivity),
  providerChildren,
  createdChildren,
  activeNestedSessionId,
  activeProviderChildId,
  folder,
}: {
  visibleTitle: string;
  parentActivity?: AgentActivity;
  childTurn?: ProviderChildTurn;
  providerChildren: readonly ProviderChildSessionSummary[];
  createdChildren: readonly SidebarNestableSession[];
  activeNestedSessionId?: string;
  activeProviderChildId?: string;
  /**
   * The created children are the sessions this row holds: they alone are
   * counted, and the open state is kept outside, where it outlives the row.
   */
  folder?: { open: boolean; onOpenChange: (open: boolean) => void };
}): SessionChildrenSummary {
  const { t } = useI18n();
  const outlineId = useId();

  const activeChildKey = activeNestedSessionId
    ? `session:${activeNestedSessionId}`
    : activeProviderChildId
      ? `agent:${activeProviderChildId}`
      : null;

  const { expanded, toggleExpanded } = useChildDisclosure(
    activeChildKey,
    folder,
  );

  const countedNative = folder ? 0 : providerChildren.length;
  const totalCount = createdChildren.length + countedNative;
  const hasChildren = createdChildren.length + providerChildren.length > 0;

  let attentionCount = 0;
  let aliveCreatedCount = 0;
  for (const child of createdChildren) {
    if (isNestedCreatedSessionNeedsAttention(child)) {
      attentionCount += 1;
    }
    if (isNestedCreatedSessionAlive(child)) {
      aliveCreatedCount += 1;
    }
  }
  const childStatuses = useProviderChildStatuses(providerChildren, childTurn);
  let aliveNativeCount = 0;
  for (const status of folder ? [] : childStatuses.values())
    if (status === "running") aliveNativeCount += 1;
  const aliveCount = aliveCreatedCount + aliveNativeCount;

  const providerOnly = createdChildren.length === 0;
  const nativeLabel = t(
    providerChildren.length === 1
      ? "providerChildrenCountOne"
      : "providerChildrenCountMany",
    { count: providerChildren.length },
  );
  const listLabel = folder
    ? t("sidebarFolderCount", { count: totalCount })
    : providerOnly
      ? nativeLabel
      : t(
          totalCount === 1
            ? "sidebarChildrenTotalOne"
            : "sidebarChildrenTotalMany",
          {
            count: totalCount,
          },
        );

  const childTitles = [
    ...createdChildren.map((child) => getSessionDisplayTitle(child)),
    ...(folder ? [] : providerChildren).map((child) =>
      providerChildTitle(child, t("providerChildFallback")),
    ),
  ];
  const tooltip = [listLabel, ...childTitles].join("\n");
  const disclosureLabel = t(
    folder
      ? expanded
        ? "sidebarFolderCollapse"
        : "sidebarFolderExpand"
      : expanded
        ? "providerChildrenCollapse"
        : "providerChildrenExpand",
    { title: visibleTitle },
  );

  const collapsedAriaLabel =
    attentionCount > 0
      ? t(
          folder
            ? "sidebarFolderAttention"
            : attentionCount === 1
              ? "sidebarChildrenAttentionOne"
              : "sidebarChildrenAttentionMany",
          { count: attentionCount, total: totalCount },
        )
      : aliveCount > 0
        ? t(
            folder
              ? "sidebarFolderActive"
              : aliveCount === 1
                ? "sidebarChildrenActiveOne"
                : "sidebarChildrenActiveMany",
            { active: aliveCount, total: totalCount },
          )
        : listLabel;

  return {
    hasChildren,
    totalCount,
    aliveCount,
    attentionCount,
    expanded,
    outlineId,
    listLabel,
    disclosureLabel,
    tooltip,
    collapsedAriaLabel,
    childStatuses,
    toggleExpanded,
  };
}

export function SessionChildrenCollapsedIndicator({
  summary,
}: {
  summary: Pick<
    SessionChildrenSummary,
    | "hasChildren"
    | "expanded"
    | "totalCount"
    | "aliveCount"
    | "attentionCount"
    | "collapsedAriaLabel"
    | "tooltip"
  >;
}) {
  if (!summary.hasChildren || summary.expanded) return null;

  if (summary.attentionCount > 0) {
    return (
      <Badge
        tone="info"
        size="small"
        shape="count"
        icon={<span className={styles.attentionDot} />}
        role="img"
        aria-label={summary.collapsedAriaLabel}
        tooltip={summary.tooltip}
      >
        {summary.aliveCount}
      </Badge>
    );
  }

  if (summary.aliveCount > 0) {
    return (
      <Badge
        size="small"
        shape="count"
        palette={{
          color: "var(--thinking-color)",
          soft: "color-mix(in srgb, var(--thinking-color) 15%, transparent)",
        }}
        icon={<ThinkingIndicator />}
        role="img"
        aria-label={summary.collapsedAriaLabel}
        tooltip={summary.tooltip}
      >
        {summary.aliveCount}
      </Badge>
    );
  }

  return (
    <span
      className={styles.collapsedMutedCount}
      role="img"
      aria-label={summary.collapsedAriaLabel}
      title={summary.tooltip}
    >
      {summary.totalCount}
    </span>
  );
}

interface SessionChildrenOutlineProps {
  id?: string;
  basePath: string;
  projectId: string;
  sessionId: string;
  providerChildren: readonly ProviderChildSessionSummary[];
  childStatuses: ReadonlyMap<string, ProviderChildDisplayStatus>;
  createdChildren: readonly SidebarNestableSession[];
  activeNestedSessionId?: string;
  activeProviderChildId?: string;
  label: string;
  onClearPreview: () => void;
  onNavigate?: () => void;
  onSessionNavigate?: (intent: SessionNavigationIntent) => void;
  onOpenNewTab?: (href: string) => void;
}

function getActivityRailClass(
  level: "latest" | "recent" | "older",
): string | undefined {
  if (level === "latest") {
    return `${styles.activityRail} ${styles.activityRailLatest}`;
  }
  if (level === "recent") {
    return `${styles.activityRail} ${styles.activityRailRecent}`;
  }
  return styles.activityRail;
}

export function SessionChildrenOutline({
  id,
  basePath,
  projectId,
  sessionId,
  providerChildren,
  childStatuses,
  createdChildren,
  activeNestedSessionId,
  activeProviderChildId,
  label,
  onClearPreview,
  onNavigate,
  onSessionNavigate,
  onOpenNewTab,
}: SessionChildrenOutlineProps) {
  const { t } = useI18n();
  const activityLevels = useMemo(
    () =>
      providerChildActivityLevels([
        ...createdChildren.map((child) => ({
          id: `v0:${child.id}`,
          updatedAt: child.updatedAt,
        })),
        ...providerChildren.map((child) => ({
          id: `native:${child.id}`,
          updatedAt: child.updatedAt,
        })),
      ]),
    [createdChildren, providerChildren],
  );

  return (
    <ul
      id={id}
      className={styles.outline}
      data-session-row-children
      aria-label={label}
      onPointerEnter={(event) => {
        event.stopPropagation();
        onClearPreview();
      }}
    >
      {createdChildren.map((child) => {
        const childTitle = getSessionDisplayTitle(child);
        const isCurrent = child.id === activeNestedSessionId;
        const effectiveActivity = getEffectiveSidebarActivity(child);
        const needsAttention = isNestedCreatedSessionNeedsAttention(child);
        const isWaitingPhase = child.providerPhase?.phase === "waiting";
        const isGenerating = effectiveActivity === "in-turn" && !isWaitingPhase;
        const isIdleUnread =
          !needsAttention &&
          !isWaitingPhase &&
          !isGenerating &&
          Boolean(child.hasUnread);
        const activityLevel = activityLevels.get(`v0:${child.id}`) ?? "older";
        const activityAge = formatBriefAge(child.updatedAt);
        const nativeViewer = {
          nativeSessionId: child.nativeSessionId,
          nativeSessionFamily: child.nativeSessionFamily,
        };
        const href = sessionViewerHref(
          basePath,
          child.projectId,
          child.id,
          nativeViewer,
        );
        const attentionLabel =
          child.pendingInputType === "tool-approval"
            ? t("sidebarChildNeedsApproval")
            : t("sidebarChildNeedsQuestion");

        return (
          <li key={`v0:${child.id}`} className={styles.outlineItem}>
            <Link
              to={href}
              className={`${styles.outlineLink} ${isCurrent ? styles.outlineLinkCurrent : ""}`}
              aria-current={isCurrent ? "page" : undefined}
              title={
                activityAge
                  ? `${childTitle} — ${t("providerChildActivityAge", {
                      age: activityAge,
                    })}`
                  : childTitle
              }
              onClick={(event) => {
                event.stopPropagation();
                if (event.metaKey || event.ctrlKey || event.shiftKey) {
                  if (onOpenNewTab) {
                    event.preventDefault();
                    onOpenNewTab(href);
                  }
                  return;
                }
                if (event.altKey) return;
                rememberDistinctNativeViewer(
                  child.projectId,
                  child.id,
                  nativeViewer,
                );
                onSessionNavigate?.({
                  event,
                  href,
                  projectId: child.projectId,
                  sessionId: child.id,
                });
                onNavigate?.();
              }}
              onAuxClick={(event) => {
                event.stopPropagation();
                if (event.button === 1 && onOpenNewTab) {
                  event.preventDefault();
                  onOpenNewTab(href);
                }
              }}
            >
              <span className={styles.statusSlot}>
                {needsAttention ? (
                  <span
                    className={styles.attentionDot}
                    role="img"
                    aria-label={attentionLabel}
                  />
                ) : isWaitingPhase ? (
                  <SessionProviderPhaseMark phase="waiting" />
                ) : isGenerating ? (
                  <ThinkingIndicator />
                ) : isIdleUnread ? (
                  <span
                    className={`${styles.activityRail} ${styles.activityRailUnread}`}
                    data-activity="unread"
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className={getActivityRailClass(activityLevel)}
                    data-activity={activityLevel}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span
                className={`${styles.outlineTitle} ${isIdleUnread ? styles.outlineTitleUnread : ""}`}
              >
                {childTitle}
              </span>
              {isIdleUnread && (
                <span className={styles.unreadLabel}>
                  {t("sessionUnreadLabel")}
                </span>
              )}
              {child.provider && (
                <span className={styles.providerCue}>
                  <SessionProviderCue provider={child.provider} />
                </span>
              )}
            </Link>
          </li>
        );
      })}
      {providerChildren.map((child) => {
        const childTitle = providerChildTitle(
          child,
          t("providerChildFallback"),
        );
        const isCurrent = child.id === activeProviderChildId;
        const activityLevel =
          activityLevels.get(`native:${child.id}`) ?? "older";
        const activityAge = formatBriefAge(child.updatedAt);
        const tagLabel =
          child.agentType || t("providerChildCompactTagFallback");
        const status = childStatuses.get(child.id) ?? "finished";
        const ended = status === "failed" || status === "interrupted";
        const titled = `${childTitle} — ${t(PROVIDER_CHILD_STATUS_LABELS[status])}`;

        return (
          <li key={`native:${child.id}`} className={styles.outlineItem}>
            <Link
              to={providerChildSessionHref(
                basePath,
                projectId,
                sessionId,
                child.id,
              )}
              className={`${styles.outlineLink} ${isCurrent ? styles.outlineLinkCurrent : ""}`}
              aria-current={isCurrent ? "page" : undefined}
              title={
                activityAge
                  ? `${titled} — ${t("providerChildActivityAge", {
                      age: activityAge,
                    })}`
                  : titled
              }
              onClick={(event) => {
                event.stopPropagation();
                if (
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  onNavigate?.();
                }
              }}
              onAuxClick={(event) => event.stopPropagation()}
            >
              <span className={styles.statusSlot}>
                {status === "running" ? (
                  <ThinkingIndicator />
                ) : (
                  <span
                    className={getActivityRailClass(activityLevel)}
                    data-activity={activityLevel}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className={styles.outlineTitle}>{childTitle}</span>
              {/* The row has room for one word; how it ended outranks its type. */}
              {ended ? (
                <ProviderChildStatusBadge status={status} />
              ) : (
                <>
                  <SpokenProviderChildStatus status={status} />
                  {tagLabel !== childTitle && (
                    <span className={styles.outlineTag}>{tagLabel}</span>
                  )}
                </>
              )}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
