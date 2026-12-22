import pageStyles from "../layouts/PageLayout.module.css";
import collectionStyles from "./CollectionLayout.module.css";
import {
  INBOX_HIERARCHY_CAPABILITY,
  SESSION_CREATION_PROVENANCE_CAPABILITY,
  SESSION_LABELS_CAPABILITY,
  type ProjectQueueItemStatus,
  type ProjectQueueItemSummary,
  type ReviewInboxItem,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import { type InboxItem, useInboxContext } from "../contexts/InboxContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import {
  type InboxCreationFilter,
  useInboxCreationFilter,
} from "../hooks/useInboxCreationFilter";
import { useInboxActiveProjects } from "../hooks/useInboxActiveProjects";
import {
  type InboxHierarchyMode,
  useInboxHierarchyMode,
} from "../hooks/useInboxHierarchyMode";
import { useInboxFocusRetention } from "../hooks/useInboxFocusRetention";
import { useInboxIncludeHidden } from "../hooks/useInboxIncludeHidden";
import { useInboxLabelFilter } from "../hooks/useInboxLabelFilter";
import { useInboxRenameHold } from "../hooks/useInboxRenameHold";
import {
  type SelectableInboxRow,
  useInboxSelection,
} from "../hooks/useInboxSelection";
import { useInboxTreeExpansion } from "../hooks/useInboxTreeExpansion";
import { useProjectQueues } from "../hooks/useProjectQueues";
import { useCanUseBearerGrants } from "../hooks/useActingPrincipal";
import { usePublicShareStatus } from "../hooks/usePublicShareStatus";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useServerSettings } from "../hooks/useServerSettings";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import {
  useDraftSessionIds,
  useProjectQueuedSessionIds,
} from "../lib/clientSummaryStore";
import { activityBus } from "../lib/activityBus";
import {
  collectInboxLabels,
  filterInboxItems,
  inboxAncestorVisible,
  inboxViewFilterActive,
  type InboxViewFilters,
  matchesInboxFilters,
} from "../lib/inboxFilters";
import {
  flatInboxSections,
  groupInboxSections,
  type InboxTreeGroup,
  isLiveInboxSection,
} from "../lib/inboxHierarchy";
import { splitInboxSections } from "../lib/inboxSections";
import { updateMultiHostSessionMetadata } from "../lib/multiHostInbox";
import { setSessionUnread } from "../lib/sessionReadActions";

import type { Project } from "../types";
import { BulkActionBar } from "./BulkActionBar";
import { FilterDropdown, type FilterOption } from "./FilterDropdown";
import styles from "./InboxContent.module.css";
import { InboxLabelFilterDropdown } from "./InboxLabelFilterDropdown";
import { InboxProjectPills } from "./InboxProjectPills";
import {
  type InboxLabelEditor,
  InboxTierSection,
  InboxTierSelectButton,
  InboxTiers,
  REVIEW_OUTCOMES_TIER,
  TIER_CONFIGS,
  type TierConfig,
} from "./InboxTierSection";
import { InboxTreeCard } from "./InboxTreeCard";
import { SessionAsyncQuestionsButton } from "./SessionAsyncQuestionsButton";
import { Badge } from "./ui/Badge";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { SegmentedControl } from "./ui/SegmentedControl";

/**
 * Explicit module classes for the closed Project Queue status union.
 * Only the statuses with a rule get a class; `queued` styles the base
 * item and status pill alone, matching the legacy stylesheet.
 */
const QUEUE_ITEM_STATUS_CLASSES: Record<ProjectQueueItemStatus, string> = {
  queued: "",
  dispatching: "",
  failed: styles.queueItemFailed ?? "",
};

const QUEUE_STATUS_CLASSES: Record<ProjectQueueItemStatus, string> = {
  queued: "",
  dispatching: styles.queueItemStatusDispatching ?? "",
  failed: styles.queueItemStatusFailed ?? "",
};

type Translate = ReturnType<typeof useI18n>["t"];

const NO_LABELS: readonly string[] = [];

type PendingNewSessionProjectQueueItem = ProjectQueueItemSummary & {
  target: Extract<ProjectQueueItemSummary["target"], { type: "new-session" }>;
};

