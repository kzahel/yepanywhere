import pageStyles from "../layouts/PageLayout.module.css";
import statusStyles from "./SourceStatus.module.css";
import type {
  GitFileChange,
  GitIntegrationOptionReason,
  GitIntegrationOptionsResult,
  GitStatusInfo,
  GitUntrackedFileListResult,
  GitWorkingTreeFile,
} from "@yep-anywhere/shared";
import {
  GIT_WORKING_TREE_COMPLETE_SCAN_CAPABILITY,
  GIT_WORKING_TREE_SECTIONS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { PageHeader } from "../components/PageHeader";
import { GitActionFeedback } from "../components/GitActionFeedback";
import { ProjectSelector } from "../components/ProjectSelector";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button, IconButton } from "../components/ui/Button";
import { Popover } from "../components/ui/Popover";
import { Spinner } from "../components/ui/Spinner";
import { GlossaryProjectBoundary } from "../contexts/GlossaryContext";
import {
  SourceTreeContext,
  useSourceTree,
} from "../contexts/SourceTreeContext";
import { SourceReviewDefaultSessionContext } from "../contexts/SourceReviewDefaultSessionContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useDocumentAttention } from "../hooks/useDocumentAttention";
import {
  formatRemoteCheckTime,
  type GitActionState,
  useGitActions,
} from "../hooks/useGitActions";
import { useGitStatus } from "../hooks/useGitStatus";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useProjectReviewComments } from "../hooks/useProjectReviewComments";
import { useProject, useProjects } from "../hooks/useProjects";
import {
  ProjectWorktreePauseContext,
  useProjectWorktree,
} from "../hooks/useProjectWorktree";
import {
  resolvePreferredProjectId,
  setRecentProjectId,
} from "../hooks/useRecentProject";
import { useRelativeNow } from "../hooks/useRelativeNow";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useServerSettings } from "../hooks/useServerSettings";
import { useSourceControlCleanLanding } from "../hooks/useSourceControlCleanLanding";
import { useVersion } from "../hooks/useVersion";
import { type TranslationFn, useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import { toBrowserAppHref } from "../lib/appHref";
import {
  type ClientSummarySourceKey,
  useClientSummarySourceKey,
} from "../lib/clientSummaryStore";
import {
  patchRouteRetention,
  type RouteRetentionKeyInput,
  readRouteRetention,
  subscribeRouteRetention,
} from "../lib/routeRetention";
import { parseSourceControlNavigationState } from "../lib/sourceControlNavigationState";
import { BlameBrowser } from "./BlameBrowser";
import { CommitBrowser } from "./CommitBrowser";
import styles from "./GitStatusPage.module.css";
import { RepoStatusBar } from "./RepoStatusBar";
import { ReviewCommentsPanel } from "./ReviewCommentsPanel";
import { ReviewSubmissionsPanel } from "./ReviewSubmissionsPanel";
import { ReviewSubmitModal } from "./ReviewSubmitModal";
import { SourceModeTabs, type SourceTab } from "./SourceModeTabs";
import { SourceWorktreeSelector } from "./SourceWorktreeSelector";
import { useWorktreeParam, useWorktreeSelection } from "./useWorktreeSelection";
import { WorkingTreeBrowser } from "./WorkingTreeBrowser";

interface SourceControlRouteState {
  pageScrollTop?: number;
}

const SOURCE_CONTROL_ROUTE_TTL_MS = 5 * 60 * 1000;

/** Source-control modes with a built body (topic: source-review-to-session). */
const SOURCE_TABS: readonly SourceTab[] = ["changes", "files", "comments"];
const SOURCE_TABS_WITH_REVIEWS: readonly SourceTab[] = [
  ...SOURCE_TABS,
  "reviews",
];

/** URL keys that name a selection inside a mode, cleared when the mode changes. */
const SOURCE_SELECTION_PARAMS = [
  "tab",
  "history",
  "rev",
  "commitFile",
  "blame",
  "worktreeFile",
  "bf",
  "submission",
] as const;

function mergeLiveWorktreeStatus(
  status: GitStatusInfo | null,
  files: readonly GitWorkingTreeFile[],
): GitStatusInfo | null {
  if (!status) return null;
  const lastEditors = new Map(
    status.files.flatMap((file) =>
      file.lastEditor ? [[file.path, file.lastEditor] as const] : [],
    ),
  );
  const changes: GitFileChange[] = [];
  for (const file of files) {
    for (const change of file.worktreeChanges ?? []) {
      const lastEditor = change.lastEditor ?? lastEditors.get(file.path);
      changes.push({
        path: file.path,
        ...change,
        ...(lastEditor ? { lastEditor } : {}),
      });
    }
  }
  return { ...status, files: changes, isClean: changes.length === 0 };
}

/**
 * Source-mode tab state, derived from the `?tab=` URL param. Shared by the
 * title-row header actions (wide screens) and the status bar (mobile), so both
 * drive the same URL state.
 */
function useSourceTab(reviewsEnabled = false): {
  tab: SourceTab;
  setTab: (next: SourceTab) => void;
} {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const tabParam = searchParams.get("tab");
  const tab: SourceTab =
    tabParam === "files"
      ? "files"
      : tabParam === "comments"
        ? "comments"
        : tabParam === "reviews" && reviewsEnabled
          ? "reviews"
          : "changes";
  const setTab = useCallback(
    (next: SourceTab) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (next === "changes") params.delete("tab");
          else params.set("tab", next);
          params.delete("history");
          params.delete("rev");
          if (next !== "reviews") params.delete("submission");
          return params;
        },
        { state: location.state },
      );
    },
    [location.state, setSearchParams],
  );
  return { tab, setTab };
}

