import { useIssuesEnabled } from "../hooks/useIssuesEnabled";
import { projectDisplayName } from "@yep-anywhere/shared";
import { useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { useNewSessionDraft } from "../hooks/useDrafts";
import { useProjectCodeNamePreferences } from "../hooks/useProjectCodeNamePreferences";
import { useProjectQueues } from "../hooks/useProjectQueues";
import { useProjects } from "../hooks/useProjects";
import { useListedProviderChildren } from "../hooks/useListedProviderChildren";
import {
  getProjectIdFromLocation,
  resolvePreferredProjectId,
} from "../hooks/useRecentProject";
import { usePublicShareStatus } from "../hooks/usePublicShareStatus";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useRouterDashboardSidebar } from "../hooks/useRouterDashboardSidebar";
import { useServerSettings } from "../hooks/useServerSettings";
import { useSidebarDuplicateHiding } from "../hooks/useSidebarDuplicateHiding";
import { useSidebarNestCreatedSessions } from "../hooks/useSidebarNestCreatedSessions";
import { useSidebarSessionRecords } from "../hooks/useSidebarSessionRecords";
import { useSidebarBossRecords } from "../hooks/useSidebarBossRecords";
import { useSidebarDisplayedSessions } from "../hooks/useSidebarDisplayedSessions";
import { useSidebarPendingQueue } from "../hooks/useSidebarPendingQueue";
import { useSidebarResizeDrag } from "../hooks/useSidebarResizeDrag";
import { useSidebarSectionExpansion } from "../hooks/useSidebarSectionExpansion";
import { useSidebarSessionOrder } from "../hooks/useSidebarSessionOrder";
import { useSidebarSessionPaging } from "../hooks/useSidebarSessionPaging";
import { useSidebarSwipeToClose } from "../hooks/useSidebarSwipeToClose";
import { useSidebarSwitchHost } from "../hooks/useSidebarSwitchHost";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "../hooks/useSidebarWidth";
import { useMediaGalleryEnabled } from "../hooks/useMediaGalleryEnabled";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { bangHistoryViewEnabled } from "../lib/bangCommandAvailability";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";
import {
  useDraftSessionIds,
  useInboxCounts,
  useInboxRowDetails,
  useProjectQueuedSessionIds,
  useProjectQueueSidebarCount,
} from "../lib/clientSummaryStore";
import {
  API_CLIENT_SECTION_PREFIX,
  isSidebarGroupExpanded,
} from "./sidebarSectionExpansion";
import { sessionCollectionRecordToGlobalSessionItem } from "../lib/sessionCollectionRecords";
import { getSessionDisplayTitle } from "../utils";
import {
  BOSS_MEMBERS_PREFIX,
  BOSS_SECTION_KEY,
  buildSidebarSessionSections,
  getEffectiveSidebarActivity,
  nestCreatedSidebarSessions,
  readProviderChildRouteFromPathname,
  type SidebarNestableSession,
} from "./sidebarCreatedSessionNesting";
import { useMultiHostSidebar } from "../hooks/useMultiHostSidebar";
import { MultiHostSidebarRecent } from "./MultiHostSidebarRecent";
import { useActingPrincipal } from "../hooks/useActingPrincipal";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { writeNewSessionProjectSnapshot } from "../lib/newSessionProjectSnapshot";
import { SessionListItem } from "./SessionListItem";
import type { SessionNavigationIntent } from "./sessionListItemTypes";
import sidebarStyles from "./Sidebar.module.css";
import { SidebarHeader } from "./SidebarHeader";
import { SidebarNavigation } from "./SidebarNavigation";
import { SidebarIcons, SidebarNavItem } from "./SidebarNavItem";
import { sidebarNavVisibility } from "./sidebarNavVisibility";
import { SidebarPendingQueueSection } from "./SidebarPendingQueueSection";
import { SidebarSessionSection } from "./SidebarSessionSection";

