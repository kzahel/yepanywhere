import { SidebarSectionHeader } from "./SidebarSectionHeader";
import { useIssuesEnabled } from "../hooks/useIssuesEnabled";
import {
  projectDisplayName,
  DEVICE_BRIDGE_CAPABILITY,
  DEVICE_BRIDGE_DOWNLOAD_CAPABILITY,
  SERVER_CAPABILITIES,
  type ProjectQueueItemSummary,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api } from "../api/client";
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
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useSidebarSessionOrder } from "../hooks/useSidebarSessionOrder";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "../hooks/useSidebarWidth";
import { useMediaGalleryEnabled } from "../hooks/useMediaGalleryEnabled";
import { useVersion } from "../hooks/useVersion";
import { SessionAsyncQuestionsButton } from "./SessionAsyncQuestionsButton";
import { useI18n } from "../i18n";
import { useToastContext } from "../contexts/ToastContext";
import { bangHistoryViewEnabled } from "../lib/bangCommandAvailability";
import { buildFrontendReloadUrl } from "../lib/frontendReload";
import { getRelayBasePath } from "../lib/remoteRoutePaths";
import { markSwitchHostReload } from "../lib/switchHostReload";
import {
  recentRelayHosts,
  type SwitchableRelayHost,
  SwitchHostMenu,
} from "./SwitchHostMenu";
import { isNearScrollEnd } from "../lib/predictiveScroll";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";
import {
  useDraftSessionIds,
  useInboxCounts,
  useInboxRowDetails,
  useKnownProjectQueueItems,
  useProjectQueuedSessionIds,
  useProjectQueueSidebarCount,
} from "../lib/clientSummaryStore";
import {
  API_CLIENT_SECTION_PREFIX,
  isSidebarGroupExpanded,
  loadSidebarSectionExpansion,
  saveSidebarSectionExpansion,
  type SidebarSectionKey,
} from "./sidebarSectionExpansion";
import { useSessionRecordsById } from "../lib/clientSummaryStore";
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
import { groupSidebarDuplicateSessions } from "./sidebarDuplicateSessions";
import { useMultiHostSidebar } from "../hooks/useMultiHostSidebar";
import { MultiHostSidebarControl } from "./MultiHostSidebarControl";
import { MultiHostSidebarRecent } from "./MultiHostSidebarRecent";
import { AgentsNavItem } from "./AgentsNavItem";
import { useActingPrincipal } from "../hooks/useActingPrincipal";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { writeNewSessionProjectSnapshot } from "../lib/newSessionProjectSnapshot";
import { CompactResumeButton } from "./CompactResumeButton";
import { SessionListItem } from "./SessionListItem";
import type { SessionNavigationIntent } from "./SessionListItem";
import sidebarStyles from "./Sidebar.module.css";
import { Button, ButtonBase, IconButton } from "./ui/Button";
import { SidebarLauncher } from "./SidebarLauncher";
import {
  SidebarIcons,
  SidebarNavButton,
  SidebarNavItem,
  SidebarNavSection,
} from "./SidebarNavItem";
import { YepAnywhereLogo } from "./YepAnywhereLogo";

export { SidebarToggleIcon } from "./SidebarLauncher";

const SWIPE_THRESHOLD = 50; // Minimum distance to trigger close
const SWIPE_ENGAGE_THRESHOLD = 15; // Minimum horizontal distance before swipe engages

type SidebarPendingProjectQueueItem = ProjectQueueItemSummary & {
  target: Extract<ProjectQueueItemSummary["target"], { type: "new-session" }>;
};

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