function isPendingNewSessionProjectQueueItem(
  item: ProjectQueueItemSummary,
): item is PendingNewSessionProjectQueueItem {
  return (
    item.target.type === "new-session" &&
    (item.status === "queued" ||
      item.status === "dispatching" ||
      item.status === "failed")
  );
}

function projectQueueStatusLabel(
  status: ProjectQueueItemSummary["status"],
  t: Translate,
): string {
  switch (status) {
    case "dispatching":
      return t("projectQueueStatusDispatching");
    case "failed":
      return t("projectQueueStatusFailed");
    case "queued":
      return t("projectQueueStatusQueued");
  }
}

function formatProjectQueueAge(timestamp: string, t: Translate): string {
  const then = new Date(timestamp).getTime();
  if (!Number.isFinite(then)) return "";
  const diffMs = Math.max(0, Date.now() - then);
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return t("projectQueueAgeJustNow");
  if (diffMins < 60) return t("projectQueueAgeMinutes", { count: diffMins });
  if (diffHours < 24) return t("projectQueueAgeHours", { count: diffHours });
  if (diffDays < 7) return t("projectQueueAgeDays", { count: diffDays });
  return new Date(timestamp).toLocaleDateString();
}

interface InboxSectionProps {
  config: TierConfig;
  groups: InboxTreeGroup<InboxItem>[];
  /** A card shown only while it is renamed; it takes no bulk action. */
  withdrawnId: string | null;
  isTreeExpanded: (rootId: string) => boolean;
  onToggleTree: (rootId: string) => void;
  projectQueueItems?: PendingNewSessionProjectQueueItem[];
  projectNameById: ReadonlyMap<string, string>;
  /** When true, hides project name (for single-project inbox) */
  hideProjectName?: boolean;
  /** Base path prefix for relay mode (e.g., "/remote/my-server") */
  basePath?: string;
  /** Set of session IDs that have unsent drafts */
  drafts: ReadonlySet<string>;
  /** Set of session IDs targeted by Project Queue items */
  projectQueuedSessionIds: ReadonlySet<string>;
  /** Whether public share creation controls should be exposed. */
  publicShareCreationReady: boolean;
  /** Whether direct public-share management is supported. */
  publicShareManagementAvailable: boolean;
  selectionMode: boolean;
  selectedKeys: ReadonlySet<string>;
  selectionPending: boolean;
  onSelect: (sessionId: string, selected: boolean, shiftKey?: boolean) => void;
  onStartSelect: (sessionId: string) => void;
  onRenamingChange: (sessionId: string, renaming: boolean) => void;
  onToggleTier: (keys: readonly string[]) => void;
  labelEditor?: InboxLabelEditor;
}

interface InboxProjectQueueItemProps {
  item: PendingNewSessionProjectQueueItem;
  projectName: string;
  basePath?: string;
  hideProjectName?: boolean;
}

function InboxProjectQueueItem({
  item,
  projectName,
  basePath = "",
  hideProjectName = false,
}: InboxProjectQueueItemProps) {
  const { t } = useI18n();
  const prompt = item.messagePreview.trim() || t("projectQueueAttachmentOnly");
  const targetTitle = item.target.title?.trim();
  const title = targetTitle || prompt;
  const showPromptPreview = !!targetTitle && targetTitle !== prompt;
  const age = formatProjectQueueAge(item.createdAt, t);
  const href = `${basePath}/projects?queueItem=${encodeURIComponent(item.id)}`;

  return (
    <li
      className={`${styles.queueItem} ${QUEUE_ITEM_STATUS_CLASSES[item.status]}`}
      data-inbox-project-queue-item-id={item.id}
    >
      <Link className={styles.queueItemLink} to={href}>
        <span className={styles.queueItemTitleRow}>
          <strong className={styles.queueItemTitle}>{title}</strong>
          <Badge size="small" className={styles.queueItemBadge}>
            {t("projectQueueTargetNewSession")}
          </Badge>
          <Badge
            size="small"
            role="img"
            aria-label={t("projectQueueSidebarBadge")}
            tooltip={t("projectQueueSidebarBadge")}
            className={styles.queueItemBadge}
          >
            Q
          </Badge>
        </span>
        {showPromptPreview && (
          <span className={styles.queueItemPreview}>{prompt}</span>
        )}
        <span className={styles.queueItemMeta}>
          {!hideProjectName && (
            <span className={styles.queueItemProject}>{projectName}</span>
          )}
          {age && <span>{age}</span>}
          <span
            className={`${styles.queueItemStatus} ${QUEUE_STATUS_CLASSES[item.status]}`}
          >
            {projectQueueStatusLabel(item.status, t)}
          </span>
        </span>
      </Link>
    </li>
  );
}