/**
 * Navigation from the identity header's branch name to the commit that branch
 * points at. The href is a real standalone URL so middle-click and "open in new
 * tab" work; plain left-click stays in this tab through the router.
 */
function useHeadCommitLink(
  projectId: string | undefined,
  status: GitStatusInfo | null | undefined,
): { headCommitHref?: string; onOpenHeadCommit?: () => void } {
  const basePath = useRemoteBasePath();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const headSha = status?.recentCommits?.[0]?.hash;
  const active = headSha !== undefined && projectId !== undefined;
  const headCommitHref = useMemo(() => {
    if (!active) return undefined;
    const params = new URLSearchParams(searchParams);
    params.set("projectId", projectId);
    for (const key of SOURCE_SELECTION_PARAMS) params.delete(key);
    params.set("rev", headSha);
    return toBrowserAppHref(`${basePath}/git-status?${params.toString()}`);
  }, [active, basePath, headSha, projectId, searchParams]);
  const onOpenHeadCommit = useCallback(() => {
    if (!active) return;
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        for (const key of SOURCE_SELECTION_PARAMS) params.delete(key);
        params.set("rev", headSha);
        return params;
      },
      { state: location.state },
    );
  }, [active, headSha, location.state, setSearchParams]);
  if (!active) return {};
  return { headCommitHref, onOpenHeadCommit };
}

/**
 * The single source-mode selector. It rides the wrapping header row, so the
 * browser decides whether it shares a line with project identity or takes one
 * of its own; `stacked` then lets it fill that row at phone widths.
 */
function SourceHeaderTabs({
  status,
  pendingCount,
  reviewsEnabled,
  t,
}: {
  status: GitStatusInfo;
  pendingCount: number;
  reviewsEnabled: boolean;
  t: TranslationFn;
}) {
  const { tab, setTab } = useSourceTab(reviewsEnabled);
  const changedFileCount = countChangedPaths(status);
  return (
    <SourceModeTabs
      tab={tab}
      tabs={reviewsEnabled ? SOURCE_TABS_WITH_REVIEWS : SOURCE_TABS}
      variant="stacked"
      counts={{ changes: changedFileCount, comments: pendingCount }}
      fileTabLabelKey="sourceTabWorkingTree"
      onSelect={setTab}
      t={t}
    />
  );
}

function SourceHeaderActions({
  status,
  pendingCount,
  reviewsEnabled,
  worktreePaused,
  gitActions,
  confirmed,
  isWideScreen,
  onToggleWorktreePaused,
  t,
}: {
  status: GitStatusInfo;
  pendingCount: number;
  reviewsEnabled: boolean;
  worktreePaused?: boolean;
  gitActions: GitActionState;
  /** Git may act on the tree shown; its status is not an old one. */
  confirmed: boolean;
  isWideScreen: boolean;
  onToggleWorktreePaused?: () => void;
  t: TranslationFn;
}) {
  const controlsRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [fitsTitleRow, setFitsTitleRow] = useState(false);

  useLayoutEffect(() => {
    if (!isWideScreen) {
      setFitsTitleRow(false);
      return undefined;
    }
    const controls = controlsRef.current;
    const tabs = tabsRef.current;
    const header = controls?.closest<HTMLElement>(
      "[data-session-header-inner]",
    );
    const identity = header?.querySelector<HTMLElement>(
      "[data-session-header-left]",
    );
    const actionGroup = controls?.querySelector<HTMLElement>(
      "[data-source-action-group]",
    );
    const tabList = tabs?.querySelector<HTMLElement>('[role="tablist"]');
    if (
      !controls ||
      !tabs ||
      !header ||
      !identity ||
      !actionGroup ||
      !tabList
    ) {
      return undefined;
    }

    const update = () => {
      const headerStyle = getComputedStyle(header);
      const available =
        header.clientWidth -
        cssPixels(headerStyle.paddingLeft) -
        cssPixels(headerStyle.paddingRight);
      const gap = cssPixels(headerStyle.columnGap);
      if (available <= 0) {
        setFitsTitleRow(false);
        return;
      }
      const demand =
        horizontalContentWidth(identity) +
        horizontalContentWidth(actionGroup) +
        horizontalContentWidth(tabList) +
        2 * gap;
      setFitsTitleRow(demand <= available + 0.5);
    };

    update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(header);
    observer.observe(identity);
    observer.observe(actionGroup);
    observer.observe(tabList);
    return () => observer.disconnect();
  }, [isWideScreen]);

  return (
    <>
      <div
        ref={controlsRef}
        className={`${styles.headerControls} ${
          fitsTitleRow ? styles.titleRow : styles.fallbackRow
        }`}
        data-source-actions-placement={fitsTitleRow ? "title" : "fallback"}
      >
        <SourceHeaderControls
          gitActions={gitActions}
          confirmed={confirmed}
          worktreePaused={worktreePaused}
          onToggleWorktreePaused={onToggleWorktreePaused}
          t={t}
        />
      </div>
      <div ref={tabsRef} className={styles.headerTabs}>
        <SourceHeaderTabs
          status={status}
          pendingCount={pendingCount}
          reviewsEnabled={reviewsEnabled}
          t={t}
        />
      </div>
    </>
  );
}