function isSidebarPendingProjectQueueItem(
  item: ProjectQueueItemSummary,
): item is SidebarPendingProjectQueueItem {
  return (
    item.target.type === "new-session" &&
    (item.status === "queued" || item.status === "failed")
  );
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
  const { showToast } = useToastContext();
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

  const { bosses, members: bossMembers } = useProjectBosses();
  const bossOf = useMemo(() => {
    const bossByProject = new Map(
      bosses.map(({ projectId, sessionId }) => [projectId, sessionId]),
    );
    const result = new Map(
      bosses.map(({ sessionId }) => [sessionId, sessionId]),
    );
    for (const { projectId, sessionId } of bossMembers) {
      const boss = bossByProject.get(projectId);
      if (boss) result.set(sessionId, boss);
    }
    return result;
  }, [bosses, bossMembers]);

  const bossRecords = useSessionRecordsById(bossOf);

  // A limited user sees only their own sessions; grouping them under their
  // own name would just rename Last 24 Hours.
  const orderedSessions = useSidebarSessionOrder(
    globalQueryRecords,
    starredSessionRecords,
    sidebarCategoriesSupported ? categorizedSessionRecords : EMPTY_RECORDS,
    sidebarCategoriesSupported && !isLimitedUser,
    bossOf,
    bossRecords,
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
  const supportsRouterNav = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.agentAuthRouter.name,
  );
  const isOnRoutersRoute =
    location.pathname === "/routers" ||
    location.pathname === `${basePath}/routers`;
  const showRouterNav =
    !isLimitedUser &&
    supportsRouterNav &&
    (routerDashboardSidebarEnabled || isOnRoutersRoute);

  const supportsDeviceBridgeNav =
    serverHasCapability(versionInfo, DEVICE_BRIDGE_CAPABILITY) ||
    serverHasCapability(versionInfo, DEVICE_BRIDGE_DOWNLOAD_CAPABILITY);

  // Global inbox count. Title badge updates are owned by the app shell.
  const { needsAttention: inboxCount } = useInboxCounts();
  const multiHost = useMultiHostSidebar(basePath, inboxCount);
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
  const sidebarSessionsRef = useRef<HTMLDivElement | null>(null);
  const touchStartX = useRef<number | null>(null);
  const touchStartY = useRef<number | null>(null);
  const swipeEngaged = useRef<boolean>(false);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isResizing, setIsResizing] = useState(false);
  const resizeStartX = useRef<number | null>(null);
  const resizeStartWidth = useRef<number | null>(null);
  const [sectionExpansion, setSectionExpansion] = useState(
    loadSidebarSectionExpansion,
  );
  const projectQueueExpanded = sectionExpansion.projectQueue;
  const starredExpanded = sectionExpansion.starred;
  const recentDayExpanded = sectionExpansion.recentDay;
  const olderExpanded = sectionExpansion.older;
  const loadingMoreGlobalSessionsRef = useRef(false);
  const loadingMoreStarredSessionsRef = useRef(false);
  const loadingMoreCategorizedSessionsRef = useRef(false);

  const setSidebarSectionExpanded = useCallback(
    (
      section: SidebarSectionKey,
      update: boolean | ((current: boolean) => boolean),
    ) => {
      setSectionExpansion((current) => {
        const nextValue =
          typeof update === "function" ? update(current[section]) : update;
        const next = { ...current, [section]: nextValue };
        saveSidebarSectionExpansion(next);
        return next;
      });
    },
    [],
  );

  const toggleSidebarGroupExpanded = useCallback((groupKey: string) => {
    setSectionExpansion((current) => {
      const collapsed = new Set(current.collapsedGroups);
      if (!collapsed.delete(groupKey)) collapsed.add(groupKey);
      const next = { ...current, collapsedGroups: [...collapsed] };
      saveSidebarSectionExpansion(next);
      return next;
    });
  }, []);

  const maybeLoadMoreGlobalSessions = useCallback(async () => {
    if (!hasMoreGlobalSessions || loadingMoreGlobalSessionsRef.current) {
      return;
    }
    loadingMoreGlobalSessionsRef.current = true;
    try {
      await loadMoreGlobalSessions();
    } finally {
      loadingMoreGlobalSessionsRef.current = false;
    }
  }, [hasMoreGlobalSessions, loadMoreGlobalSessions]);

  const maybeLoadMoreStarredSessions = useCallback(async () => {
    if (!hasMoreStarredSessions || loadingMoreStarredSessionsRef.current) {
      return;
    }
    loadingMoreStarredSessionsRef.current = true;
    try {
      await loadMoreStarredSessions();
    } finally {
      loadingMoreStarredSessionsRef.current = false;
    }
  }, [hasMoreStarredSessions, loadMoreStarredSessions]);

  const maybeLoadMoreCategorizedSessions = useCallback(async () => {
    if (
      !hasMoreCategorizedSessions ||
      loadingMoreCategorizedSessionsRef.current
    ) {
      return;
    }
    loadingMoreCategorizedSessionsRef.current = true;
    try {
      await loadMoreCategorizedSessions();
    } finally {
      loadingMoreCategorizedSessionsRef.current = false;
    }
  }, [hasMoreCategorizedSessions, loadMoreCategorizedSessions]);

  const maybeLoadMoreSidebarSessions = useCallback(() => {
    const element = sidebarSessionsRef.current;
    if (!element || !isNearScrollEnd(element)) {
      return;
    }
    void maybeLoadMoreGlobalSessions();
    void maybeLoadMoreStarredSessions();
    void maybeLoadMoreCategorizedSessions();
  }, [
    maybeLoadMoreGlobalSessions,
    maybeLoadMoreStarredSessions,
    maybeLoadMoreCategorizedSessions,
  ]);
  const sidebarLoadMoreKey = [
    starredSessionRecords.length,
    categorizedSessionRecords.length,
    sectionExpansion.collapsedGroups?.length ?? 0,
    orderedSessions.recent.length,
    orderedSessions.older.length,
    projectQueueExpanded,
    starredExpanded,
    recentDayExpanded,
    olderExpanded,
  ].join("\0");

  useEffect(() => {
    void sidebarLoadMoreKey;
    maybeLoadMoreSidebarSessions();
  }, [maybeLoadMoreSidebarSessions, sidebarLoadMoreKey]);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0]?.clientX ?? null;
    touchStartY.current = e.touches[0]?.clientY ?? null;
    swipeEngaged.current = false;
    setSwipeOffset(0);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartX.current === null || touchStartY.current === null) return;
    const currentX = e.touches[0]?.clientX;
    const currentY = e.touches[0]?.clientY;
    if (currentX === undefined || currentY === undefined) return;

    const diffX = currentX - touchStartX.current;
    const diffY = currentY - touchStartY.current;

    // If not yet engaged, check if we should engage the swipe
    if (!swipeEngaged.current) {
      const absDiffX = Math.abs(diffX);
      const absDiffY = Math.abs(diffY);

      // Engage swipe only if:
      // 1. Horizontal movement exceeds threshold
      // 2. Horizontal movement is greater than vertical (user is swiping, not scrolling)
      // 3. Movement is to the left (closing gesture)
      if (
        absDiffX > SWIPE_ENGAGE_THRESHOLD &&
        absDiffX > absDiffY &&
        diffX < 0
      ) {
        swipeEngaged.current = true;
      } else {
        return; // Not engaged yet, don't track offset
      }
    }

    // Only allow swiping left (negative offset)
    if (diffX < 0) {
      setSwipeOffset(diffX);
    }
  };

  const handleTouchEnd = () => {
    if (swipeEngaged.current && swipeOffset < -SWIPE_THRESHOLD) {
      onClose();
    }
    touchStartX.current = null;
    touchStartY.current = null;
    swipeEngaged.current = false;
    setSwipeOffset(0);
  };

  // Desktop sidebar resize handlers
  const handleResizeMouseDown = (e: React.MouseEvent) => {
    if (!isDesktop || isCollapsed || !sidebarWidth) return;
    e.preventDefault();
    resizeStartX.current = e.clientX;
    resizeStartWidth.current = sidebarWidth;
    setIsResizing(true);
    onResizeStart?.();
  };

  useEffect(() => {
    if (!isResizing) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (resizeStartX.current === null || resizeStartWidth.current === null)
        return;
      const diff = e.clientX - resizeStartX.current;
      const newWidth = resizeStartWidth.current + diff;
      onResize?.(newWidth);
    };

    const handleMouseUp = () => {
      resizeStartX.current = null;
      resizeStartWidth.current = null;
      setIsResizing(false);
      onResizeEnd?.();
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing, onResize, onResizeEnd]);

  // Disconnect, cache-bust this document, then open the host picker after
  // reload. Reloading /login can leave a session-pinned installed window.
  const handleReturnToSuperuser = async () => {
    await api.logoutUser();
    // Acting as a different principal changes every list in the app.
    window.location.reload();
  };

  const handleSwitchHost = () => {
    if (remoteConnection?.switchHost) {
      remoteConnection.switchHost();
      return;
    }
    remoteConnection?.disconnect();
    markSwitchHostReload();
    window.location.replace(
      buildFrontendReloadUrl(window.location.href, String(Date.now())),
    );
  };

  // Browser relay connections list recent hosts on right-click/hold; the
  // native shell owns its own host list behind switchHost.
  const [switchHostMenu, setSwitchHostMenu] = useState<{
    anchor: HTMLElement;
    hosts: SwitchableRelayHost[];
  } | null>(null);
  const currentRelayUsername = remoteConnection?.currentRelayUsername ?? null;
  const handleOpenSwitchHostMenu =
    currentRelayUsername && !remoteConnection?.switchHost
      ? (anchor: HTMLElement) =>
          setSwitchHostMenu({
            anchor,
            hosts: recentRelayHosts(currentRelayUsername),
          })
      : undefined;
  const closeSwitchHostMenu = useCallback(() => setSwitchHostMenu(null), []);
  const handlePickRecentHost = (host: SwitchableRelayHost) => {
    onNavigate();
    void navigate(`${getRelayBasePath(host.relayUsername)}/projects`);
  };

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
      ),
    [multiHost.mergedRecent, rawSections, sidebarNestCreatedSessionsEnabled],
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
  const knownProjectQueueItems = useKnownProjectQueueItems();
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
  const pendingProjectQueueItems = useMemo(
    () => knownProjectQueueItems.filter(isSidebarPendingProjectQueueItem),
    [knownProjectQueueItems],
  );
  const handlePendingProjectQueueClick = useCallback(
    async (
      event: React.MouseEvent<HTMLAnchorElement>,
      item: SidebarPendingProjectQueueItem,
    ) => {
      const targetPath = `${basePath}/projects?queueItem=${encodeURIComponent(
        item.id,
      )}`;
      const isPlainLeftClick =
        event.button === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey;
      if (!isPlainLeftClick || item.status !== "queued") {
        onNavigate();
        return;
      }

      event.preventDefault();
      try {
        const result = await projectQueues.promoteNow(item.projectId, item.id);
        if (result.promoted && result.sessionId) {
          void navigate(
            `${basePath}/projects/${encodeURIComponent(
              item.projectId,
            )}/sessions/${encodeURIComponent(result.sessionId)}`,
          );
        } else {
          void navigate(targetPath);
        }
      } catch {
        void navigate(targetPath);
      }
      onNavigate();
    },
    [basePath, navigate, onNavigate, projectQueues.promoteNow],
  );
  const [resumingPendingQueueItemIds, setResumingPendingQueueItemIds] =
    useState<Set<string>>(() => new Set());
  const handleResumePendingQueueItem = useCallback(
    async (item: SidebarPendingProjectQueueItem) => {
      if (resumingPendingQueueItemIds.has(item.id)) return;
      setResumingPendingQueueItemIds((current) =>
        new Set(current).add(item.id),
      );
      try {
        await projectQueues.moveItemToTop(item.projectId, item.id);
      } catch (error) {
        showToast(
          t("sidebarPendingSessionResumeFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      } finally {
        setResumingPendingQueueItemIds((current) => {
          const next = new Set(current);
          next.delete(item.id);
          return next;
        });
      }
    },
    [projectQueues.moveItemToTop, resumingPendingQueueItemIds, showToast, t],
  );

  // Duplicate-title hiding is fail-open (see sidebarDuplicateSessions.ts).
  const [showHiddenRecent, setShowHiddenRecent] = useState(false);
  const [showHiddenOlder, setShowHiddenOlder] = useState(false);
  const effectiveCurrentSessionId =
    (currentSessionId
      ? nestedSections.parentIdByChildId.get(currentSessionId)
      : undefined) ?? currentSessionId;
  const parentsWithProtectedChildren = useMemo(() => {
    const ids = new Set<string>();
    for (const [
      parentId,
      children,
    ] of nestedSections.createdChildrenByParentId) {
      if (
        children.some(
          (child) =>
            Boolean(child.pendingInputType) ||
            child.activity === "in-turn" ||
            child.activity === "waiting-input" ||
            child.ownership?.owner === "self" ||
            projectQueuedSessionIds.has(child.id),
        )
      ) {
        ids.add(parentId);
      }
    }
    return ids;
  }, [nestedSections.createdChildrenByParentId, projectQueuedSessionIds]);
  const groupDuplicateSessions = useCallback(
    (sessions: readonly SidebarNestableSession[]) =>
      groupSidebarDuplicateSessions(
        sessions,
        effectiveCurrentSessionId,
        projectQueuedSessionIds,
        parentsWithProtectedChildren,
      ),
    [
      effectiveCurrentSessionId,
      parentsWithProtectedChildren,
      projectQueuedSessionIds,
    ],
  );

  const { visibleRecent, hiddenRecent } = useMemo(() => {
    if (!sidebarDuplicateHidingEnabled) {
      return { visibleRecent: nestedSections.recent, hiddenRecent: [] };
    }
    const { visible, hidden } = groupDuplicateSessions(nestedSections.recent);
    return { visibleRecent: visible, hiddenRecent: hidden };
  }, [
    groupDuplicateSessions,
    nestedSections.recent,
    sidebarDuplicateHidingEnabled,
  ]);

  const { visibleOlder, hiddenOlder } = useMemo(() => {
    if (!sidebarDuplicateHidingEnabled) {
      return { visibleOlder: nestedSections.older, hiddenOlder: [] };
    }
    const { visible, hidden } = groupDuplicateSessions(nestedSections.older);
    return { visibleOlder: visible, hiddenOlder: hidden };
  }, [
    groupDuplicateSessions,
    nestedSections.older,
    sidebarDuplicateHidingEnabled,
  ]);

  const displayed = {
    ...nestedSections.groupSessionLists,
    starred: nestedSections.starred,
    recent: visibleRecent,
    hiddenRecent,
    older: visibleOlder,
    hiddenOlder,
  };
  const displayedByKey: Record<string, readonly SidebarNestableSession[]> =
    displayed;
  const displayedGroupKeys = (prefix: string) =>
    Object.keys(displayedByKey).filter(
      (key) => key.startsWith(prefix) && (displayedByKey[key]?.length ?? 0) > 0,
    );
  const renderGroupSection = (key: string, name: string, isPerson: boolean) => {
    const rows = displayedByKey[key] ?? [];
    const expanded = isSidebarGroupExpanded(sectionExpansion, key);
    const listId = `sidebar-group-${encodeURIComponent(key)}`;
    return (
      <div
        className={sidebarStyles.sidebarSection}
        data-sidebar-section
        key={key}
      >
        <SidebarSectionHeader
          title={name}
          expanded={expanded}
          onToggle={() => toggleSidebarGroupExpanded(key)}
          controlsId={listId}
          expandLabel={t("sidebarSectionExpand")}
          collapseLabel={t("sidebarSectionCollapse")}
          count={rows.length}
          countIsPartial={
            sidebarCategoriesSupported
              ? hasMoreCategorizedSessions
              : hasMoreGlobalSessions
          }
          isPerson={isPerson}
        />
        {expanded && (
          <ul
            id={listId}
            className={sidebarStyles.sidebarSessionList}
            data-sidebar-session-list
          >
            {rows.map(renderCompactSession)}
          </ul>
        )}
      </div>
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
        <div className={sidebarStyles.sidebarHeader} data-sidebar-header>
          {isDesktop && isCollapsed ? (
            /* Desktop collapsed mode: expand from the main icon or minimize the rail. */
            <>
              {onToggleExpanded && (
                <SidebarLauncher
                  label={t("actionExpandSidebar")}
                  newSessionLabel={t("sidebarNewSession")}
                  onActivate={onToggleExpanded}
                />
              )}
              {onMinimize && (
                <ButtonBase
                  className={sidebarStyles.sidebarMinimize}
                  data-sidebar-minimize
                  onClick={onMinimize}
                  title={t("actionMinimizeSidebar")}
                  aria-label={t("actionMinimizeSidebar")}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <line x1="2" y1="10" x2="10" y2="10" />
                  </svg>
                </ButtonBase>
              )}
            </>
          ) : isDesktop ? (
            /* Desktop expanded mode: brand at the left edge, collapse toggle
               at the right edge so the control stays inside the sidebar. */
            <>
              <Link
                to={newSessionHref}
                className={`${sidebarStyles.sidebarBrand} ${sidebarStyles.sidebarBrandLink} ${sidebarStyles.brandLink}`}
                data-sidebar-brand
                data-sidebar-brand-link
                title={t("sidebarNewSession")}
              >
                <YepAnywhereLogo />
              </Link>
              {onToggleExpanded && (
                <SidebarLauncher
                  className={sidebarStyles.headerToggle}
                  label={t("actionToggleSidebar")}
                  newSessionLabel={t("sidebarNewSession")}
                  onActivate={onToggleExpanded}
                />
              )}
            </>
          ) : (
            /* Mobile mode: brand text + close button */
            <>
              <Link
                to={newSessionHref}
                className={`${sidebarStyles.sidebarBrand} ${sidebarStyles.sidebarBrandLink} ${sidebarStyles.brandLink}`}
                data-sidebar-brand
                data-sidebar-brand-link
                title={t("sidebarNewSession")}
                onClick={onNavigate}
              >
                <YepAnywhereLogo />
              </Link>
              <IconButton
                label={t("actionCloseSidebar")}
                className={sidebarStyles.sidebarClose}
                data-sidebar-close
                onClick={onClose}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </IconButton>
            </>
          )}
        </div>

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
          <SidebarNavSection>
            <SidebarNavItem
              to={multiHost.inboxTo}
              icon={SidebarIcons.inbox}
              label={t("sidebarInbox")}
              badge={multiHost.inboxBadge}
              accessory={
                <SessionAsyncQuestionsButton
                  basePath={basePath}
                  onNavigate={onNavigate}
                />
              }
              onClick={onNavigate}
              basePath={multiHost.inboxBasePath}
            />
            <SidebarNavItem
              to="/sessions"
              icon={SidebarIcons.allSessions}
              label={t("sidebarAllSessions")}
              onClick={onNavigate}
              basePath={basePath}
            />
            {mediaGalleryEnabled && (
              <SidebarNavItem
                to="/media"
                icon={SidebarIcons.media}
                label={t("mediaGalleryTitle")}
                onClick={onNavigate}
                basePath={basePath}
              />
            )}
            {issuesEnabled && !isLimitedUser && (
              <SidebarNavItem
                to="/issues"
                icon={SidebarIcons.issues}
                label={t("issuesTitle")}
                onClick={onNavigate}
                basePath={basePath}
              />
            )}
            {bangHistoryVisible && !isLimitedUser && (
              <SidebarNavItem
                to="/bang-commands"
                icon={SidebarIcons.bang}
                label={t("sidebarBangCommands")}
                onClick={onNavigate}
                basePath={basePath}
              />
            )}
            <SidebarNavItem
              to="/projects"
              icon={SidebarIcons.projects}
              label={t("sidebarProjects")}
              badge={projectQueueSidebarCount}
              badgeVariant="projectQueue"
              badgeTitle={t("projectCardQueueCount", {
                count: projectQueueSidebarCount,
              })}
              onClick={onNavigate}
              basePath={basePath}
            />
            {
              <SidebarNavItem
                to={sourceControlPath}
                icon={SidebarIcons.sourceControl}
                label={t("sidebarSourceControl")}
                onClick={onNavigate}
                basePath={basePath}
              />
            }
            {supportsDeviceBridgeNav && !isLimitedUser && (
              <SidebarNavItem
                to="/devices"
                icon={SidebarIcons.emulator}
                label={t("sidebarDevices")}
                onClick={onNavigate}
                basePath={basePath}
              />
            )}
            {!isLimitedUser && (
              <AgentsNavItem onClick={onNavigate} basePath={basePath} />
            )}
            {showRouterNav && (
              <SidebarNavItem
                to="/routers"
                icon={SidebarIcons.router}
                label={t("sidebarRouter")}
                onClick={onNavigate}
                basePath={basePath}
              />
            )}
            <SidebarNavItem
              to="/settings"
              icon={SidebarIcons.settings}
              label={t("sidebarSettings")}
              onClick={onNavigate}
              basePath={basePath}
            />
            {/* A switched superuser sees the limited user's app; this is the way
                back that does not require finding Settings > Users. */}
            {actingPrincipal.switched && actingPrincipal.username && (
              <SidebarNavButton
                onClick={() => void handleReturnToSuperuser()}
                label={t("sidebarReturnToSuperuser", {
                  username: actingPrincipal.username,
                })}
                icon={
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
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                    <polyline points="16 17 21 12 16 7" />
                    <line x1="21" y1="12" x2="9" y2="12" />
                  </svg>
                }
              />
            )}
            {/* Relay-connected Switch Host uses nav-item markup so the mini rail stays icon-only. */}
            {multiHost.enabled && (
              <MultiHostSidebarControl onNavigate={onNavigate} />
            )}
            {remoteConnection && !multiHost.enabled && (
              <SidebarNavButton
                data-sidebar-switch-host
                onClick={handleSwitchHost}
                onLongPress={handleOpenSwitchHostMenu}
                label={t("sidebarSwitchHost")}
                title={
                  handleOpenSwitchHostMenu
                    ? t("sidebarSwitchHostTitle")
                    : undefined
                }
                icon={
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
                    <polyline points="17 1 21 5 17 9" />
                    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
                    <polyline points="7 23 3 19 7 15" />
                    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
                  </svg>
                }
              />
            )}
            {switchHostMenu && (
              <SwitchHostMenu
                anchor={switchHostMenu.anchor}
                hosts={switchHostMenu.hosts}
                onPick={handlePickRecentHost}
                onShowAll={handleSwitchHost}
                onClose={closeSwitchHostMenu}
              />
            )}
          </SidebarNavSection>

          {pendingProjectQueueItems.length > 0 && (
            <div className={sidebarStyles.sidebarSection} data-sidebar-section>
              <SidebarSectionHeader
                title={t("sidebarSectionPendingSessions")}
                expanded={projectQueueExpanded}
                onToggle={() =>
                  setSidebarSectionExpanded("projectQueue", (prev) => !prev)
                }
                controlsId="sidebar-project-queue-list"
                expandLabel={t("sidebarSectionExpand")}
                collapseLabel={t("sidebarSectionCollapse")}
              />
              {projectQueueExpanded && (
                <ul
                  id="sidebar-project-queue-list"
                  className={sidebarStyles.sidebarProjectQueueList}
                  data-sidebar-project-queue-list
                >
                  {pendingProjectQueueItems.map((item) => {
                    const itemTitle =
                      item.target.title ||
                      item.messagePreview ||
                      t("projectQueueTargetNewSession");
                    const projectName =
                      projectNameById.get(item.projectId) ??
                      t("projectQueueUnknownProject");
                    return (
                      <li
                        key={item.id}
                        className={sidebarStyles.pendingQueueRow}
                      >
                        <Link
                          to={`${basePath}/projects?queueItem=${encodeURIComponent(
                            item.id,
                          )}`}
                          className={`${sidebarStyles.sidebarProjectQueueItem} ${item.status === "failed" ? sidebarStyles.sidebarProjectQueueItemFailed : ""} ${sidebarStyles.pendingQueueLink}`}
                          data-sidebar-project-queue-item
                          onClick={(event) =>
                            void handlePendingProjectQueueClick(event, item)
                          }
                          title={itemTitle}
                        >
                          <span
                            className={
                              sidebarStyles.sidebarProjectQueueItemMain
                            }
                            data-sidebar-project-queue-item__main
                          >
                            <span
                              className={
                                sidebarStyles.sidebarProjectQueueItemTitle
                              }
                              data-sidebar-project-queue-item__title
                            >
                              {itemTitle}
                            </span>
                            <span
                              className={
                                sidebarStyles.sidebarProjectQueueItemProject
                              }
                              data-sidebar-project-queue-item__project
                            >
                              {projectName}
                            </span>
                          </span>
                          <span
                            className={
                              sidebarStyles.sidebarProjectQueueItemStatus
                            }
                            data-sidebar-project-queue-item__status
                          >
                            {item.status === "failed"
                              ? t("projectQueueStatusFailed")
                              : t("projectQueueStatusQueued")}
                          </span>
                        </Link>
                        {item.status === "queued" &&
                          projectQueues.dispatchState.status === "paused" && (
                            <CompactResumeButton
                              label={t("sidebarSessionResume")}
                              title={t("sidebarPendingSessionResumeTitle")}
                              pending={resumingPendingQueueItemIds.has(item.id)}
                              onResume={() =>
                                handleResumePendingQueueItem(item)
                              }
                            />
                          )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {displayedGroupKeys(BOSS_SECTION_KEY).map((key) =>
            renderGroupSection(key, t("sidebarSectionBosses"), false),
          )}

          {/* Global sessions list */}
          {displayed.starred.length > 0 && (
            <div className={sidebarStyles.sidebarSection} data-sidebar-section>
              <SidebarSectionHeader
                title={t("sidebarSectionStarred")}
                expanded={starredExpanded}
                onToggle={() =>
                  setSidebarSectionExpanded("starred", (prev) => !prev)
                }
                controlsId="sidebar-starred-list"
                expandLabel={t("sidebarSectionExpand")}
                collapseLabel={t("sidebarSectionCollapse")}
                count={displayed.starred.length}
                countIsPartial={hasMoreStarredSessions}
              />
              {starredExpanded && (
                <ul
                  id="sidebar-starred-list"
                  className={sidebarStyles.sidebarSessionList}
                  data-sidebar-session-list
                >
                  {displayed.starred.map(renderCompactSession)}
                </ul>
              )}
            </div>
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
            <div className={sidebarStyles.sidebarSection} data-sidebar-section>
              <SidebarSectionHeader
                title={t("sidebarSectionLast24Hours")}
                expanded={recentDayExpanded}
                onToggle={() =>
                  setSidebarSectionExpanded("recentDay", (prev) => !prev)
                }
                controlsId="sidebar-last-24-hours-list"
                expandLabel={t("sidebarSectionExpand")}
                collapseLabel={t("sidebarSectionCollapse")}
                count={displayed.recent.length + displayed.hiddenRecent.length}
              />
              {recentDayExpanded && (
                <ul
                  id="sidebar-last-24-hours-list"
                  className={sidebarStyles.sidebarSessionList}
                  data-sidebar-session-list
                >
                  {displayed.recent.map(renderCompactSession)}
                  {displayed.hiddenRecent.length > 0 && (
                    <li>
                      <Button
                        variant="ghost"
                        size="small"
                        onClick={() => setShowHiddenRecent((v) => !v)}
                        aria-expanded={showHiddenRecent}
                      >
                        {showHiddenRecent ? "−" : "+"}{" "}
                        {t("sidebarHiddenDuplicateSessions", {
                          count: displayed.hiddenRecent.length,
                        })}
                      </Button>
                      {showHiddenRecent && (
                        <ul
                          className={sidebarStyles.sidebarSessionList}
                          data-sidebar-session-list
                        >
                          {displayed.hiddenRecent.map(renderCompactSession)}
                        </ul>
                      )}
                    </li>
                  )}
                </ul>
              )}
            </div>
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
            <div className={sidebarStyles.sidebarSection} data-sidebar-section>
              <SidebarSectionHeader
                title={t("sidebarSectionOlder")}
                expanded={olderExpanded}
                onToggle={() =>
                  setSidebarSectionExpanded("older", (prev) => !prev)
                }
                controlsId="sidebar-older-list"
                expandLabel={t("sidebarSectionExpand")}
                collapseLabel={t("sidebarSectionCollapse")}
                count={displayed.older.length + displayed.hiddenOlder.length}
                countIsPartial={hasMoreGlobalSessions}
              />
              {olderExpanded && (
                <ul
                  id="sidebar-older-list"
                  className={sidebarStyles.sidebarSessionList}
                  data-sidebar-session-list
                >
                  {displayed.older.map(renderCompactSession)}
                  {displayed.hiddenOlder.length > 0 && (
                    <li>
                      <Button
                        variant="ghost"
                        size="small"
                        onClick={() => setShowHiddenOlder((v) => !v)}
                        aria-expanded={showHiddenOlder}
                      >
                        {showHiddenOlder ? "−" : "+"}{" "}
                        {t("sidebarHiddenDuplicateSessions", {
                          count: displayed.hiddenOlder.length,
                        })}
                      </Button>
                      {showHiddenOlder && (
                        <ul
                          className={sidebarStyles.sidebarSessionList}
                          data-sidebar-session-list
                        >
                          {displayed.hiddenOlder.map(renderCompactSession)}
                        </ul>
                      )}
                    </li>
                  )}
                </ul>
              )}
            </div>
          )}

          {!multiHost.mergedRecent &&
            displayed.starred.length === 0 &&
            pendingProjectQueueItems.length === 0 &&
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