function InboxSection({
  config,
  groups,
  withdrawnId,
  isTreeExpanded,
  onToggleTree,
  projectQueueItems = [],
  projectNameById,
  hideProjectName,
  basePath = "",
  drafts,
  projectQueuedSessionIds,
  publicShareCreationReady,
  publicShareManagementAvailable,
  selectionMode,
  selectedKeys,
  selectionPending,
  onSelect,
  onStartSelect,
  onRenamingChange,
  onToggleTier,
  labelEditor,
}: InboxSectionProps) {
  const { t } = useI18n();
  const tierKeys = groups
    .map((group) => group.root.sessionId)
    .filter((sessionId) => sessionId !== withdrawnId);
  return (
    <InboxTierSection
      config={config}
      count={groups.length + projectQueueItems.length}
      headerAction={
        selectionMode && tierKeys.length > 0 ? (
          <InboxTierSelectButton
            tierKeys={tierKeys}
            selectedKeys={selectedKeys}
            onToggleTier={onToggleTier}
            disabled={selectionPending}
          />
        ) : undefined
      }
    >
      {projectQueueItems.map((item) => (
        <InboxProjectQueueItem
          key={item.id}
          item={item}
          projectName={
            projectNameById.get(item.projectId) ??
            t("projectQueueUnknownProject")
          }
          hideProjectName={hideProjectName}
          basePath={basePath}
        />
      ))}
      {groups.map((group) => (
        <InboxTreeCard
          key={group.root.sessionId}
          group={group}
          expanded={isTreeExpanded(group.root.sessionId)}
          onToggleExpanded={onToggleTree}
          showProjectName={!hideProjectName}
          basePath={basePath}
          hasDraft={drafts.has(group.root.sessionId)}
          hasProjectQueue={projectQueuedSessionIds.has(group.root.sessionId)}
          publicShareCreationReady={publicShareCreationReady}
          publicShareManagementAvailable={publicShareManagementAvailable}
          isSelected={selectedKeys.has(group.root.sessionId)}
          isSelectionMode={
            selectionMode && group.root.sessionId !== withdrawnId
          }
          onSelect={onSelect}
          onStartSelect={
            group.root.sessionId === withdrawnId ? undefined : onStartSelect
          }
          onRenamingChange={onRenamingChange}
          labelEditor={labelEditor}
        />
      ))}
    </InboxTierSection>
  );
}

function ReviewOutcomeSection({
  items,
  basePath,
  hideProjectName,
}: {
  items: ReviewInboxItem[];
  basePath: string;
  hideProjectName: boolean;
}) {
  const { t } = useI18n();
  const outcomes = items.flatMap((item) =>
    item.outcomes.map((outcome) => ({ item, outcome })),
  );
  return (
    <InboxTierSection
      config={REVIEW_OUTCOMES_TIER}
      count={outcomes.length}
      listClassName={styles.reviewOutcomeList}
    >
      {outcomes.map(({ item, outcome }) => {
        const reviewParams = new URLSearchParams({
          projectId: item.projectId,
          tab: "reviews",
          submission: item.submissionId,
        });
        return (
          <li
            key={`${item.submissionId}\0${outcome.siteId}\0${outcome.entryId}`}
            className={styles.reviewOutcomeCard}
          >
            <div className={styles.reviewOutcomeHead}>
              <Link to={`${basePath}/git-status?${reviewParams}`}>
                {item.name ?? t("sourceReviewUnreadSubmission")}
              </Link>
              <span>{reviewDispositionLabel(outcome.disposition, t)}</span>
            </div>
            <div className={styles.reviewOutcomeText}>{outcome.text}</div>
            <div className={styles.reviewOutcomeMeta}>
              {!hideProjectName && <span>{item.projectName}</span>}
              <span>{outcome.path}</span>
              {outcome.sessionId && (
                <Link
                  to={`${basePath}/projects/${encodeURIComponent(
                    item.projectId,
                  )}/sessions/${encodeURIComponent(outcome.sessionId)}`}
                >
                  {t("sourceReviewOutcomeSession")}
                </Link>
              )}
            </div>
          </li>
        );
      })}
    </InboxTierSection>
  );
}