function horizontalContentWidth(element: HTMLElement): number {
  const style = getComputedStyle(element);
  const children = Array.from(element.children).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      getComputedStyle(child).display !== "none",
  );
  const childrenWidth = children.reduce(
    (total, child) =>
      total + Math.max(child.getBoundingClientRect().width, child.scrollWidth),
    0,
  );
  return (
    childrenWidth +
    Math.max(0, children.length - 1) * cssPixels(style.columnGap) +
    cssPixels(style.paddingLeft) +
    cssPixels(style.paddingRight) +
    cssPixels(style.borderLeftWidth) +
    cssPixels(style.borderRightWidth)
  );
}

function cssPixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function SourceHeaderControls({
  gitActions,
  confirmed,
  worktreePaused,
  onToggleWorktreePaused,
  t,
}: {
  gitActions: GitActionState;
  confirmed: boolean;
  worktreePaused?: boolean;
  onToggleWorktreePaused?: () => void;
  t: TranslationFn;
}) {
  const disabled = gitActions.isRunning || !confirmed;
  const waiting = confirmed ? undefined : t("sourceWorktreeConfirming");
  const nowMs = useRelativeNow();
  const remoteTitle = t("gitStatusLastCheckedRemote", {
    time: formatRemoteCheckTime(gitActions.checkedRemoteAt, nowMs, t),
  });
  return (
    <div className={styles.actionGroup} data-source-action-group>
      <SourceActionButton
        action="pull"
        label={t("gitStatusPull")}
        runningLabel={t("gitStatusPulling")}
        running={gitActions.isPulling}
        feedback={gitActions.pullFeedback}
        tone={gitActions.pullFeedbackTone}
        title={waiting}
        onClick={gitActions.handlePull}
        disabled={disabled}
      />
      <SourceActionButton
        action="push"
        label={t("gitStatusPush")}
        runningLabel={t("gitStatusPushing")}
        running={gitActions.isPushing}
        feedback={gitActions.pushFeedback}
        tone={gitActions.pushFeedbackTone}
        title={waiting}
        onClick={gitActions.handlePush}
        disabled={disabled}
      />
      <SourceActionButton
        action="check"
        label={t("gitStatusCheckRemote")}
        runningLabel={t("gitStatusCheckingRemote")}
        running={gitActions.isCheckingRemote}
        feedback={gitActions.checkFeedback}
        tone={gitActions.checkFeedbackTone}
        title={
          waiting ??
          (gitActions.checkFeedback
            ? `${gitActions.checkFeedback} · ${remoteTitle}`
            : remoteTitle)
        }
        className={styles.checkRemote}
        onClick={gitActions.handleCheckRemote}
        disabled={disabled}
      />
      {onToggleWorktreePaused && (
        <Button
          size="small"
          aria-pressed={worktreePaused}
          title={
            worktreePaused
              ? t("sourceResumeLiveUpdates")
              : t("sourcePauseLiveUpdates")
          }
          onClick={onToggleWorktreePaused}
        >
          <span className={styles.actionIndicator} aria-hidden="true">
            <SourceActionGlyph action={worktreePaused ? "play" : "pause"} />
          </span>
          <span className={styles.actionLabel}>
            {worktreePaused
              ? t("sourceResumeLiveUpdates")
              : t("sourcePauseLiveUpdates")}
          </span>
        </Button>
      )}
    </div>
  );
}

function SourceActionButton({
  action,
  label,
  runningLabel,
  running,
  feedback,
  tone,
  title,
  className = "",
  onClick,
  disabled,
}: {
  action: "pull" | "push" | "check";
  label: string;
  runningLabel: string;
  running: boolean;
  feedback: string;
  tone: "success" | "warning" | null;
  title?: string;
  className?: string;
  onClick: () => void;
  disabled: boolean;
}) {
  const feedbackTitle = title ?? feedback;
  // The outcome shows on the button itself only briefly after an action
  // completes; the tooltip keeps the detail as long as the result stands.
  // Handlers reset results to null before each run, so feedback passes
  // through "" and retriggers this even when the outcome text repeats.
  const [recent, setRecent] = useState(false);
  useEffect(() => {
    if (!tone || !feedback) {
      setRecent(false);
      return;
    }
    setRecent(true);
    const timer = setTimeout(() => setRecent(false), 6000);
    return () => clearTimeout(timer);
  }, [tone, feedback]);
  const showOutcome = recent && tone !== null && feedback !== "";
  return (
    <Button
      size="small"
      className={`${className} ${
        showOutcome
          ? tone === "success"
            ? styles.actionSuccess
            : styles.actionWarning
          : ""
      }`}
      title={feedbackTitle}
      aria-label={
        running
          ? `${label}: ${runningLabel}`
          : feedback
            ? `${label}: ${feedback}`
            : label
      }
      onClick={onClick}
      disabled={disabled}
    >
      <span className={styles.actionIndicator} aria-hidden="true">
        {running ? (
          <Spinner size="small" />
        ) : showOutcome ? (
          tone === "success" ? (
            "✓"
          ) : (
            "!"
          )
        ) : (
          <SourceActionGlyph action={action} />
        )}
      </span>
      <span className={styles.actionLabel}>{label}</span>
    </Button>
  );
}