export { SidebarToggleIcon } from "./SidebarLauncher";

const EMPTY_RECORDS: readonly SessionCollectionRecord[] = [];

// Named with a `debugLog` prefix so the console-chatter scanner treats its
// console.debug site as dev-gated (topics/console-chatter.md); the call site
// still guards on import.meta.env.DEV so nothing runs in production.
function debugLogRepeatedSidebarSessionIds(
  sessions: readonly SidebarNestableSession[],
): void {
  const idCounts = new Map<string, number>();
  for (const session of sessions) {
    idCounts.set(session.id, (idCounts.get(session.id) ?? 0) + 1);
  }
  const repeatedIds = [...idCounts].filter(([, count]) => count > 1);
  if (repeatedIds.length > 0) {
    console.debug("[Sidebar] repeated session ids in recent list", repeatedIds);
  }
}

const CATEGORY_SECTION_PREFIX = "category:";
const CREATOR_SECTION_PREFIX = "user:";

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigate: () => void;
  onSessionNavigate?: (intent: SessionNavigationIntent) => void;

  /** Current session ID (for highlighting in sidebar) */
  currentSessionId?: string;

  /** Desktop mode: sidebar is always visible, no overlay */
  isDesktop?: boolean;
  /** Desktop mode: sidebar is collapsed (icons only) */
  isCollapsed?: boolean;
  /** Desktop mode: callback to toggle expanded/collapsed state */
  onToggleExpanded?: () => void;
  /** Desktop collapsed mode: remove the rail and leave a floating restore toggle */
  onMinimize?: () => void;
  /** Desktop mode: current sidebar width in pixels */
  sidebarWidth?: number;
  /** Desktop mode: called when resize starts */
  onResizeStart?: () => void;
  /** Desktop mode: called during resize with new width */
  onResize?: (width: number) => void;
  /** Desktop mode: called when resize ends */
  onResizeEnd?: () => void;
}