function reviewDispositionLabel(
  disposition: ReviewInboxItem["outcomes"][number]["disposition"],
  t: Translate,
): string {
  if (disposition === "wont_fix") return t("sourceReviewOutcomeNoChange");
  if (disposition === "question") return t("sourceReviewOutcomeQuestion");
  return t("sourceReviewOutcomeDone");
}

export interface InboxContentProps {
  /** Optional projectId to filter inbox to a single project */
  projectId?: string;
  /** List of projects for the filter dropdown */
  projects?: Project[];
  /** Callback when project filter changes */
  onProjectChange?: (projectId: string | undefined) => void;
}

/**
 * Shared inbox content component.
 * Displays inbox tiers, refresh button, and empty/loading/error states.
 * Uses InboxContext for data - filtering is done client-side.
 */
export function InboxContent({
  projectId,
  projects,
  onProjectChange,
}: InboxContentProps) {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const { settings: serverSettings } = useServerSettings();
  const { version } = useVersion();
  const [savedCreatedVia, setCreatedVia] = useInboxCreationFilter();
  const creationProvenanceAvailable = serverHasCapability(
    version,
    SESSION_CREATION_PROVENANCE_CAPABILITY,
  );
  const createdVia = creationProvenanceAvailable ? savedCreatedVia : "all";
  const sessionLabelsAvailable = serverHasCapability(
    version,
    SESSION_LABELS_CAPABILITY,
  );
  const [savedLabels, setSelectedLabels] = useInboxLabelFilter();
  const [, setIncludeHidden] = useInboxIncludeHidden();
  const [savedLayout, setLayout] = useInboxHierarchyMode();
  const hierarchyAvailable = serverHasCapability(
    version,
    INBOX_HIERARCHY_CAPABILITY,
  );
  const layout: InboxHierarchyMode = hierarchyAvailable ? savedLayout : "flat";
  // Older servers keep the remembered choices but apply none of them.
  const selectedLabels = sessionLabelsAvailable ? savedLabels : NO_LABELS;
  const viewFilters = useMemo(
    (): InboxViewFilters => ({
      projectId,
      createdVia,
      labels: selectedLabels,
    }),
    [projectId, createdVia, selectedLabels],
  );
  const viewFiltered = inboxViewFilterActive(viewFilters);

  const publicShareManagementAvailable = useCanUseBearerGrants();
  const sourceReviewInboxEnabled =
    serverSettings?.sourceReviewSubmissionsEnabled ?? false;
  const [reviewInbox, setReviewInbox] = useState<ReviewInboxItem[]>([]);
  const [reviewInboxLoading, setReviewInboxLoading] = useState(false);
  const publicSharesEnabled = serverSettings?.publicSharesEnabled ?? false;
  const { status: publicShareStatus } = usePublicShareStatus({
    poll: publicSharesEnabled,
  });
  const publicShareCreationReady = publicShareStatus?.canCreate ?? false;
  const {
    needsAttention: allNeedsAttention,
    settledNeedsAttention,
    active: allActive,
    recentActivity: allRecentActivity,
    unread8h: allUnread8h,
    unread24h: allUnread24h,
    parents,
    hiddenChildCounts,
    loading,
    error,
    warning,
    refresh,
    refetch,
    includeHidden,
  } = useInboxContext();

  const needsAttention = useMemo(
    () => filterInboxItems(allNeedsAttention, viewFilters),
    [allNeedsAttention, viewFilters],
  );
  const active = useMemo(
    () => filterInboxItems(allActive, viewFilters),
    [allActive, viewFilters],
  );
  const recentActivity = useMemo(
    () => filterInboxItems(allRecentActivity, viewFilters),
    [allRecentActivity, viewFilters],
  );
  const unread8h = useMemo(
    () => filterInboxItems(allUnread8h, viewFilters),
    [allUnread8h, viewFilters],
  );
  const unread24h = useMemo(
    () => filterInboxItems(allUnread24h, viewFilters),
    [allUnread24h, viewFilters],
  );
  // Labels on any loaded row, so narrowing by one label can still offer others.
  const knownLabels = useMemo(
    () =>
      sessionLabelsAvailable
        ? collectInboxLabels([
            ...allNeedsAttention,
            ...allActive,
            ...allRecentActivity,
            ...allUnread8h,
            ...allUnread24h,
          ])
        : NO_LABELS,
    [
      sessionLabelsAvailable,
      allNeedsAttention,
      allActive,
      allRecentActivity,
      allUnread8h,
      allUnread24h,
    ],
  );

  const totalSessionItems =
    needsAttention.length +
    active.length +
    recentActivity.length +
    unread8h.length +
    unread24h.length;

  const [refreshing, setRefreshing] = useState(false);

  const loadReviewInbox = useCallback(async () => {
    if (!sourceReviewInboxEnabled) {
      setReviewInbox([]);
      setReviewInboxLoading(false);
      return;
    }
    setReviewInboxLoading(true);
    try {
      const result = await api.listReviewInbox();
      setReviewInbox(result.items);
    } finally {
      setReviewInboxLoading(false);
    }
  }, [sourceReviewInboxEnabled]);

  useEffect(() => {
    void loadReviewInbox().catch(() => {
      // The ordinary Inbox remains usable if the optional feed fails.
    });
    if (!sourceReviewInboxEnabled) return;
    return activityBus.on("review-response-changed", () => {
      void loadReviewInbox().catch(() => {
        // Preserve the last accepted outcome cards on transient failures.
      });
    });
  }, [loadReviewInbox, sourceReviewInboxEnabled]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refresh(),
        loadReviewInbox().catch(() => {
          // The review feed is optional; retain its last accepted cards.
        }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  // Background-held sessions leave Active for their own section; every other
  // count and lookup keeps treating them as Active rows.
  const tierData = useMemo(
    () =>
      splitInboxSections({
        needsAttention,
        active,
        recentActivity,
        unread8h,
        unread24h,
      }),
    [needsAttention, active, recentActivity, unread8h, unread24h],
  );

  const liveSections = useMemo(
    () =>
      layout === "grouped"
        ? groupInboxSections({
            sections: tierData,
            parents: Object.fromEntries(
              Object.entries(parents).filter(
                ([, parent]) =>
                  matchesInboxFilters(parent, viewFilters) &&
                  inboxAncestorVisible(parent, includeHidden),
              ),
            ),
            hiddenChildCounts,
          })
        : flatInboxSections(tierData),
    [layout, tierData, parents, hiddenChildCounts, viewFilters, includeHidden],
  );
  const sourceRuntime = useCurrentSourceRuntime();
  const {
    sections: treeSections,
    holding: renameHeld,
    withdrawnId,
    onRenamingChange,
  } = useInboxRenameHold(
    liveSections,
    JSON.stringify([
      sourceRuntime.sourceKey,
      layout,
      includeHidden,
      viewFilters,
    ]),
  );
  const trees = useInboxTreeExpansion(treeSections, settledNeedsAttention);
  const focusRetention = useInboxFocusRetention<HTMLDivElement>(treeSections);

  // Only top-level cards are selectable, so a session nested under its creator
  // and also listed in Recent Activity has one selection key.
  const selectableRows = useMemo((): Array<
    SelectableInboxRow & { sessionId: string }
  > => {
    const rows: Array<SelectableInboxRow & { sessionId: string }> = [];
    for (const config of TIER_CONFIGS) {
      for (const { root, rootState } of treeSections[config.key]) {
        if (root.sessionId === withdrawnId) continue;
        rows.push({
          key: root.sessionId,
          sessionId: root.sessionId,
          hasUnread: root.hasUnread,
          isStarred: root.isStarred,
          isActive: isLiveInboxSection(rootState),
        });
      }
    }
    return rows;
  }, [treeSections, withdrawnId]);

  const setInboxRowUnread = useCallback(
    async (
      row: SelectableInboxRow & { sessionId: string },
      unread: boolean,
    ) => {
      await setSessionUnread(row.sessionId, unread);
    },
    [],
  );

  const updateInboxRowMetadata = useCallback(
    async (
      row: SelectableInboxRow & { sessionId: string },
      updates: { starred?: boolean; archived?: boolean },
    ) => {
      await api.updateSessionMetadata(row.sessionId, updates);
      activityBus.emitLocal("session-metadata-changed", {
        type: "session-metadata-changed",
        sessionId: row.sessionId,
        ...updates,
        timestamp: new Date().toISOString(),
      });
    },
    [],
  );

  const onAfterBulkMutate = useCallback(async () => {
    await refetch();
  }, [refetch]);

  const sourceRuntimeRef = useRef(sourceRuntime);
  sourceRuntimeRef.current = sourceRuntime;
  const labelEditor = useMemo((): InboxLabelEditor | undefined => {
    if (!sessionLabelsAvailable) return undefined;
    return {
      knownLabels,
      save: async (sessionId, update) => {
        // Bound to the host the save started on: the route may switch source
        // before the write settles, and neither the write nor its echo may
        // land on the new one.
        const target = sourceRuntimeRef.current;
        await updateMultiHostSessionMetadata(target, sessionId, update);
        target.summary.reportSessionCollectionMetadataChanged({
          type: "session-metadata-changed",
          sessionId,
          ...(update.labels !== undefined
            ? { labels: update.labels.length > 0 ? update.labels : null }
            : {}),
          ...(update.inboxVisibility !== undefined
            ? {
                inboxVisibility:
                  update.inboxVisibility === "default"
                    ? null
                    : update.inboxVisibility,
              }
            : {}),
          timestamp: new Date().toISOString(),
        });
        // Visibility changes Inbox membership, which only the server knows.
        if (sourceRuntimeRef.current === target) void refetch().catch(() => {});
      },
    };
  }, [sessionLabelsAvailable, knownLabels, refetch]);

  const selection = useInboxSelection({
    orderedItems: selectableRows,
    setUnread: setInboxRowUnread,
    updateMetadata: updateInboxRowMetadata,
    onAfterMutate: onAfterBulkMutate,
  });

  const visibleSessionProjectIds = useMemo(
    () => [
      ...new Set(
        [
          ...needsAttention,
          ...active,
          ...recentActivity,
          ...unread8h,
          ...unread24h,
        ]
          .map((item) => item.projectId)
          .filter(Boolean),
      ),
    ],
    [needsAttention, active, recentActivity, unread8h, unread24h],
  );
  const queueFeedProjectIds = useMemo(() => {
    if (projectId) return [projectId];
    if (projects && projects.length > 0) {
      return [...new Set(projects.map((project) => project.id))];
    }
    return visibleSessionProjectIds;
  }, [projectId, projects, visibleSessionProjectIds]);
  const projectNameById = useMemo(() => {
    const names = new Map(
      (projects ?? []).map((project) => [project.id, project.name]),
    );
    for (const item of [
      ...needsAttention,
      ...active,
      ...recentActivity,
      ...unread8h,
      ...unread24h,
    ]) {
      if (!names.has(item.projectId)) {
        names.set(item.projectId, item.projectName);
      }
    }
    return names;
  }, [projects, needsAttention, active, recentActivity, unread8h, unread24h]);
  // Keep the queue feed mounted for known inbox projects. Badge rendering
  // reads from the shared client summary store selector below, while new-session
  // queue items render as pending Active rows because they have no session yet.
  const projectQueues = useProjectQueues(queueFeedProjectIds);
  const rawProjectQueuedSessionIds = useProjectQueuedSessionIds(
    visibleSessionProjectIds,
  );
  const projectQueuedSessionIds = rawProjectQueuedSessionIds;
  const pendingNewSessionQueueItems = useMemo(
    () => projectQueues.items.filter(isPendingNewSessionProjectQueueItem),
    [projectQueues.items],
  );
  const filteredReviewInbox = useMemo(
    () =>
      projectId
        ? reviewInbox.filter((item) => item.projectId === projectId)
        : reviewInbox,
    [projectId, reviewInbox],
  );
  const reviewOutcomeCount = filteredReviewInbox.reduce(
    (count, item) => count + item.outcomes.length,
    0,
  );
  const totalItems =
    totalSessionItems + pendingNewSessionQueueItems.length + reviewOutcomeCount;

  const pageLoading =
    loading ||
    reviewInboxLoading ||
    (totalSessionItems === 0 &&
      pendingNewSessionQueueItems.length === 0 &&
      projectQueues.loading);
  const isEmpty = totalItems === 0 && !renameHeld && !pageLoading;

  const drafts = useDraftSessionIds();

  const activeProjects = useInboxActiveProjects({
    projects,
    projectId,
  });

  // Build project options for FilterDropdown
  const projectOptions: FilterOption<string>[] = projects
    ? [
        { value: "", label: t("inboxAllProjects") },
        ...projects.map((p) => ({ value: p.id, label: p.name })),
      ]
    : [];

  const handleProjectSelect = (selected: string[]) => {
    const value = selected[0] ?? "";
    onProjectChange?.(value === "" ? undefined : value);
  };

  return (
    <main className={pageStyles.pageScrollContainer} data-page-scroll-container>
      <div
        className={`${pageStyles.pageContentInner} ${styles.root} ${
          selection.selectedItems.length > 0 ? styles.withBulkBar : ""
        }`}
        data-page-content-inner
        {...focusRetention}
      >
        <div
          className={`${collectionStyles.inboxToolbar} ${styles.toolbar}`}
          data-inbox-toolbar
        >
          {hierarchyAvailable && (
            <div className={styles.layoutControls}>
              <SegmentedControl<InboxHierarchyMode>
                aria-label={t("inboxLayout")}
                size="small"
                value={layout}
                onChange={setLayout}
                options={[
                  { value: "flat", label: t("inboxLayoutFlat") },
                  { value: "grouped", label: t("inboxLayoutGrouped") },
                ]}
              />
              {trees.hasTrees && (
                <Button size="small" onClick={trees.toggleAll}>
                  {t(trees.allExpanded ? "inboxCollapseAll" : "inboxExpandAll")}
                </Button>
              )}
            </div>
          )}
          <SessionAsyncQuestionsButton
            projectId={projectId}
            basePath={basePath}
          />
          {projects && projects.length > 0 && (
            <FilterDropdown
              label={t("inboxFilterProject")}
              options={projectOptions}
              selected={[projectId ?? ""]}
              onChange={handleProjectSelect}
              multiSelect={false}
              placeholder={t("inboxAllProjects")}
            />
          )}
          {creationProvenanceAvailable && (
            <FilterDropdown<InboxCreationFilter>
              label={t("inboxStartedVia")}
              placeholder={t("inboxAllSessions")}
              options={[
                {
                  value: "all",
                  label: t("inboxAllSessions"),
                  clearSelection: true,
                },
                { value: "ui", label: t("inboxStartedViaUi") },
                { value: "api", label: t("inboxStartedViaApi") },
                {
                  value: "unspecified",
                  label: t("inboxStartedViaUnspecified"),
                },
              ]}
              selected={createdVia === "all" ? [] : [createdVia]}
              onChange={(selected) => setCreatedVia(selected[0] ?? "all")}
              multiSelect={false}
            />
          )}
          {sessionLabelsAvailable && (
            <InboxLabelFilterDropdown
              labels={knownLabels}
              selected={selectedLabels}
              onChange={setSelectedLabels}
            />
          )}
          {sessionLabelsAvailable && (
            <Button
              variant={includeHidden ? "primary" : "secondary"}
              aria-pressed={includeHidden}
              title={t("inboxShowHiddenTooltip")}
              onClick={() => setIncludeHidden(!includeHidden)}
            >
              {t("inboxShowHidden")}
            </Button>
          )}
          <Button
            variant={selection.selectionMode ? "primary" : "secondary"}
            aria-pressed={selection.selectionMode}
            disabled={
              selection.pending ||
              (!selection.selectionMode && totalSessionItems === 0)
            }
            onClick={() => {
              if (selection.selectionMode) {
                selection.exitSelectionMode();
              } else {
                selection.enterSelectionMode();
              }
            }}
          >
            {selection.selectionMode ? t("inboxSelectDone") : t("inboxSelect")}
          </Button>
          <Button
            onClick={handleRefresh}
            disabled={refreshing || loading}
            busy={refreshing}
          >
            {!refreshing && (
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
                <polyline points="23 4 23 10 17 10" />
                <polyline points="1 20 1 14 7 14" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            )}
            {refreshing ? t("inboxRefreshing") : t("inboxRefresh")}
          </Button>
        </div>

        {onProjectChange && activeProjects.length > 0 && (
          <InboxProjectPills
            projects={activeProjects}
            projectId={projectId}
            onProjectChange={onProjectChange}
          />
        )}

        {pageLoading && (
          <p className={pageStyles.loading} data-loading>
            {t("inboxLoading")}
          </p>
        )}

        {error && (
          <Banner tone="error">
            {t("inboxError", { message: error.message })}
          </Banner>
        )}

        {warning && (
          <Banner tone="warning">{t("inboxIncompleteWarning")}</Banner>
        )}

        {selection.actionError && (
          <Banner
            tone="error"
            compact
            className={styles.actionBanner}
            onDismiss={selection.dismissError}
            dismissLabel={t("inboxUndoDismiss")}
          >
            {selection.actionError}
          </Banner>
        )}

        {selection.undoState && (
          <Banner
            tone="info"
            compact
            className={styles.actionBanner}
            actions={
              <Button
                size="small"
                variant="secondary"
                disabled={selection.pending}
                onClick={() => void selection.runUndo()}
              >
                {t("inboxUndo")}
              </Button>
            }
            onDismiss={selection.dismissUndo}
            dismissLabel={t("inboxUndoDismiss")}
          >
            {selection.undoState.message}
          </Banner>
        )}

        {!pageLoading && !error && !warning && isEmpty && (
          <div className={collectionStyles.inboxEmpty} data-inbox-empty>
            <svg
              width="48"
              height="48"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
            <h3>
              {t(viewFiltered ? "inboxFilteredEmptyTitle" : "inboxEmptyTitle")}
            </h3>
            <p>
              {selectedLabels.length > 0
                ? t("inboxFilteredEmptyDescriptionLabels")
                : viewFiltered
                  ? t("inboxFilteredEmptyDescription")
                  : projectId
                    ? t("inboxEmptyDescriptionProject")
                    : t("inboxEmptyDescription")}
            </p>
          </div>
        )}

        {!pageLoading && !error && !isEmpty && (
          <InboxTiers>
            {filteredReviewInbox.length > 0 && (
              <ReviewOutcomeSection
                items={filteredReviewInbox}
                basePath={basePath}
                hideProjectName={!!projectId}
              />
            )}
            {TIER_CONFIGS.map((config) => (
              <InboxSection
                key={config.key}
                config={config}
                groups={treeSections[config.key]}
                withdrawnId={withdrawnId}
                isTreeExpanded={trees.isExpanded}
                onToggleTree={trees.toggle}
                projectQueueItems={
                  config.key === "active" ? pendingNewSessionQueueItems : []
                }
                projectNameById={projectNameById}
                hideProjectName={!!projectId}
                basePath={basePath}
                drafts={drafts}
                projectQueuedSessionIds={projectQueuedSessionIds}
                publicShareCreationReady={publicShareCreationReady}
                publicShareManagementAvailable={publicShareManagementAvailable}
                selectionMode={selection.selectionMode}
                selectedKeys={selection.selectedKeys}
                selectionPending={selection.pending}
                onSelect={selection.toggleItem}
                onStartSelect={selection.enterSelectionWith}
                onRenamingChange={onRenamingChange}
                onToggleTier={selection.toggleTier}
                labelEditor={labelEditor}
              />
            ))}
          </InboxTiers>
        )}
      </div>
      <BulkActionBar
        prioritizeMarkRead
        selectedCount={selection.selectedItems.length}
        onArchive={() => selection.applyAction("archive")}
        onUnarchive={async () => {}}
        onStar={() => selection.applyAction("star")}
        onUnstar={() => selection.applyAction("unstar")}
        onMarkRead={() => selection.applyAction("read")}
        onMarkUnread={() => selection.applyAction("unread")}
        onClearSelection={selection.exitSelectionMode}
        isPending={selection.pending}
        canArchive={selection.selectedItems.length > 0}
        canUnarchive={false}
        canStar={selection.selectedItems.some((item) => !item.isStarred)}
        canUnstar={selection.selectedItems.some((item) => item.isStarred)}
        canMarkRead={selection.selectedItems.some((item) => item.hasUnread)}
        canMarkUnread={selection.selectedItems.some((item) => !item.hasUnread)}
      />
    </main>
  );
}