function SourceActionGlyph({
  action,
}: {
  action: "pull" | "push" | "check" | "pause" | "play";
}) {
  if (action === "pause") {
    return (
      <svg
        className={styles.actionGlyph}
        data-source-action-glyph
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="currentColor"
      >
        <rect x="4" y="3" width="2.75" height="10" rx="0.6" />
        <rect x="9.25" y="3" width="2.75" height="10" rx="0.6" />
      </svg>
    );
  }
  if (action === "play") {
    return (
      <svg
        className={styles.actionGlyph}
        data-source-action-glyph
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="currentColor"
      >
        <path d="M5 3.15 13 8 5 12.85Z" />
      </svg>
    );
  }
  if (action === "check") {
    return (
      <svg
        className={styles.actionGlyph}
        data-source-action-glyph
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M13 5V2.5L11.4 4A5.5 5.5 0 1 0 13.1 10" />
      </svg>
    );
  }

  const isPull = action === "pull";
  return (
    <svg
      className={styles.actionGlyph}
      data-source-action-glyph
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={
          isPull
            ? "M8 2v10M4.5 8.5 8 12l3.5-3.5"
            : "M8 14V4M4.5 7.5 8 4l3.5 3.5"
        }
      />
    </svg>
  );
}

function getSourceControlRouteRetentionKey(
  sourceKey: ClientSummarySourceKey,
  projectId: string,
): RouteRetentionKeyInput {
  return {
    sourceKey,
    routeId: "git-status",
    projectId,
    queryParams: { projectId },
  };
}

function updateSourceControlRouteState(
  key: RouteRetentionKeyInput,
  update: (current: SourceControlRouteState) => SourceControlRouteState,
): void {
  patchRouteRetention<SourceControlRouteState>(
    key,
    (current) => update(current ?? {}),
    { ttlMs: SOURCE_CONTROL_ROUTE_TTL_MS },
  );
}

function readSourceControlRouteState(
  key: RouteRetentionKeyInput,
): SourceControlRouteState | null {
  return readRouteRetention<SourceControlRouteState>(key, {
    touch: false,
    recordDiagnostics: false,
  });
}

function useSourceControlRouteState(
  key: RouteRetentionKeyInput | null,
): SourceControlRouteState | null {
  return useSyncExternalStore(
    subscribeRouteRetention,
    () => (key ? readSourceControlRouteState(key) : null),
    () => null,
  );
}