export function Sidebar({
  isOpen,
  onClose,
  onNavigate,
  onSessionNavigate,
  currentSessionId,
  // Desktop mode props
  isDesktop = false,
  isCollapsed = false,
  onToggleExpanded,
  onMinimize,
  sidebarWidth,
  onResizeStart,
  onResize,
  onResizeEnd,
}: SidebarProps) {
  const { t } = useI18n();
  // Get base path for relay mode (e.g., "/remote/my-server")
  const basePath = useRemoteBasePath();
  const { sidebarDuplicateHidingEnabled } = useSidebarDuplicateHiding();
  const { sidebarNestCreatedSessionsEnabled } = useSidebarNestCreatedSessions();
  const inboxRowDetails = useInboxRowDetails();
  const navigate = useNavigate();
  const location = useLocation();
  const remoteConnection = useOptionalRemoteConnection();
  const { settings: serverSettings } = useServerSettings();
  const issuesEnabled = useIssuesEnabled();
  // Limited users (topics/limited-users.md § Delivery v1): the acting
  // principal decides which nav entries are worth showing. Hiding is
  // cosmetic; the server refuses the same operations either way.
  const { principal: actingPrincipal, resolved: principalResolved } =
    useActingPrincipal();
  const sourceKey = useClientSummarySourceKey();
  const isLimitedUser = actingPrincipal.username !== null;
  const publicSharesEnabled = serverSettings?.publicSharesEnabled ?? false;
  const { status: publicShareStatus } = usePublicShareStatus({
    poll: publicSharesEnabled,
  });
  const publicShareCreationReady = publicShareStatus?.canCreate ?? false;
  const listedChildren = useListedProviderChildren();

  const {
    loading: sessionsLoading,
    hasMoreGlobalSessions,
    loadMoreGlobalSessions,
    hasMoreStarredSessions,
    loadMoreStarredSessions,
    sidebarCategoriesSupported,
    hasMoreCategorizedSessions,
    loadMoreCategorizedSessions,
    globalQueryRecords,
    starredSessionRecords,
    categorizedSessionRecords,
  } = useSidebarSessionRecords();

  // Global inbox count. Title badge updates are owned by the app shell.
  const { needsAttention: inboxCount } = useInboxCounts();
  const multiHost = useMultiHostSidebar(basePath, inboxCount);
  const { bossOf, bossRecords } = useSidebarBossRecords();
  const bossIds = useMemo(() => new Set(bossOf.values()), [bossOf]);

  // A limited user sees only their own sessions; grouping them under their
  // own name would just rename Last 24 Hours.
  const orderedSessions = useSidebarSessionOrder(
    globalQueryRecords,
    starredSessionRecords,
    sidebarCategoriesSupported ? categorizedSessionRecords : EMPTY_RECORDS,
    sidebarCategoriesSupported && !isLimitedUser,
    bossOf,
    bossRecords,
    // The all-hosts Recent list has no folders, so there a boss keeps its section.
    sidebarNestCreatedSessionsEnabled && !multiHost.mergedRecent,
  );

  // A boss, and what is under it, is listed however far back its row is.
  const bossRowMissing =
    bossRecords.filter(sessionCollectionRecordToGlobalSessionItem).length <
    bossOf.size;
  // biome-ignore lint/correctness/useExhaustiveDependencies: New records without the row ask for the page after them.
  useEffect(() => {
    if (bossRowMissing && hasMoreCategorizedSessions)
      void loadMoreCategorizedSessions();
  }, [
    bossRowMissing,
    hasMoreCategorizedSessions,
    loadMoreCategorizedSessions,
    categorizedSessionRecords,
  ]);

  const hasNewSessionDraft = useNewSessionDraft();

  // Server capabilities for feature gating
  const { version: versionInfo } = useVersion();
  const bangHistoryVisible = bangHistoryViewEnabled(
    serverSettings?.clientDefaults,
  );

  const { projectCodeNamesEnabled } = useProjectCodeNamePreferences();

  const { routerDashboardSidebarEnabled } = useRouterDashboardSidebar();
  const mediaGalleryEnabled = useMediaGalleryEnabled();
  const navVisibility = sidebarNavVisibility({
    isLimitedUser,
    versionInfo,
    pathname: location.pathname,
    basePath,
    mediaGalleryEnabled,
    issuesEnabled,
    bangHistoryVisible,
    routerDashboardSidebarEnabled,
  });

  const {
    projects,
    complete: projectsComplete,
    error: projectsError,
  } = useProjects();
  const sourceControlProjectId = useMemo(
    () =>
      getProjectIdFromLocation(location.pathname, location.search) ??
      resolvePreferredProjectId(
        projects,
        undefined,
        projectsComplete,
        sourceKey,
      ),
    [location.pathname, location.search, projects, projectsComplete, sourceKey],
  );
  useEffect(() => {
    if (!principalResolved || !projectsComplete || projectsError) return;
    writeNewSessionProjectSnapshot(
      sourceKey,
      actingPrincipal,
      projects,
      undefined,
      sourceControlProjectId,
    );
  }, [
    sourceKey,
    actingPrincipal,
    principalResolved,
    projects,
    projectsComplete,
    projectsError,
    sourceControlProjectId,
  ]);
  const sourceControlPath = sourceControlProjectId
    ? `/git-status?projectId=${encodeURIComponent(sourceControlProjectId)}`
    : "/git-status";
  const projectQueueSidebarCount = useProjectQueueSidebarCount(projects);
  const newSessionPath = "/new-session";
  const newSessionHref = `${basePath}${newSessionPath}`;

  const sidebarRef = useRef<HTMLElement>(null);
  const {
    sectionExpansion,
    setSidebarSectionExpanded,
    toggleSidebarGroupExpanded,
  } = useSidebarSectionExpansion();
  const sidebarLoadMoreKey = [
    starredSessionRecords.length,
    categorizedSessionRecords.length,
    sectionExpansion.collapsedGroups?.length ?? 0,
    orderedSessions.recent.length,
    orderedSessions.older.length,
    sectionExpansion.projectQueue,
    sectionExpansion.starred,
    sectionExpansion.recentDay,
    sectionExpansion.older,
  ].join("\0");
  const { sidebarSessionsRef, maybeLoadMoreSidebarSessions } =
    useSidebarSessionPaging(
      {
        hasMoreGlobalSessions,
        loadMoreGlobalSessions,
        hasMoreStarredSessions,
        loadMoreStarredSessions,
        hasMoreCategorizedSessions,
        loadMoreCategorizedSessions,
      },
      sidebarLoadMoreKey,
    );

  const { swipeOffset, handleTouchStart, handleTouchMove, handleTouchEnd } =
    useSidebarSwipeToClose(onClose);
  const { isResizing, handleResizeMouseDown } = useSidebarResizeDrag({
    isDesktop,
    isCollapsed,
    sidebarWidth,
    onResizeStart,
    onResize,
    onResizeEnd,
  });
  const switchHost = useSidebarSwitchHost(
    remoteConnection,
    navigate,
    onNavigate,
  );

  const rawSections = useMemo(
    () =>
      buildSidebarSessionSections(orderedSessions, inboxRowDetails, {
        category: CATEGORY_SECTION_PREFIX,
        creator: CREATOR_SECTION_PREFIX,
        apiClient: API_CLIENT_SECTION_PREFIX,
      }),
    [inboxRowDetails, orderedSessions],
  );
  const recentDaySessions = rawSections.recent;
  const sidebarProjectIds = rawSections.projectIds;

  const nestedSections = useMemo(
    () =>
      nestCreatedSidebarSessions(
        {
          starred: rawSections.starred,
          recent: multiHost.mergedRecent ? [] : rawSections.recent,
          older: rawSections.older,
          groupSessionLists: rawSections.groupSessionLists,
        },
        sidebarNestCreatedSessionsEnabled,
        bossIds,
      ),
    [
      bossIds,
      multiHost.mergedRecent,
      rawSections,
      sidebarNestCreatedSessionsEnabled,
    ],
  );
  const currentProviderChild = useMemo(
    () => readProviderChildRouteFromPathname(location.pathname),
    [location.pathname],
  );

  const sidebarCategoryNames = useMemo(
    () => orderedSessions.categories.map(({ name }) => name),
    [orderedSessions.categories],
  );
  const projectQueueProjectIds = useMemo(
    () =>
      projects
        .filter((project) => (project.projectQueueCount ?? 0) > 0)
        .map((project) => project.id),
    [projects],
  );
  const sidebarQueueProjectIds = useMemo(
    () => [...new Set([...sidebarProjectIds, ...projectQueueProjectIds])],
    [projectQueueProjectIds, sidebarProjectIds],
  );
  const supportedSidebarQueueProjectIds = sidebarQueueProjectIds;
  const supportedSidebarProjectIds = sidebarProjectIds;
  // Keep the queue feed mounted for visible session rows and projects that
  // report queue work. Badge rendering itself uses the shared count selector.
  const projectQueues = useProjectQueues(supportedSidebarQueueProjectIds);
  const rawProjectQueuedSessionIds = useProjectQueuedSessionIds(
    supportedSidebarProjectIds,
  );
  const projectQueuedSessionIds = rawProjectQueuedSessionIds;
  const projectNameById = useMemo(
    () =>
      new Map(
        projects.map((project) => [
          project.id,
          projectCodeNamesEnabled && project.codeName
            ? project.codeName
            : projectDisplayName(project),
        ]),
      ),
    [projectCodeNamesEnabled, projects],
  );
  const pendingQueue = useSidebarPendingQueue(
    projectQueues,
    basePath,
    navigate,
    onNavigate,
  );

  const {
    effectiveCurrentSessionId,
    displayed,
    showHiddenRecent,
    setShowHiddenRecent,
    showHiddenOlder,
    setShowHiddenOlder,
  } = useSidebarDisplayedSessions({
    nestedSections,
    bossIds,
    currentSessionId,
    projectQueuedSessionIds,
    sidebarDuplicateHidingEnabled,
  });
  const displayedByKey: Record<string, readonly SidebarNestableSession[]> =
    displayed;
  const displayedGroupKeys = (prefix: string) =>
    Object.keys(displayedByKey).filter(
      (key) => key.startsWith(prefix) && (displayedByKey[key]?.length ?? 0) > 0,
    );
  const renderGroupSection = (key: string, name: string, isPerson: boolean) => {
    return (
      <SidebarSessionSection
        key={key}
        title={name}
        listId={`sidebar-group-${encodeURIComponent(key)}`}
        expanded={isSidebarGroupExpanded(sectionExpansion, key)}
        onToggle={() => toggleSidebarGroupExpanded(key)}
        rows={displayedByKey[key] ?? []}
        renderRow={renderCompactSession}
        countIsPartial={
          sidebarCategoriesSupported
            ? hasMoreCategorizedSessions
            : hasMoreGlobalSessions
        }
        isPerson={isPerson}
      />
    );
  };

  // Dev-only: flag a true repeated id, which title grouping cannot fix.
  useEffect(() => {
    if (import.meta.env.DEV)
      debugLogRepeatedSidebarSessionIds(recentDaySessions);
  }, [recentDaySessions]);

  const drafts = useDraftSessionIds();

  // Single source of truth for a compact sidebar session row, so the six
  // section render sites (starred / recent / older, each with a hidden-dups
  // sublist) stay identical. `createdAt` + `model` + `lastAgentText` feed the
  // hover card.
  const renderCompactSession = (session: SidebarNestableSession) => {
    const hasProjectQueue = projectQueuedSessionIds.has(session.id);
    const folderKey = BOSS_MEMBERS_PREFIX + session.id;
    const members = displayedByKey[folderKey];
    const createdChildren =
      members ?? nestedSections.createdChildrenByParentId.get(session.id);
    // Open in the folder, or nested under a session that is.
    const activeMember = members?.find(
      ({ id }) => id === effectiveCurrentSessionId,
    );
    const activeNestedSessionId =
      activeMember?.id ??
      (currentSessionId &&
      nestedSections.parentIdByChildId.get(currentSessionId) === session.id
        ? currentSessionId
        : undefined);
    const folderOpen = isSidebarGroupExpanded(sectionExpansion, folderKey);
    const activeProviderChildId =
      currentProviderChild?.sessionId === session.id
        ? currentProviderChild.agentId
        : undefined;
    return (
      <SessionListItem
        key={session.id}
        sessionId={session.id}
        nativeSessionId={session.nativeSessionId}
        nativeSessionFamily={session.nativeSessionFamily}
        projectId={session.projectId}
        title={getSessionDisplayTitle(session)}
        fullTitle={session.fullTitle ?? getSessionDisplayTitle(session)}
        initialPrompt={session.initialPrompt}
        hasCustomTitle={!!session.customTitle}
        lastAgentText={session.lastAgentText}
        provider={session.provider}
        model={session.model}
        createdAt={session.createdAt}
        updatedAt={session.updatedAt}
        parentSessionId={session.parentSessionId}
        parentSessionKind={session.parentSessionKind}
        {...listedChildren(session)}
        createdChildren={createdChildren}
        folder={
          members && {
            open: folderOpen,
            onOpenChange: (open) => {
              if (open !== folderOpen) toggleSidebarGroupExpanded(folderKey);
            },
            renderRows: () => members.map(renderCompactSession),
          }
        }
        activeNestedSessionId={activeNestedSessionId}
        activeProviderChildId={activeProviderChildId}
        status={session.ownership}
        pendingInputType={session.pendingInputType}
        hasUnread={session.hasUnread}
        isStarred={session.isStarred}
        isArchived={session.isArchived}
        sidebarCategory={session.sidebarCategory}
        sidebarCategoryNames={
          sidebarCategoriesSupported ? sidebarCategoryNames : undefined
        }
        clearloop={session.clearloop}
        mode="compact"
        isCurrent={session.id === currentSessionId}
        activity={getEffectiveSidebarActivity(session)}
        onNavigate={onNavigate}
        onSessionNavigate={onSessionNavigate}
        showProjectName
        projectName={
          projectNameById.get(session.projectId) ?? session.projectName
        }
        basePath={basePath}
        messageCount={session.messageCount}
        hasDraft={drafts.has(session.id)}
        hasProjectQueue={hasProjectQueue}
        publicShareCreationReady={publicShareCreationReady}
        publicShareManagementAvailable={principalResolved && !isLimitedUser}
      />
    );
  };

  // In desktop mode, always render. In mobile mode, only render when open.
  if (!isDesktop && !isOpen) return null;

  return (
    <>
      {/* Only show overlay in non-desktop mode */}
      {!isDesktop && (
        <div
          className={sidebarStyles.sidebarOverlay}
          data-sidebar-overlay
          onClick={onClose}
          onKeyDown={(e) => e.key === "Escape" && onClose()}
          role="button"
          tabIndex={0}
          aria-label={t("actionCloseSidebar")}
        />
      )}
      <aside
        ref={sidebarRef}
        className={sidebarStyles.sidebar}
        data-sidebar
        onTouchStart={!isDesktop ? handleTouchStart : undefined}
        onTouchMove={!isDesktop ? handleTouchMove : undefined}
        onTouchEnd={!isDesktop ? handleTouchEnd : undefined}
        style={
          !isDesktop && swipeOffset < 0
            ? { transform: `translateX(${swipeOffset}px)`, transition: "none" }
            : undefined
        }
      >
        <SidebarHeader
          isDesktop={isDesktop}
          isCollapsed={isCollapsed}
          newSessionHref={newSessionHref}
          onToggleExpanded={onToggleExpanded}
          onMinimize={onMinimize}
          onNavigate={onNavigate}
          onClose={onClose}
        />

        <div className={sidebarStyles.sidebarActions} data-sidebar-actions>
          {/* New Session: link to most recent project's new session page */}
          <SidebarNavItem
            to={newSessionPath}
            icon={SidebarIcons.newSession}
            label={t("sidebarNewSession")}
            onClick={onNavigate}
            basePath={multiHost.newSessionBasePath}
            state={multiHost.newSessionState}
            hasDraft={hasNewSessionDraft && !isCollapsed}
          />
        </div>

        <div
          ref={sidebarSessionsRef}
          className={sidebarStyles.sidebarSessions}
          data-sidebar-sessions
          onScroll={maybeLoadMoreSidebarSessions}
        >
          {/* Navigation items that scroll with content */}
          <SidebarNavigation
            basePath={basePath}
            visibility={navVisibility}
            multiHost={multiHost}
            switchHost={switchHost}
            actingPrincipal={actingPrincipal}
            sourceControlPath={sourceControlPath}
            projectQueueSidebarCount={projectQueueSidebarCount}
            onNavigate={onNavigate}
          />

          {pendingQueue.pendingProjectQueueItems.length > 0 && (
            <SidebarPendingQueueSection
              pendingQueue={pendingQueue}
              expanded={sectionExpansion.projectQueue}
              onToggle={() =>
                setSidebarSectionExpanded("projectQueue", (prev) => !prev)
              }
              basePath={basePath}
              projectNameById={projectNameById}
            />
          )}

          {displayedGroupKeys(BOSS_SECTION_KEY).map((key) =>
            renderGroupSection(key, t("sidebarSectionBosses"), false),
          )}

          {/* Global sessions list */}
          {displayed.starred.length > 0 && (
            <SidebarSessionSection
              title={t("sidebarSectionStarred")}
              listId="sidebar-starred-list"
              expanded={sectionExpansion.starred}
              onToggle={() =>
                setSidebarSectionExpanded("starred", (prev) => !prev)
              }
              rows={displayed.starred}
              renderRow={renderCompactSession}
              countIsPartial={hasMoreStarredSessions}
            />
          )}

          {displayedGroupKeys(CATEGORY_SECTION_PREFIX).map((key) =>
            renderGroupSection(
              key,
              key.slice(CATEGORY_SECTION_PREFIX.length),
              false,
            ),
          )}

          {multiHost.enabled && (
            <MultiHostSidebarRecent
              currentSessionId={currentSessionId}
              onNavigate={onNavigate}
              visible={!isDesktop || !isCollapsed}
            />
          )}
          {!multiHost.mergedRecent && displayed.recent.length > 0 && (
            <SidebarSessionSection
              title={t("sidebarSectionLast24Hours")}
              listId="sidebar-last-24-hours-list"
              expanded={sectionExpansion.recentDay}
              onToggle={() =>
                setSidebarSectionExpanded("recentDay", (prev) => !prev)
              }
              rows={displayed.recent}
              renderRow={renderCompactSession}
              hidden={{
                rows: displayed.hiddenRecent,
                shown: showHiddenRecent,
                onToggle: () => setShowHiddenRecent((v) => !v),
              }}
            />
          )}

          {displayedGroupKeys(CREATOR_SECTION_PREFIX).map((key) =>
            renderGroupSection(
              key,
              key.slice(CREATOR_SECTION_PREFIX.length),
              true,
            ),
          )}
          {displayedGroupKeys(API_CLIENT_SECTION_PREFIX).map((key) =>
            renderGroupSection(
              key,
              key.slice(API_CLIENT_SECTION_PREFIX.length),
              false,
            ),
          )}

          {displayed.older.length > 0 && (
            <SidebarSessionSection
              title={t("sidebarSectionOlder")}
              listId="sidebar-older-list"
              expanded={sectionExpansion.older}
              onToggle={() =>
                setSidebarSectionExpanded("older", (prev) => !prev)
              }
              rows={displayed.older}
              renderRow={renderCompactSession}
              countIsPartial={hasMoreGlobalSessions}
              hidden={{
                rows: displayed.hiddenOlder,
                shown: showHiddenOlder,
                onToggle: () => setShowHiddenOlder((v) => !v),
              }}
            />
          )}

          {!multiHost.mergedRecent &&
            displayed.starred.length === 0 &&
            pendingQueue.pendingProjectQueueItems.length === 0 &&
            displayed.recent.length === 0 &&
            displayed.older.length === 0 &&
            displayedGroupKeys(BOSS_SECTION_KEY).length === 0 &&
            displayedGroupKeys(CATEGORY_SECTION_PREFIX).length === 0 &&
            displayedGroupKeys(CREATOR_SECTION_PREFIX).length === 0 &&
            displayedGroupKeys(API_CLIENT_SECTION_PREFIX).length === 0 && (
              <p className={sidebarStyles.sidebarEmpty} data-sidebar-empty>
                {sessionsLoading
                  ? t("sidebarLoadingSessions")
                  : t("sidebarNoSessions")}
              </p>
            )}
        </div>

        {/* Resize handle - desktop only, when expanded */}
        {isDesktop && !isCollapsed && (
          <div
            className={`${sidebarStyles.sidebarResizeHandle} ${isResizing ? sidebarStyles.active : ""}`}
            data-sidebar-resize-handle
            onMouseDown={handleResizeMouseDown}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("actionResizeSidebar")}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            aria-valuenow={sidebarWidth ?? SIDEBAR_MIN_WIDTH}
            tabIndex={0}
          />
        )}
      </aside>
    </>
  );
}