export function GitStatusPage() {
  const { t } = useI18n();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const projectId = searchParams.get("projectId");
  const sourceKey = useClientSummarySourceKey();
  const { isWideScreen } = useNavigationLayout();
  const pageScrollRef = useRef<HTMLElement | null>(null);
  const [worktreePaused, setWorktreePaused] = useState(false);
  const documentAttentive = useDocumentAttention();
  const worktreeLeasePaused = worktreePaused || !documentAttentive;

  const {
    projects,
    loading: projectsLoading,
    complete: projectsComplete,
  } = useProjects();
  const requestedProjectId =
    projectId ||
    resolvePreferredProjectId(
      projects,
      undefined,
      projectsComplete,
      sourceKey,
    ) ||
    undefined;
  // The folder every Git request names: a selected worktree's, else the project's.
  const activeProjectId = useWorktreeParam(requestedProjectId);
  const { version } = useVersion();
  const { settings: serverSettings } = useServerSettings();
  const reviewsEnabled =
    serverSettings?.sourceReviewSubmissionsEnabled ?? false;
  const { setTab: setHeaderTab } = useSourceTab(reviewsEnabled);

  const supportsWorkingTreeSections = serverHasCapability(
    version,
    GIT_WORKING_TREE_SECTIONS_CAPABILITY,
  );
  const supportsCompleteFilesystemScan =
    supportsWorkingTreeSections &&
    serverHasCapability(version, GIT_WORKING_TREE_COMPLETE_SCAN_CAPABILITY);

  const {
    gitStatus: activeStatus,
    untrackedFiles: legacyUntrackedFiles,
    untrackedLoading,
    untrackedError,
    loading: statusLoading,
    error: statusError,
    missing: statusMissing,
    verified: statusVerified,
    refetch,
  } = useGitStatus(activeProjectId, {
    ownerProjectId: requestedProjectId,
    omitUntracked: supportsWorkingTreeSections,
    useUntrackedCache: !supportsWorkingTreeSections,
    fresh: true,
  });
  const hasCard = (id: string | undefined) =>
    projects.some((project) => project.id === id);
  const {
    ownerProjectId,
    sessionProjectId,
    confirmed: treeConfirmed,
    gitStatus: statusMetadata,
    worktrees,
    selectWorktree,
    unavailable: worktreeUnavailable,
    dismissUnavailable: dismissWorktreeUnavailable,
  } = useWorktreeSelection({
    projectId: requestedProjectId,
    activeProjectId,
    listed:
      hasCard(requestedProjectId) || (projectsComplete ? false : undefined),
    treeListed: hasCard(activeProjectId),
    gitStatus: activeStatus,
    missing: statusMissing,
    verified: statusVerified,
  });
  const sourceTree = useMemo(
    () =>
      sessionProjectId ? { sessionProjectId, confirmed: treeConfirmed } : null,
    [sessionProjectId, treeConfirmed],
  );
  const { project } = useProject(ownerProjectId);
  const liveWorktreeEnabled = Boolean(
    activeProjectId && supportsWorkingTreeSections && statusMetadata?.isGitRepo,
  );
  const liveWorktree = useProjectWorktree(
    activeProjectId ?? "",
    { tracked: true, untracked: true, ignored: false },
    liveWorktreeEnabled,
    worktreeLeasePaused,
  );
  const gitStatus = useMemo(
    () =>
      supportsWorkingTreeSections && liveWorktree.generation
        ? mergeLiveWorktreeStatus(statusMetadata, liveWorktree.files)
        : statusMetadata,
    [
      liveWorktree.files,
      liveWorktree.generation,
      statusMetadata,
      supportsWorkingTreeSections,
    ],
  );
  const untrackedFiles = supportsWorkingTreeSections
    ? null
    : legacyUntrackedFiles;
  const liveInventoryPending =
    liveWorktreeEnabled && liveWorktree.generation === null;
  const loading = statusLoading;
  const error = statusError;
  const reviewComments = useProjectReviewComments(activeProjectId);
  const headCommitLink = useHeadCommitLink(ownerProjectId, gitStatus);
  const { defaultSession: routeDefaultSession } = useMemo(
    () => parseSourceControlNavigationState(location.state),
    [location.state],
  );
  const defaultSession =
    routeDefaultSession &&
    [ownerProjectId, activeProjectId].includes(routeDefaultSession.projectId)
      ? routeDefaultSession
      : null;
  const [showReviewModal, setShowReviewModal] = useState(false);
  const routeRetentionKey = useMemo(
    () =>
      activeProjectId
        ? getSourceControlRouteRetentionKey(sourceKey, activeProjectId)
        : null,
    [activeProjectId, sourceKey],
  );
  const retainedRouteState = useSourceControlRouteState(routeRetentionKey);
  const gitActions = useGitActions({
    projectId: activeProjectId,
    status: gitStatus,
    routeRetentionKey,
    onRefreshStatus: refetch,
    t,
  });

  useDocumentTitle(project?.name, project?.codeName, t("gitStatusTitle"));

  useLayoutEffect(() => {
    void gitStatus?.files.length;
    const scrollTop = retainedRouteState?.pageScrollTop;
    if (typeof scrollTop !== "number" || !pageScrollRef.current) {
      return;
    }
    pageScrollRef.current.scrollTop = scrollTop;
  }, [gitStatus?.files.length, retainedRouteState?.pageScrollTop]);

  useLayoutEffect(() => {
    return () => {
      if (!routeRetentionKey || !pageScrollRef.current) {
        return;
      }
      updateSourceControlRouteState(routeRetentionKey, (current) => ({
        ...current,
        pageScrollTop: pageScrollRef.current?.scrollTop ?? 0,
      }));
    };
  }, [routeRetentionKey]);

  useEffect(() => {
    if (ownerProjectId && project) {
      setRecentProjectId(ownerProjectId, sourceKey);
    }
  }, [ownerProjectId, project, sourceKey]);

  const handleProjectChange = (newProjectId: string) => {
    setRecentProjectId(newProjectId, sourceKey);
    dismissWorktreeUnavailable();
    setSearchParams(
      { projectId: newProjectId },
      { replace: true, state: null },
    );
  };

  if (!activeProjectId && !projectsLoading && projects.length === 0) {
    return (
      <div className={pageStyles.error} data-error>
        {t("gitStatusNoProjects")}
      </div>
    );
  }

  return (
    <MainContent
      isWideScreen={isWideScreen}
      innerClassName={`${styles.sourceControlMainContent} ${styles.sourceHeader}`}
    >
      <PageHeader
        title={project?.name ?? t("gitStatusTitle")}
        titleElement={
          activeProjectId && ownerProjectId ? (
            <div className={styles.sourceHeaderIdentity}>
              <div className={styles.sourceHeaderTree}>
                <ProjectSelector
                  currentProjectId={ownerProjectId}
                  currentProjectName={project?.name}
                  onProjectChange={(p) => handleProjectChange(p.id)}
                />
                {worktrees.length > 0 && (
                  <SourceWorktreeSelector
                    worktrees={worktrees}
                    activeProjectId={activeProjectId}
                    onSelect={selectWorktree}
                    t={t}
                  />
                )}
              </div>
              {gitStatus?.isGitRepo && (
                <RepoStatusBar
                  status={gitStatus}
                  projectId={activeProjectId}
                  className={styles.sourceHeaderRepoStatus}
                  onSelectChanges={() => setHeaderTab("changes")}
                  {...headCommitLink}
                  t={t}
                />
              )}
            </div>
          ) : undefined
        }
        actions={
          activeProjectId && gitStatus?.isGitRepo ? (
            <SourceHeaderActions
              status={gitStatus}
              pendingCount={reviewComments.pending.length}
              reviewsEnabled={reviewsEnabled}
              gitActions={gitActions}
              confirmed={treeConfirmed}
              isWideScreen={isWideScreen}
              worktreePaused={worktreePaused}
              onToggleWorktreePaused={
                supportsWorkingTreeSections
                  ? () => setWorktreePaused((paused) => !paused)
                  : undefined
              }
              t={t}
            />
          ) : undefined
        }
      />

      <main
        className={pageStyles.pageScrollContainer}
        data-page-scroll-container
        ref={pageScrollRef}
      >
        <div className={pageStyles.pageContentInner} data-page-content-inner>
          {worktreeUnavailable && (
            <Banner
              tone="warning"
              className={styles.worktreeNotice}
              onDismiss={dismissWorktreeUnavailable}
              dismissLabel={t("sourceWorktreeDismissUnavailable")}
            >
              {t("sourceWorktreeUnavailable")}
            </Banner>
          )}
          {projectsLoading || loading ? (
            <div className={pageStyles.loading} data-loading>
              {t("gitStatusLoading")}
            </div>
          ) : error ? (
            <Banner tone="error">
              {t("gitStatusErrorPrefix")} {error.message}
            </Banner>
          ) : gitStatus &&
            !gitStatus.isGitRepo &&
            activeProjectId &&
            supportsWorkingTreeSections ? (
            <GlossaryProjectBoundary projectId={activeProjectId}>
              <ProjectWorktreePauseContext.Provider value={worktreeLeasePaused}>
                <div className={styles.gitStatus} data-source-status>
                  <BlameBrowser
                    projectId={activeProjectId}
                    isWideScreen={isWideScreen}
                    status={gitStatus}
                    supportsWorktreeSections
                    supportsCompleteFilesystemScan={
                      supportsCompleteFilesystemScan
                    }
                    t={t}
                  />
                </div>
              </ProjectWorktreePauseContext.Provider>
            </GlossaryProjectBoundary>
          ) : gitStatus && !gitStatus.isGitRepo ? (
            <div className={statusStyles.statusEmpty} data-source-empty>
              {t("gitStatusNotRepo")}
            </div>
          ) : gitStatus && activeProjectId && ownerProjectId ? (
            <GlossaryProjectBoundary projectId={activeProjectId}>
              <ProjectWorktreePauseContext.Provider value={worktreeLeasePaused}>
                <SourceTreeContext.Provider value={sourceTree}>
                  <SourceReviewDefaultSessionContext.Provider
                    value={defaultSession}
                  >
                    <GitStatusContent
                      key={`${sourceKey}:${activeProjectId}`}
                      status={gitStatus}
                      projectId={activeProjectId}
                      ownerProjectId={ownerProjectId}
                      isWideScreen={isWideScreen}
                      supportsWorkingTreeSections={supportsWorkingTreeSections}
                      supportsCompleteFilesystemScan={
                        supportsCompleteFilesystemScan
                      }
                      untrackedFiles={untrackedFiles}
                      untrackedLoading={untrackedLoading}
                      untrackedError={untrackedError}
                      inventoryPending={liveInventoryPending}
                      inventoryLoading={
                        liveInventoryPending && liveWorktree.loading
                      }
                      inventoryError={
                        liveInventoryPending ? liveWorktree.error : null
                      }
                      gitActions={gitActions}
                      reviewComments={reviewComments}
                      reviewsEnabled={reviewsEnabled}
                      showReviewModal={showReviewModal}
                      onOpenReview={() => setShowReviewModal(true)}
                      onCloseReview={() => setShowReviewModal(false)}
                      t={t}
                    />
                  </SourceReviewDefaultSessionContext.Provider>
                </SourceTreeContext.Provider>
              </ProjectWorktreePauseContext.Provider>
            </GlossaryProjectBoundary>
          ) : null}
        </div>
      </main>
    </MainContent>
  );
}

function GitStatusContent({
  status,
  projectId,
  ownerProjectId,
  isWideScreen,
  supportsWorkingTreeSections,
  supportsCompleteFilesystemScan,
  untrackedFiles,
  untrackedLoading,
  untrackedError,
  inventoryPending,
  inventoryLoading,
  inventoryError,
  gitActions,
  reviewComments,
  reviewsEnabled,
  showReviewModal,
  onOpenReview,
  onCloseReview,
  t,
}: {
  status: GitStatusInfo;
  /** The working tree's own project, which every Git request names. */
  projectId: string;
  /** The project the page's address names beside the selected worktree. */
  ownerProjectId: string;
  isWideScreen: boolean;

  supportsWorkingTreeSections: boolean;
  supportsCompleteFilesystemScan: boolean;
  untrackedFiles: GitUntrackedFileListResult | null;
  untrackedLoading: boolean;
  untrackedError: Error | null;
  inventoryPending: boolean;
  inventoryLoading: boolean;
  inventoryError: Error | null;

  gitActions: GitActionState;
  reviewComments: ReturnType<typeof useProjectReviewComments>;
  reviewsEnabled: boolean;
  showReviewModal: boolean;
  onOpenReview: () => void;
  onCloseReview: () => void;
  t: TranslationFn;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const basePath = useRemoteBasePath();
  const [searchParams, setSearchParams] = useSearchParams();
  const { tab } = useSourceTab(reviewsEnabled);
  const { sessionProjectId } = useSourceTree(projectId);
  const blameFile = searchParams.get("bf") ?? undefined;
  const commitSha = searchParams.get("rev") ?? undefined;
  const commitFile = searchParams.get("commitFile") ?? undefined;
  const commitBlame = searchParams.get("blame") === "1";
  const worktreeFile = searchParams.get("worktreeFile") ?? undefined;
  const { sourceControlCleanLanding } = useSourceControlCleanLanding();
  const historyOpen =
    tab === "changes" &&
    (searchParams.get("history") === "1" ||
      searchParams.get("tab") === "commits" ||
      (commitSha === undefined &&
        status.isClean &&
        worktreeFile === undefined &&
        sourceControlCleanLanding === "latest-commit"));
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [projectionRequestError, setProjectionRequestError] = useState<
    string | null
  >(null);
  const projectionNoticeNeedsPortal = useMediaQuery("(max-width: 600px)");
  const handleProjectionRequestFailure = useCallback(
    (error: unknown) => {
      const message =
        error instanceof Error && error.message
          ? error.message
          : t("gitStatusLoadDiffFailed");
      setIgnoreWhitespace(false);
      setProjectionRequestError(
        t("sourceProjectionRequestError", { error: message }),
      );
    },
    [t],
  );
  const handleToggleIgnoreWhitespace = useCallback(() => {
    setIgnoreWhitespace(!ignoreWhitespace);
  }, [ignoreWhitespace]);
  const projectionNotice = projectionRequestError ? (
    <Banner
      elevated
      tone="error"
      className={styles.sourceProjectionNotice}
      onDismiss={() => setProjectionRequestError(null)}
      dismissLabel={t("sourceDismissProjectionError")}
    >
      {projectionRequestError}
    </Banner>
  ) : null;
  // Bridge a commit file to its blame-at-HEAD view: switch to the files tab
  // with that file seeded open (a real history step, so back returns).
  const handleBlameFile = useCallback(
    (path: string) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          params.set("tab", "files");
          params.set("bf", path);
          return params;
        },
        { state: location.state },
      );
    },
    [location.state, setSearchParams],
  );
  const handleOpenCommit = useCallback(
    (sha: string) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          params.delete("tab");
          params.delete("history");
          params.set("rev", sha);
          return params;
        },
        { state: location.state },
      );
    },
    [location.state, setSearchParams],
  );
  const focusedRevisionHref = useCallback(
    (sha: string | null) => {
      const params = new URLSearchParams(searchParams);
      params.set("projectId", ownerProjectId);
      for (const key of SOURCE_SELECTION_PARAMS) params.delete(key);
      if (sha) params.set("rev", sha);
      return toBrowserAppHref(`${basePath}/git-status?${params.toString()}`);
    },
    [basePath, ownerProjectId, searchParams],
  );
  const handleSelectRevision = useCallback(
    (sha: string | null) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          for (const key of SOURCE_SELECTION_PARAMS) params.delete(key);
          if (historyOpen) params.set("history", "1");
          if (sha) params.set("rev", sha);
          return params;
        },
        { state: location.state },
      );
    },
    [historyOpen, location.state, setSearchParams],
  );
  const handleBrowseHistory = useCallback(() => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.delete("tab");
        params.set("history", "1");
        return params;
      },
      { state: location.state },
    );
  }, [location.state, setSearchParams]);
  return (
    <div className={styles.gitStatus} data-source-status>
      <GitActionNotices gitActions={gitActions} t={t} />
      {projectionNotice &&
        (projectionNoticeNeedsPortal
          ? createPortal(projectionNotice, document.body)
          : projectionNotice)}

      {tab === "changes" && !historyOpen && !commitSha ? (
        <WorkingTreeBrowser
          projectId={projectId}
          status={status}
          isWideScreen={isWideScreen}
          supportsUntrackedCache={!supportsWorkingTreeSections}
          untrackedFiles={untrackedFiles}
          untrackedLoading={untrackedLoading}
          untrackedError={untrackedError}
          inventoryPending={inventoryPending}
          inventoryLoading={inventoryLoading}
          inventoryError={inventoryError}
          initialWorkingTreePath={worktreeFile}
          onBrowseHistory={handleBrowseHistory}
          onBlameFile={handleBlameFile}
          captureReviewProjections={reviewsEnabled}
          ignoreWhitespace={ignoreWhitespace}
          onToggleIgnoreWhitespace={handleToggleIgnoreWhitespace}
          onProjectionRequestFailure={handleProjectionRequestFailure}
          t={t}
        />
      ) : tab === "changes" ? (
        <CommitBrowser
          projectId={projectId}
          status={status}
          isWideScreen={isWideScreen}
          supportsUntrackedCache={!supportsWorkingTreeSections}
          untrackedFiles={untrackedFiles}
          untrackedLoading={untrackedLoading}
          untrackedError={untrackedError}
          inventoryPending={inventoryPending}
          inventoryLoading={inventoryLoading}
          inventoryError={inventoryError}
          initialSha={commitSha}
          initialPath={commitFile}
          initialBlame={commitBlame}
          showRevisionPane={historyOpen}
          revisionHref={focusedRevisionHref}
          onSelectRevision={handleSelectRevision}
          onBrowseHistory={handleBrowseHistory}
          onBlameFile={handleBlameFile}
          captureReviewProjections={reviewsEnabled}
          ignoreWhitespace={ignoreWhitespace}
          onToggleIgnoreWhitespace={handleToggleIgnoreWhitespace}
          onProjectionRequestFailure={handleProjectionRequestFailure}
          t={t}
        />
      ) : tab === "comments" ? (
        <ReviewCommentsPanel
          projectId={projectId}
          pending={reviewComments.pending}
          onOpenFile={handleBlameFile}
          onSubmit={onOpenReview}
          t={t}
        />
      ) : tab === "reviews" ? (
        <ReviewSubmissionsPanel
          projectId={projectId}
          initialSubmissionId={searchParams.get("submission") ?? undefined}
          sessionHref={(sessionId) =>
            `${basePath}/projects/${sessionProjectId}/sessions/${sessionId}`
          }
          t={t}
        />
      ) : tab === "files" ? (
        <BlameBrowser
          projectId={projectId}
          isWideScreen={isWideScreen}
          initialPath={blameFile}
          status={status}
          supportsWorktreeSections={supportsWorkingTreeSections}
          supportsCompleteFilesystemScan={supportsCompleteFilesystemScan}
          onOpenCommit={handleOpenCommit}
          captureReviewProjections={reviewsEnabled}
          t={t}
        />
      ) : null}

      {showReviewModal && (
        <ReviewSubmitModal
          projectId={projectId}
          recentReviewSessionId={reviewComments.recentReviewSessionId}
          submissionsEnabled={reviewsEnabled}
          onClose={onCloseReview}
          onNavigateSession={(sessionId) =>
            navigate(
              `${basePath}/projects/${sessionProjectId}/sessions/${sessionId}`,
            )
          }
          t={t}
        />
      )}
    </div>
  );
}

function countChangedPaths(status: GitStatusInfo): number {
  return new Set(status.files.map((file) => file.path)).size;
}

function GitActionNotices({
  gitActions,
  t,
}: {
  gitActions: GitActionState;
  t: TranslationFn;
}) {
  const showIntegrationOptions = gitActions.divergedActionStatus;
  if (!gitActions.actionFeedback && !showIntegrationOptions) {
    return null;
  }

  return (
    <div className={styles.actionNotices}>
      {gitActions.actionFeedback && gitActions.actionFeedbackTone && (
        <GitActionFeedback
          message={gitActions.actionFeedback}
          tone={gitActions.actionFeedbackTone}
          failure={gitActions.actionFailure}
        />
      )}
      {showIntegrationOptions && (
        <GitIntegrationOptionsPanel
          options={gitActions.integrationOptions}
          loading={gitActions.isLoadingIntegrationOptions}
          error={gitActions.integrationOptionsError}
          t={t}
        />
      )}
    </div>
  );
}

function GitIntegrationOptionsPanel({
  options,
  loading,
  error,
  t,
}: {
  options: GitIntegrationOptionsResult | null;
  loading: boolean;
  error: string | null;
  t: TranslationFn;
}) {
  if (loading) {
    return <Banner role="none">{t("gitStatusAutoOptionsChecking")}</Banner>;
  }

  if (error) {
    return (
      <Banner tone="warning" role="none">
        {error}
      </Banner>
    );
  }

  if (!options) {
    return null;
  }

  if (options.status === "available") {
    return (
      <Banner role="none" actions={<GitIntegrationOptionsHelp t={t} />}>
        <span className={styles.gitIntegrationOptionsLabel}>
          {t("gitStatusAutoOptionsLabel")}
        </span>{" "}
        <Badge tooltip={t("gitStatusAutoActionNotEnabled")}>
          {t("gitStatusAutoRebase")}
        </Badge>{" "}
        <Badge tooltip={t("gitStatusAutoActionNotEnabled")}>
          {t("gitStatusAutoMerge")}
        </Badge>
      </Banner>
    );
  }

  return (
    <Banner
      tone="warning"
      role="none"
      actions={<GitIntegrationOptionsHelp t={t} />}
    >
      {t("gitStatusAutoOptionsUnavailable", {
        reason: getIntegrationUnavailableReason(options.reasons, t),
      })}
    </Banner>
  );
}

function GitIntegrationOptionsHelp({ t }: { t: TranslationFn }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <IconButton
        ref={triggerRef}
        size="small"
        label={t("gitStatusAutoHelpLabel")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">?</span>
      </IconButton>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        placement="bottom-end"
        role="dialog"
        aria-label={t("gitStatusAutoHelpLabel")}
      >
        <p className={styles.integrationHelp}>{t("gitStatusAutoHelp")}</p>
      </Popover>
    </>
  );
}

const INTEGRATION_REASON_PRIORITY: GitIntegrationOptionReason[] = [
  "operation-running",
  "sequencer-in-progress",
  "dirty-worktree",
  "missing-upstream",
  "detached-head",
  "not-diverged",
  "not-a-git-repo",
  "status-unavailable",
];

function getIntegrationUnavailableReason(
  reasons: GitIntegrationOptionReason[],
  t: TranslationFn,
): string {
  const reason =
    INTEGRATION_REASON_PRIORITY.find((candidate) =>
      reasons.includes(candidate),
    ) ?? "status-unavailable";

  switch (reason) {
    case "operation-running":
      return t("gitStatusAutoReasonOperationRunning");
    case "sequencer-in-progress":
      return t("gitStatusAutoReasonSequencer");
    case "dirty-worktree":
      return t("gitStatusAutoReasonDirty");
    case "missing-upstream":
      return t("gitStatusAutoReasonMissingUpstream");
    case "detached-head":
      return t("gitStatusAutoReasonDetached");
    case "not-diverged":
      return t("gitStatusAutoReasonNotDiverged");
    case "not-a-git-repo":
      return t("gitStatusAutoReasonNotRepo");
    case "status-unavailable":
      return t("gitStatusAutoReasonStatusUnavailable");
    default:
      return t("gitStatusAutoReasonStatusUnavailable");
  }
}
