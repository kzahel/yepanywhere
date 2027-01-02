import { sessionSplitAppearance } from "./sessionSplitAppearance";
import chromeBtwAsidePaneStyles from "../components/BtwAsidePane.module.css";
import { SessionPageInvalidRoute } from "./SessionLoadingProgress";
import { isSessionNotFoundError, SessionNotFound } from "./SessionNotFound";
import { SessionPageProviders } from "./SessionPageProviders";
import { TimedAccessPanel } from "../components/TimedAccessPanel";
import { useTimedAccess } from "../hooks/useTimedAccess";
import { SessionPageRightPane } from "./SessionPageRightPane";
import { SessionTranscriptPane } from "./SessionTranscriptPane";
import { FileDropZone } from "../components/FileDropZone";
import { useWorkerReply } from "../hooks/useWorkerReply";
import { SessionComposerFooter } from "../components/SessionComposerFooter";
import { SessionHeader } from "../components/SessionHeader";
import { SessionPageModals } from "../components/SessionPageModals";
import {
  isSessionCreationPending,
  readInventoryGoalDetails,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import styles from "./SessionPage.module.css";
import { BtwAsidePane } from "../components/BtwAsidePane";
import { ExternalSessionWarning } from "../components/ExternalSessionWarning";
import { useStartNewSessionWithPrefillAction } from "../components/FileResourceActions";
import type { FullPaneComposerControls } from "../components/MessageInput";
import type {
  ChosenNewSessionQueueTarget,
  NewSessionQueueTarget,
} from "../components/NewSessionQueueOptions";
import { PendingToolWarning } from "../components/PendingToolWarning";
import { useQueuedEffortContext } from "../components/QueuedEffortBadge";
import { ButtonBase } from "../components/ui/Button";
import { GlossaryProjectProvider } from "../contexts/GlossaryContext";
import { ProjectPathLinkSettingsProvider } from "../contexts/ProjectPathLinkSettingsContext";
import { RenderModeProvider } from "../contexts/RenderModeContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { sessionFilesProjectId } from "../contexts/SessionMetadataContext";
import { StreamingMarkdownProvider } from "../contexts/StreamingMarkdownContext";
import { useToastContext } from "../contexts/ToastContext";
import { useBtwAsides } from "../hooks/useBtwAsides";
import { useBtwComposerExchange } from "../hooks/useBtwComposerExchange";
import { useComposerBeacon } from "../hooks/useComposerBeacon";
import { useComposerHistoryScope } from "../hooks/useComposerHistoryScope";
import { useComposerSubmissionMemory } from "../hooks/useComposerSubmissionMemory";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import type { DraftControls } from "../hooks/useDraftPersistence";
import { useEarlyComposerTyping } from "../hooks/useEarlyComposerTyping";
import { useGeneratedTitleEnabled } from "../hooks/useGeneratedTitleEnabled";
import { useGeneratedTitleLength } from "../hooks/useGeneratedTitleLength";
import { getModelSetting } from "../hooks/useModelSettings";
import { usePendingElsewhereWarning } from "../hooks/usePendingElsewhereWarning";
import { useProjectCodeNamePreferences } from "../hooks/useProjectCodeNamePreferences";
import { useProjectQueues } from "../hooks/useProjectQueues";
import { useProjectReclassifyMenu } from "../hooks/useProjectReclassifyMenu";
import { useSessionProjects } from "../hooks/useProjects";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useSemanticComposerActions } from "../hooks/useSemanticComposerActions";
import { useSentDraftReconciliation } from "../hooks/useSentDraftReconciliation";
import { useServerSettings } from "../hooks/useServerSettings";
import { useSession } from "../hooks/useSession";
import { useSessionAttachmentUploads } from "../hooks/useSessionAttachmentUploads";
import { useSessionBangCommands } from "../hooks/useSessionBangCommands";
import { useSessionBoundaryActions } from "../hooks/useSessionBoundaryActions";
import { useSessionClientTail } from "../hooks/useSessionClientTail";
import { useSessionCommands } from "../hooks/useSessionCommands";
import { useSessionComposerAttachments } from "../hooks/useSessionComposerAttachments";
import { useSessionComposerStores } from "../hooks/useSessionComposerStores";
import { useSessionComposerThinking } from "../hooks/useSessionComposerThinking";
import { useSessionCorrectionDraft } from "../hooks/useSessionCorrectionDraft";
import { useBossStarts } from "../hooks/useBossStarts";
import { useSessionCreationView } from "../hooks/useSessionCreationView";
import { useSessionDeliveryState } from "../hooks/useSessionDeliveryState";
import { useSessionEffortGuard } from "../hooks/useSessionEffortGuard";
import { useSessionEngagement } from "../hooks/useSessionEngagement";
import { useSessionFileViewCommand } from "../hooks/useSessionFileViewCommand";
import { useSessionForkActions } from "../hooks/useSessionForkActions";
import { useSessionHeaderActions } from "../hooks/useSessionHeaderActions";
import { useSessionHeaderLayout } from "../hooks/useSessionHeaderLayout";
import { useSessionInputResponses } from "../hooks/useSessionInputResponses";
import { useSessionLoadingDetails } from "../hooks/useSessionLoadingDetails";
import { useSessionLoadingProgress } from "../hooks/useSessionLoadingProgress";
import { useSessionLocalMetadata } from "../hooks/useSessionLocalMetadata";
import { useSessionModelChanges } from "../hooks/useSessionModelChanges";
import {
  useLiveModelConfigRefresh,
  useSessionModelConfig,
} from "../hooks/useSessionModelConfig";
import { useSessionPageDialogs } from "../hooks/useSessionPageDialogs";
import { useSessionPerformanceSettings } from "../hooks/useSessionPerformanceSettings";
import {
  useSessionProjectAppState,
  useSessionSidePane,
} from "../hooks/useSessionProjectApp";
import { useSessionProjectQueueItems } from "../hooks/useSessionProjectQueueItems";
import { useSessionProviderFeatures } from "../hooks/useSessionProviderFeatures";
import { useSessionPublicShare } from "../hooks/useSessionPublicShare";
import { useSessionQuestionAside } from "../hooks/useSessionQuestionAside";
import { useSessionQueuedMessageActions } from "../hooks/useSessionQueuedMessageActions";
import { useSessionRewindControls } from "../hooks/useSessionRewindControls";
import { useSessionRouteSync } from "../hooks/useSessionRouteSync";
import { useSessionSlashCommands } from "../hooks/useSessionSlashCommands";
import { useSessionSpeechVocabulary } from "../hooks/useSessionSpeechVocabulary";
import { useSessionTitleEditing } from "../hooks/useSessionTitleEditing";
import { useSessionToolbarPresence } from "../hooks/useSessionToolbarPresence";
import { useSessionTranscriptJumps } from "../hooks/useSessionTranscriptJumps";
import { useStreamingMarkdownCallbacks } from "../hooks/useStreamingMarkdownCallbacks";
import { useTranscriptComposerFocus } from "../hooks/useTranscriptComposerFocus";
import { useTranscriptDisplayObjectUpdates } from "../hooks/useTranscriptDisplayObjectUpdates";
import { useTranscriptQuoting } from "../hooks/useTranscriptQuoting";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import { isBtwAsideSession } from "../lib/btwAsideSessions";
import {
  useActiveProjectSessionIds,
  useClientSummarySourceKey,
  useProviderRuntimeStatusForSession,
} from "../lib/clientSummaryStore";
import { createSessionComposerSend } from "../lib/sessionComposerSend";
import { createSessionDraftStorageKey } from "../lib/sessionDraftStorage";
import { parseSessionNavigationState } from "../lib/sessionNavigationState";
import { stoppedSessionPermissionMode } from "../lib/sessionResumeSettings";
import { viewerYaSessionId } from "../lib/sessionViewerUrl";
import { stopOwnedSessionProcess } from "../lib/stopOwnedSessionProcess";
import { getCachedWebTranscriptProjection } from "../lib/webTranscriptProjection";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";

export interface SessionPageRouteLocation {
  pathname: string;
  search: string;
  hash?: string;
  state: unknown;
  /** Router history entry id; distinguishes repeat navigations to one path. */
  key?: string;
}

export interface SessionPageProps {
  projectId?: string;
  sessionId?: string;
  routeLocation?: SessionPageRouteLocation;
  isDomLingerParked?: boolean;
  progressiveRenderPauseSignal?: {
    readonly current: boolean;
    readonly activationVersion?: number;
    supportsCompaction?: boolean;
  };
}

export function SessionPage({
  projectId: projectIdProp,
  sessionId: sessionIdProp,
  routeLocation,
  isDomLingerParked = false,
  progressiveRenderPauseSignal,
}: SessionPageProps = {}) {
  const params = useParams<{
    projectId: string;
    sessionId: string;
  }>();
  const projectId = projectIdProp ?? params.projectId;
  const viewerLocation = useLocation();
  const sessionId =
    sessionIdProp ??
    (params.sessionId
      ? viewerYaSessionId(params.sessionId, viewerLocation.search)
      : undefined);

  // Guard against missing params - this shouldn't happen with proper routing
  if (!projectId || !sessionId) {
    return <SessionPageInvalidRoute />;
  }

  // Key ensures component remounts on session change, resetting all state
  // Wrap with StreamingMarkdownProvider for server-rendered markdown streaming
  return (
    <GlossaryProjectProvider projectId={projectId} enabled={!isDomLingerParked}>
      <StreamingMarkdownProvider>
        <RenderModeProvider key={sessionId}>
          <ProjectPathLinkSettingsProvider>
            <SessionPageContent
              key={sessionId}
              projectId={projectId}
              sessionId={sessionId}
              routeLocation={routeLocation}
              isDomLingerParked={isDomLingerParked}
              progressiveRenderPauseSignal={progressiveRenderPauseSignal}
            />
          </ProjectPathLinkSettingsProvider>
        </RenderModeProvider>
      </StreamingMarkdownProvider>
    </GlossaryProjectProvider>
  );
}

function SessionPageContent({
  projectId,
  sessionId,
  routeLocation,
  isDomLingerParked,
  progressiveRenderPauseSignal,
}: {
  projectId: string;
  sessionId: string;
  routeLocation?: SessionPageRouteLocation;
  isDomLingerParked: boolean;
  progressiveRenderPauseSignal?: {
    readonly current: boolean;
    readonly activationVersion?: number;
  };
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const { openSidebar, isWideScreen, setRightPaneExpanded } =
    useNavigationLayout();
  const basePath = useRemoteBasePath();
  const startNewSessionWithPrefill = useStartNewSessionWithPrefillAction();
  const { project, projects } = useSessionProjects(projectId);
  const { headerRef, layout: headerLayout } = useSessionHeaderLayout();
  const { projectCodeNamesEnabled } = useProjectCodeNamePreferences();
  const hideHeaderSecondary = headerLayout !== "full";
  const condensedHeader = headerLayout === "narrow";
  const activeProjectSessionIds = useActiveProjectSessionIds(projectId);
  const clientSummarySourceKey = useClientSummarySourceKey();
  const historyScope = useComposerHistoryScope();
  const sourceRuntime = useCurrentSourceRuntime();
  const sourceSummary = sourceRuntime.summary;
  const sourceTransport = sourceRuntime.transport;
  const sessionDraftReference = useMemo(
    () => ({
      sourceKey: clientSummarySourceKey,
      sessionId,
    }),
    [clientSummarySourceKey, sessionId],
  );
  const sessionDraftKey = useMemo(
    () => createSessionDraftStorageKey(sessionDraftReference),
    [sessionDraftReference],
  );
  const { version: versionInfo, error: versionError } = useVersion();
  const creationView = useSessionCreationView({
    clientSummarySourceKey,
    sessionDraftKey,
    progressiveRenderPauseSignal,
  });

  const { presence: toolbarPresence } = useSessionToolbarPresence();
  const syntheticDoneEnabled = toolbarPresence.syntheticDone !== "off";

  const supportsProjectSettings =
    serverHasCapability(versionInfo, SERVER_CAPABILITIES.projectService) ||
    serverHasCapability(versionInfo, SERVER_CAPABILITIES.projectAccessSharing);

  const projectQueueProjectIds = useMemo(() => [projectId], [projectId]);
  const projectQueues = useProjectQueues(projectQueueProjectIds);
  const navigate = useNavigate();
  const currentLocation = useLocation();
  const location = routeLocation ?? currentLocation;
  // Get initial status and title from navigation state (passed by NewSessionPage)
  // This allows SSE to connect immediately and show optimistic title without waiting for getSession
  // Also get model/provider so ProviderBadge can render immediately
  const navState = parseSessionNavigationState(location.state, location.search);
  const initialStatus = navState?.initialStatus;
  const initialTitle = navState?.initialTitle;
  const initialModel = navState?.initialModel;
  const initialProvider = navState?.initialProvider;
  const projectApp = useSessionProjectAppState(navState.projectApp);
  const projectServiceSupported = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.projectService.name,
  );
  const { clientTailParams, clientTailActive, trimClientFromUserMessage } =
    useSessionClientTail({ location, navigate });
  const { sessionLoadingProgressEnabled } = useSessionLoadingProgress();
  const { sessionScrollBehaviorMode } = useSessionPerformanceSettings();
  const sessionLoadingProgressDetailsVisible = useSessionLoadingDetails({
    clientTailParams,
    projectId,
    sessionId,
    sessionLoadingProgressEnabled,
  });
  const sessionOptions = useMemo(
    () => ({
      ...clientTailParams,
      detailedLoadingProgress: sessionLoadingProgressEnabled,

      backgroundEffectsPaused: isDomLingerParked,
      onConfigurationError: (failure: { setting: "effort" }) => {
        if (failure.setting === "effort") {
          showToast(t("effortChangeApplyFailed"), "error");
        }
      },
    }),
    [
      clientTailParams,
      isDomLingerParked,
      sessionLoadingProgressEnabled,
      showToast,
      t,
    ],
  );

  const streamingMarkdownCallbacks = useStreamingMarkdownCallbacks();

  const live = useSession(
    projectId,
    sessionId,
    initialStatus,
    streamingMarkdownCallbacks,
    sessionOptions,
  );
  const {
    session,
    updateSession,
    messages,
    status,
    processState,
    sessionLiveness,
    pendingInputRequest,
    actualSessionId,
    loading,
    error,
    sessionUpdatesConnected,
    setStatus,
    setProcessState,
    setPermissionMode,
    deferredMessages,
    setDeferredMessages,
    slashCommands,
  } = live;
  const timedAccess = useTimedAccess(
    actualSessionId,
    sessionId,
    !isDomLingerParked,
  );
  const savedLaunchSettings = session?.effectiveLaunchSettings;
  const permissionMode =
    status.owner === "self"
      ? live.permissionMode
      : stoppedSessionPermissionMode(
          live.permissionMode,
          live.permissionModeOverride,
          savedLaunchSettings?.permissionMode,
        );
  const providerRuntimeStatus =
    useProviderRuntimeStatusForSession(actualSessionId);
  const sidePane = useSessionSidePane({
    app: projectApp,
    projectId,
    sessionId,
    basePath,
    projectServiceSupported,
    processState,
    messages,
    versionInfo,
    loading,
    isDomLingerParked,
    setRightPaneExpanded,
  });
  const { canUseBearerGrants, projectAppShown, rightPane } = sidePane;
  const goalDetails = readInventoryGoalDetails(slashCommands);
  const currentGoal = goalDetails?.goalObjective;

  // Developer mode settings
  const { generatedTitleLength } = useGeneratedTitleLength();
  const { generatedTitleEnabled } = useGeneratedTitleEnabled();
  const { settings: serverSettings } = useServerSettings();
  // Composer `!!` routing is always-on where the server supports it
  // (vanilla-defaults.md § Known Exceptions); no setting gates execution.

  const speechVocabulary = useSessionSpeechVocabulary(
    `${projectId}/${actualSessionId}`,
    messages,
    serverHasCapability(
      versionInfo,
      SERVER_CAPABILITIES.speechVocabularySessionTerms.name,
    ),
  );
  const publicShare = useSessionPublicShare({
    serverSettings,
    canUseBearerGrants,
    messages,
  });
  const {
    projectQueueItemsForProject,
    inlineProjectQueueMessages,
    showProjectQueueAction,
  } = useSessionProjectQueueItems({
    projectId,
    sessionId,
    project,
    projectQueues,
    activeProjectSessionIds,
    live,
  });

  // Effective provider/model for immediate display before session data loads
  const effectiveProvider = session?.provider ?? initialProvider;
  const effectiveModel = session?.model ?? initialModel;
  const startNewSessionFromSelection = useCallback(
    (prefill: string) =>
      startNewSessionWithPrefill(projectId, prefill, {
        provider: effectiveProvider,
        model: effectiveModel,
      }),
    [effectiveModel, effectiveProvider, projectId, startNewSessionWithPrefill],
  );
  const codexPermissionModeChangePending =
    effectiveProvider === "codex" &&
    status.owner === "self" &&
    status.appliedPermissionMode !== undefined &&
    permissionMode !== status.appliedPermissionMode;
  const currentOwnedProcessId =
    status.owner === "self" ? status.processId : undefined;
  const { liveModelConfig, setLiveModelConfigSnapshot, effectiveModelConfig } =
    useSessionModelConfig({
      effectiveProvider,
      messages,
      session,
      savedLaunchSettings,
      currentOwnedProcessId,
    });

  const [scrollTrigger, setScrollTrigger] = useState(0);
  const composerFullPaneControlsRef = useRef<FullPaneComposerControls | null>(
    null,
  );
  const handleFollowCurrent = useCallback(() => {
    composerFullPaneControlsRef.current?.restore();
  }, []);
  const handleFullPaneControlsReady = useCallback(
    (controls: FullPaneComposerControls | null) => {
      composerFullPaneControlsRef.current = controls;
    },
    [],
  );
  const draftControlsRef = useRef<DraftControls | null>(null);
  const earlyComposerTyping = useEarlyComposerTyping(draftControlsRef);
  const { flushEarlyComposerTyping } = earlyComposerTyping;
  const quoting = useTranscriptQuoting(draftControlsRef);
  const { insertQuotedSelection } = quoting;
  const submissionMemory = useComposerSubmissionMemory();
  const { lastComposerSubmissionRef, lastSentComposerSubmissionRef } =
    submissionMemory;
  // Copies of a router-pinned session inherit its account; successors that
  // start a fresh session (handoff, title helper) or call the provider
  // directly (fork with summary) cannot yet.
  const routedSession = Boolean(session?.routerBinding);
  const btwAsides = useBtwAsides({
    basePath,
    projectId,
    sessionId,
    actualSessionId,
    locationSearch: location.search,
    sourceRuntime,
    effectiveProvider,
    isWideScreen: isWideScreen && !rightPane.expanded && !projectAppShown,
    permissionMode,
    liveModel: effectiveModelConfig?.model,
    sessionModel: session?.model,
    sessionExecutor: session?.executor,
    parentSessionId: isBtwAsideSession({
      parentSessionId: session?.parentSessionId,
      parentSessionKind: session?.parentSessionKind,
      title: session?.customTitle ?? session?.title,
      fullTitle: session?.fullTitle,
    })
      ? session?.parentSessionId
      : undefined,
    showToast,
    onNavigateToParentAside: navigate,
  });
  const {
    btwSidePaneCollapsed,
    focusedBtwAside,
    mainComposerForAside,
    resetBtwAsides,
    setAsideDraft,
    setBtwSidePaneCollapsed,
    supportsBtwAsides,
    wantBtwSplitLayout,
  } = btwAsides;
  const beginBeaconSubmission = useComposerBeacon({
    sessionKey: `${sourceRuntime.sourceKey}:${actualSessionId}`,
    active: !isDomLingerParked && !mainComposerForAside,
    controlsRef: draftControlsRef,
    messages,
    isMessageDelivered: live.isMessageDelivered,
  });
  const transcriptComposerFocus = useTranscriptComposerFocus(
    !isDomLingerParked && !mainComposerForAside && !projectAppShown,
    draftControlsRef,
  );
  const questionAsideState = useSessionQuestionAside({
    projectId,
    live,
    sourceRuntime,
    effectiveProvider,
    effectiveModelConfig,
    locationSearch: location.search,
    navigate,
    sendToMain: (text) =>
      handleSendRef.current(text, undefined, { preserveComposer: true }),
  });
  const composerStores = useSessionComposerStores({
    sessionId,
    actualSessionId,
  });
  const composerAttachments = useSessionComposerAttachments({
    projectId,
    sessionId,
    sessionDraftKey,
    draftControlsRef,
    sourceTransport,
    versionInfo,
    versionError,
    project,
    serverSettings,
    mainComposerForAside,
    composerEditAvailabilityStore: composerStores.composerEditAvailabilityStore,
    updatePendingMessage: live.updatePendingMessage,
  });
  const {
    attachments,
    attachmentsRef,
    uploadProgress,
    pendingUploadsRef,
    setComposerAttachments,
    hydrateDraftAttachments,
  } = composerAttachments;

  const updateTranscriptDisplayObjectsForSession =
    useTranscriptDisplayObjectUpdates(updateSession);

  const slashCommandMenu = useSessionSlashCommands({
    live,
    versionInfo,
    effectiveProvider,
    mainComposerForAside,
    supportsBtwAsides,
    syntheticDoneEnabled,
  });
  const { supportsManualCompact, manualCompactBlocked } = slashCommandMenu;

  const providerFeatures = useSessionProviderFeatures(
    effectiveProvider,
    versionInfo,
  );
  const { currentProviderInfo, readOnly, supportsForkFromTurn } =
    providerFeatures;
  const {
    liveThinkingSelection,
    setStoppedSelection,
    getImplicitComposerThinking,
    getResumeSettings,
  } = useSessionComposerThinking({
    sessionKey: `${sourceRuntime.sourceKey}/${sessionId}`,
    live,
    permissionMode,
    savedLaunchSettings,
    liveModelConfig,
    effectiveModelConfig,
    currentProviderInfo,
  });

  // Title generation runs a helper session, which cannot keep a router pin.
  const supportsTitleGeneration = supportsForkFromTurn && !routedSession;
  const forkAfterDisabled =
    status.owner === "external" ||
    processState === "in-turn" ||
    processState === "waiting-input";
  const effortGuard = useSessionEffortGuard({
    projectId,
    live,
    basePath,
    navigate,
    versionInfo,
    serverSettings,
    effectiveProvider,
    effectiveModelConfig,
    currentProviderInfo,
    supportsForkFromTurn,
    forkAfterDisabled,
  });
  const activityRenderItems = useMemo(
    () => getCachedWebTranscriptProjection(messages),
    [messages],
  );
  const workerReply = useWorkerReply({
    sourceKey: clientSummarySourceKey,
    sessionId,
    draftControlsRef,
    suspended: Boolean(mainComposerForAside),
  });
  const forkActions = useSessionForkActions({
    projectId,
    actualSessionId,
    session,
    messages,
    activityRenderItems,
    permissionMode,
    versionInfo,
    basePath,
    navigate,
    draftControlsRef,
    releaseComposer: workerReply.release,
    attachments,
    uploadProgress,
    forkAfterDisabled,
    updateTranscriptDisplayObjectsForSession,
    effectiveProvider,
    effectiveModel,
    effectiveModelConfig,
    currentGoal,
    project,
    getImplicitComposerThinking,
    startNewSessionWithPrefill,
  });
  const deliveryState = useSessionDeliveryState({
    live,
    activityRenderItems,
    versionInfo,
    generallySupportsSteering: providerFeatures.generallySupportsSteering,
  });

  useLiveModelConfigRefresh({
    actualSessionId,
    currentOwnedProcessId,
    setLiveModelConfigSnapshot,
    setStatus,
  });

  const dialogs = useSessionPageDialogs();
  const { setShowRecentSessions, titleRowRef } = dialogs;
  const localMetadata = useSessionLocalMetadata({
    sessionId,
    session,
    initialTitle,
    effectiveModelConfig,
  });
  const { displayTitle, titleTooltip } = localMetadata;

  const projectReclassifyMenu = useProjectReclassifyMenu({
    projectId,
    actualSessionId,
    projects,
    basePath,
    location,
    navigate,
    isDomLingerParked,
    setShowRecentSessions,
  });

  useSessionRouteSync({
    sessionId,
    projectId,
    actualSessionId,
    session,
    location,
    navigate,
    basePath,
    isDomLingerParked,
  });

  // The page is keyed by session, so this runs on mount. It leaves the
  // attachments alone: a hydration from draft controls that arrived in the
  // same commit has already run (docs/tactical/188, item 28).
  useEffect(() => {
    void sessionId;
    resetBtwAsides();
    lastComposerSubmissionRef.current = null;
    lastSentComposerSubmissionRef.current = null;
  }, [
    resetBtwAsides,
    sessionId,
    lastComposerSubmissionRef,
    lastSentComposerSubmissionRef,
  ]);

  const {
    correctionDraft,
    setCorrectionDraft,
    handleCancelCorrection,
    handleCorrectLatestUserMessage: correctLatestMessage,
    handleRecallLastSubmission,
  } = useSessionCorrectionDraft({
    attachmentsRef,
    deferredMessages,
    draftControlsRef,
    isDomLingerParked,
    lastComposerSubmissionRef,
    releaseComposer: workerReply.release,
    sessionId,
    setComposerAttachments,
  });
  // The composer writes something else of the boss's own.
  const composerTaken =
    Boolean(mainComposerForAside) ||
    forkActions.forkSummaryDraft !== null ||
    correctionDraft !== null;
  const workerReplyMode = composerTaken ? null : workerReply.mode;

  // Approval panel collapsed state (separate from message input collapse)
  const [approvalCollapsed, setApprovalCollapsed] = useState(false);
  const { activityAt, sessionUpdatedAt } = useSessionEngagement({
    sessionId,
    live,
    isDomLingerParked,
  });

  const {
    handleSyntheticSessionBoundary,
    closeFocusedBtwAside,
    handleDoneAction,
  } = useSessionBoundaryActions({
    live,
    btwAsides,
    draftControlsRef,
    setLocalIsArchived: localMetadata.setLocalIsArchived,
    setScrollTrigger,
    syntheticDoneEnabled,
  });
  const { fileViewCommandOptions, handleFileViewCommand } =
    useSessionFileViewCommand({
      projectId: sessionFilesProjectId(projectId, session?.worktreePath),
      actualSessionId,
      basePath,
      sourceTransport,
      activityRenderItems,
      draftControlsRef,
      quoteFromTranscript: quoting.quoteFromTranscript,
    });

  const { holdBossStart, sendBossStart } = useBossStarts({
    ...composerAttachments,
    creationKey: creationView.creationKey,
    creationPrincipalResolved: creationView.creationPrincipalResolved,
    draft: { sourceKey: clientSummarySourceKey, sessionId },
    projectId,
    transport: sourceTransport,
    t,
    showToast,
    navigate,
    basePath,
  });
  const { handleSend, handleQueue, queueComposerForProject } =
    createSessionComposerSend({
      ...live,
      ...creationView,
      ...composerAttachments,
      ...slashCommandMenu,
      ...submissionMemory,
      projectId,
      sessionId,
      t,
      showToast,
      basePath,
      sourceRuntime,
      sourceSummary,
      sourceTransport,
      versionInfo,
      syntheticDoneEnabled,
      navigate,
      // The mode a stopped session resumes with, not the browser's own.
      permissionMode,
      goalDetails,
      effectiveProvider,
      setScrollTrigger,
      draftControlsRef,
      routedSession,
      supportsBtwAsides,
      beginBeaconSubmission,
      correctionDraft,
      setCorrectionDraft,
      getImplicitComposerThinking,
      getResumeSettings,
      setShowHandoffModal: dialogs.setShowHandoffModal,
      handleSyntheticSessionBoundary,
      clearQuoteAnchors: quoting.clearQuoteAnchors,
      sendBossStart,
      handleFileViewCommand,
      // Declared below; each wrapper calls this render's callback when a
      // send runs.
      handleCustomCommand: (command, argument) =>
        handleCustomCommand(command, argument),
      handleLocalTitleCommand: (title) =>
        titleEditing.handleLocalTitleCommand(title),
    });
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  const handleSessionViewerCommentSend = useCallback(
    (text: string) =>
      handleSendRef.current(text, undefined, { preserveComposer: true }),
    [],
  );

  const { bangCommandHandlers, composerBangSupport } = useSessionBangCommands({
    projectId,
    sessionId,
    session,
    messages,
    updateTranscriptDisplayObjectsForSession,
    setScrollTrigger,
    handleSendRef,
    draftControlsRef,
  });

  const { composerTurnRecall, recordCommandRecall, scrollToTurnRequest } =
    useSessionTranscriptJumps({
      ...earlyComposerTyping,
      sessionId,
      actualSessionId,
      messages,
      location,
      navigate,
      loading,
      loadingOlder: live.loadingOlder,
      isDomLingerParked,
      pagination: live.pagination,
      loadOlderMessages: live.loadOlderMessages,
      navState,
      initialStatus,
      initialTitle,
      initialModel,
      initialProvider,
    });

  const semanticComposerActions = useSemanticComposerActions({
    clientSummarySourceKey,
    sessionId,
    handleSendRef,
    handleQueue,
  });

  const handleProjectQueue = (
    text: string,
    metadata?: MessageSubmissionMetadata,
  ) => queueComposerForProject(text, "existing-session", metadata);

  const handleProjectQueueNewSession = (
    text: string,
    metadata?: MessageSubmissionMetadata,
    target?: ChosenNewSessionQueueTarget,
  ) => queueComposerForProject(text, "new-session", metadata, target);

  const projectQueueNewSessionTarget: NewSessionQueueTarget = {
    projectId,
    provider: effectiveProvider,
    model: session?.model ?? getModelSetting(),
  };

  const queuedMessageActions = useSessionQueuedMessageActions({
    projectId,
    sessionId,
    projectQueues,
    projectQueueItemsForProject,
    deferredMessages,
    setDeferredMessages,
    setStatus,
    setProcessState,
    setPermissionMode,
    removeUnconfirmedSelfSend: live.removeUnconfirmedSelfSend,
    draftControlsRef,
    attachmentsRef,
    pendingUploadsRef,
    lastComposerSubmissionRef,
    lastSentComposerSubmissionRef,
    setComposerAttachments,
    setCorrectionDraft,
    releaseComposer: workerReply.release,
  });

  const modelChanges = useSessionModelChanges({
    live,
    currentOwnedProcessId,
    setLiveModelConfigSnapshot,
    guardEffortChange: effortGuard.guardEffortChange,
    liveThinkingSelection,
    setStoppedSelection,
  });

  const reconcilePendingSendDraftRef = useSentDraftReconciliation({
    live,
    draftControlsRef,
  });
  const {
    handleFocusedBtwSend,
    flushPendingMotherComposerTransfer,
    transferBtwTurnToMotherComposer,
  } = useBtwComposerExchange({
    btwAsides,
    closeFocusedBtwAside,
    draftControlsRef,
    handleSendRef,
    syntheticDoneEnabled,
  });
  const initializeDraftControls = useCallback(
    (controls: DraftControls) => {
      draftControlsRef.current = controls;
      flushEarlyComposerTyping(controls);
      flushPendingMotherComposerTransfer(controls);
      void hydrateDraftAttachments(controls);
      // History may already have loaded before the composer mounted.
      reconcilePendingSendDraftRef.current();
    },
    [
      flushEarlyComposerTyping,
      flushPendingMotherComposerTransfer,
      hydrateDraftAttachments,
      reconcilePendingSendDraftRef,
    ],
  );

  const {
    contextValue: sessionRewindContextValue,
    handleRewindCommand,
    clearloopControls,
    cancelClearloop: handleCancelClearloop,
  } = useSessionRewindControls({
    projectId,
    sessionId: actualSessionId,
    messages,
    supportsRewind: slashCommandMenu.supportsRewind,
    provider: effectiveProvider,
    model: session?.model,
    refreshTranscriptTail: live.refreshTranscriptTail,
    draftControlsRef,
    recordCommandRecall,
    createDirectTurnFork: forkActions.createDirectTurnFork,
  });
  const {
    handleCompactSession,
    handleCustomCommand,
    handleToolbarSlashCommand,
  } = useSessionCommands({
    live,
    permissionMode,
    supportsManualCompact,
    manualCompactBlocked,
    syntheticDoneEnabled,
    attachmentsRef,
    pendingUploadsRef,
    draftControlsRef,
    setShowModelSwitchModal: dialogs.setShowModelSwitchModal,
    startBtwAside: btwAsides.startBtwAside,
    closeFocusedBtwAside,
    handleSyntheticSessionBoundary,
    handleRewindCommand,
  });

  const liveBadgeModel = effectiveModelConfig?.model ?? effectiveModel;
  const queuedEffortContext = useQueuedEffortContext(
    currentProviderInfo?.models,
    effectiveModelConfig?.requestedModel ?? liveBadgeModel,
    getImplicitComposerThinking(),
    effectiveProvider,
  );

  const handleAbort = (source: "esc" | "button") =>
    stopOwnedSessionProcess(source, sessionId, live);

  const inputResponses = useSessionInputResponses({
    sessionId,
    live,
    permissionMode,
  });
  const attachmentUploads = useSessionAttachmentUploads({
    projectId,
    sessionId,
    session,
    project,
    attachmentQuality: composerAttachments.attachmentQuality,
    currentProviderInfo,
    effectiveModel,
    effectiveModelConfig,
    historyScope,
    isDomLingerParked,
    onDraftControlsReady: initializeDraftControls,
    uploadFiles: composerAttachments.uploadFiles,
  });

  const {
    pendingToolCall,
    hasPendingToolCalls,
    pendingElsewhereDismissed,
    handleDismissPendingElsewhereWarning,
    handleRestorePendingElsewhereWarning,
  } = usePendingElsewhereWarning({
    live,
    clientSummarySourceKey,
    sessionActivityUi: deliveryState.sessionActivityUi,
  });

  // Update browser tab title
  useDocumentTitle(
    project?.name,
    project?.codeName,
    displayTitle,
    !isDomLingerParked,
  );

  const titleEditing = useSessionTitleEditing({
    projectId,
    sessionId,
    displayTitle,
    customTitle: session?.customTitle,
    condensedHeader,
    titleRowRef,
    setShowRecentSessions,
    supportsTitleGeneration,
    routedSession,
    generatedTitleLength,
    draftControlsRef,
    setLocalCustomTitle: localMetadata.setLocalCustomTitle,
    isDomLingerParked,
  });

  const headerActions = useSessionHeaderActions({
    ...localMetadata,
    sessionId,
    projectId,
    actualSessionId,
    session,
    status,
    setStatus,
    isDomLingerParked,
    loading,
    draftControlsRef,
    publicShareManagementAvailable: publicShare.publicShareManagementAvailable,
  });

  // Any other failed read must not remove navigation, the transcript or the
  // draft; the transcript pane shows it, including on cold entry.
  if (error && actualSessionId && isSessionNotFoundError(error)) {
    return (
      <SessionNotFound
        actualSessionId={actualSessionId}
        projectId={projectId}
        basePath={basePath}
        navigate={navigate}
      />
    );
  }

  return (
    <SessionPageProviders
      clientSummarySourceKey={clientSummarySourceKey}
      projectId={projectId}
      sessionId={sessionId}
      live={live}
      navState={navState}
      locationKey={location.key}
      composerDraftSignal={composerStores.composerDraftSignal}
      draftControlsRef={draftControlsRef}
      handleSendRef={handleSendRef}
      insertQuotedSelection={insertQuotedSelection}
      startWorkerReply={composerTaken ? null : workerReply.start}
    >
      <MainContent
        isWideScreen={isWideScreen}
        innerClassName={`${styles.workspace} ${rightPane.expanded || projectAppShown ? styles.rightPane : ""}`}
      >
        <FileDropZone
          className={styles.sessionColumn}
          enabled={
            !!projectId &&
            !!sessionId &&
            !isDomLingerParked &&
            !mainComposerForAside &&
            !workerReplyMode &&
            !isSessionCreationPending(session?.creation)
          }
          onFiles={attachmentUploads.handleAttach}
          ownerKey={creationView.creationKey}
        >
          <SessionHeader
            {...dialogs}
            {...headerActions}
            {...localMetadata}
            {...projectApp}
            {...projectReclassifyMenu}
            {...publicShare}
            {...titleEditing}
            actualSessionId={actualSessionId}
            timedAccess={timedAccess}
            basePath={basePath}
            canStopOwnedProcess={deliveryState.canStopOwnedProcess}
            clearloopControls={clearloopControls}
            cloneSession={forkActions.cloneSession}
            condensedHeader={condensedHeader}
            currentGoal={currentGoal}
            currentProviderInfo={currentProviderInfo}
            draftControlsRef={draftControlsRef}
            effectiveModelConfig={effectiveModelConfig}
            effectiveProvider={effectiveProvider}
            forkAfterDisabled={forkAfterDisabled}
            generatedTitleEnabled={generatedTitleEnabled}
            goalDetails={goalDetails}
            handleCompactSession={handleCompactSession}
            handleRestorePendingElsewhereWarning={
              handleRestorePendingElsewhereWarning
            }
            handleSend={handleSend}
            hasPendingToolCalls={hasPendingToolCalls}
            headerLayout={headerLayout}
            headerRef={headerRef}
            hideHeaderSecondary={hideHeaderSecondary}
            isDomLingerParked={isDomLingerParked}
            isWideScreen={isWideScreen}
            liveBadgeModel={liveBadgeModel}
            loading={loading}
            manualCompactBlocked={manualCompactBlocked}
            messages={messages}
            navigate={navigate}
            openSidebar={openSidebar}
            pendingElsewhereDismissed={pendingElsewhereDismissed}
            project={project}
            projectAppEnabled={sidePane.projectAppEnabled}
            projectCodeNamesEnabled={projectCodeNamesEnabled}
            projectId={projectId}
            rightPane={rightPane}
            routedSession={routedSession}
            session={session}
            sessionId={sessionId}
            status={status}
            supportsForkFromTurn={supportsForkFromTurn}
            supportsManualCompact={supportsManualCompact}
            supportsProjectSettings={supportsProjectSettings}
            supportsTitleGeneration={supportsTitleGeneration}
            versionInfo={versionInfo}
          />

          <SessionPageModals
            {...dialogs}
            {...effortGuard}
            {...providerFeatures}
            draftControlsRef={draftControlsRef}
            actualSessionId={actualSessionId}
            basePath={basePath}
            creationPrincipal={creationView.creationPrincipal}
            creationPrincipalResolved={creationView.creationPrincipalResolved}
            effectiveProvider={effectiveProvider}
            handleModelChanged={modelChanges.handleModelChanged}
            isDomLingerParked={isDomLingerParked}
            lastStreamActivityAt={live.lastStreamActivityAt}
            liveBadgeModel={liveBadgeModel}
            navigate={navigate}
            permissionMode={permissionMode}
            processState={processState}
            project={project}
            projectId={projectId}
            projects={projects}
            providerRuntimeStatus={providerRuntimeStatus}
            routedSession={routedSession}
            savedLaunchSettings={savedLaunchSettings}
            session={session}
            sessionLiveness={sessionLiveness}
            sessionUpdatesConnected={sessionUpdatesConnected}
            setStatus={setStatus}
            status={status}
            supportsProjectSettings={supportsProjectSettings}
            titleTooltip={titleTooltip}
            updateSession={updateSession}
            versionInfo={versionInfo}
          />

          <ExternalSessionWarning status={status} readOnly={readOnly} />

          {hasPendingToolCalls &&
            pendingToolCall &&
            !pendingElsewhereDismissed && (
              <PendingToolWarning
                toolName={pendingToolCall.toolName}
                toolInput={pendingToolCall.toolInput}
                pendingSinceMs={
                  sessionUpdatedAt ? Date.parse(sessionUpdatedAt) : null
                }
                onDismiss={handleDismissPendingElsewhereWarning}
              />
            )}

          <div
            {...sessionSplitAppearance(
              wantBtwSplitLayout,
              btwSidePaneCollapsed,
            )}
            data-access-panel={timedAccess.panelOpen || undefined}
          >
            <TimedAccessPanel access={timedAccess} />
            <SessionTranscriptPane
              projectId={projectId}
              sessionId={sessionId}
              project={project}
              live={live}
              clientSummarySourceKey={clientSummarySourceKey}
              sourceTransport={sourceTransport}
              locationSearch={location.search}
              isDomLingerParked={isDomLingerParked}
              isWideScreen={isWideScreen}
              effectiveProvider={effectiveProvider}
              effectiveModelConfig={effectiveModelConfig}
              liveBadgeModel={liveBadgeModel}
              readOnly={readOnly}
              routedSession={routedSession}
              supportsForkFromTurn={supportsForkFromTurn}
              steersRegularQueued={providerFeatures.steersRegularQueued}
              forkAfterDisabled={forkAfterDisabled}
              sessionActivityUi={deliveryState.sessionActivityUi}
              clientTailActive={clientTailActive}
              trimClientFromUserMessage={trimClientFromUserMessage}
              sessionLoadingProgressEnabled={sessionLoadingProgressEnabled}
              sessionLoadingProgressDetailsVisible={
                sessionLoadingProgressDetailsVisible
              }
              progressiveRenderPauseSignal={progressiveRenderPauseSignal}
              sessionScrollBehaviorMode={sessionScrollBehaviorMode}
              scrollTrigger={scrollTrigger}
              scrollToTurnRequest={scrollToTurnRequest}
              handleFollowCurrent={handleFollowCurrent}
              btwAsides={btwAsides}
              forkActions={forkActions}
              queuedMessageActions={queuedMessageActions}
              composerStores={composerStores}
              quoting={quoting}
              projectApp={projectApp}
              sidePane={sidePane}
              projectQueues={projectQueues}
              inlineProjectQueueMessages={inlineProjectQueueMessages}
              queuedEffortContext={queuedEffortContext}
              bangCommandHandlers={bangCommandHandlers}
              sessionRewindContextValue={sessionRewindContextValue}
              handleCancelClearloop={handleCancelClearloop}
              correctLatestMessage={correctLatestMessage}
              transferBtwTurnToMotherComposer={transferBtwTurnToMotherComposer}
              startNewSessionFromSelection={startNewSessionFromSelection}
              handleSessionViewerCommentSend={handleSessionViewerCommentSend}
              transcriptComposerFocus={transcriptComposerFocus}
            />
            <div
              className={styles.viewerLayer}
              data-session-viewer-layer
              data-session-read-exclude
              ref={sidePane.setViewerLayerTarget}
            />
            {btwAsides.showBtwSidePane && focusedBtwAside && (
              <BtwAsidePane
                aside={focusedBtwAside}
                draft={btwAsides.asideDraft}
                composerRef={btwAsides.asideComposerRef}
                onDraftChange={setAsideDraft}
                onSendFollowup={(text) => handleFocusedBtwSend(text, "pane")}
                onHide={() => setBtwSidePaneCollapsed(true)}
                onDone={() => handleCustomCommand("done", "")}
                onStop={() =>
                  void btwAsides.handleStopBtwAside(focusedBtwAside.id)
                }
                onTransferToComposer={transferBtwTurnToMotherComposer}
              />
            )}
            {wantBtwSplitLayout && btwSidePaneCollapsed && (
              <ButtonBase
                className={`${chromeBtwAsidePaneStyles["session-btw-pane-handle"]}`}
                data-session-btw-pane-handle
                onClick={() => setBtwSidePaneCollapsed(false)}
                title="Maximize /btw aside pane"
                aria-label="Maximize /btw aside pane"
              >
                /btw
              </ButtonBase>
            )}

            <SessionComposerFooter
              {...attachmentUploads}
              {...btwAsides}
              {...composerAttachments}
              {...creationView}
              {...deliveryState}
              {...forkActions}
              {...inputResponses}
              {...modelChanges}
              {...providerFeatures}
              {...questionAsideState}
              {...semanticComposerActions}
              {...slashCommandMenu}
              activityAt={activityAt}
              activityRenderItems={activityRenderItems}
              actualSessionId={actualSessionId}
              approvalCollapsed={approvalCollapsed}
              workerReply={workerReplyMode}
              basePath={basePath}
              codexPermissionModeChangePending={
                codexPermissionModeChangePending
              }
              composerBangSupport={composerBangSupport}
              composerTurnRecall={composerTurnRecall}
              correctionDraft={correctionDraft}
              dismissPromptSuggestion={live.dismissPromptSuggestion}
              draftControlsRef={draftControlsRef}
              effectiveModelConfig={effectiveModelConfig}
              effectiveProvider={effectiveProvider}
              fileViewCommandOptions={fileViewCommandOptions}
              handleAbort={handleAbort}
              handleCancelCorrection={handleCancelCorrection}
              handleCancelLatestDeferred={
                queuedMessageActions.handleCancelLatestDeferred
              }
              handleComposerDraftTextChange={
                composerStores.handleComposerDraftTextChange
              }
              handleCustomCommand={handleCustomCommand}
              handleDoneAction={handleDoneAction}
              handleFocusedBtwSend={handleFocusedBtwSend}
              handleFullPaneControlsReady={handleFullPaneControlsReady}
              handleProjectQueue={handleProjectQueue}
              handleProjectQueueNewSession={handleProjectQueueNewSession}
              holdBossStart={holdBossStart}
              handleRecallLastSubmission={handleRecallLastSubmission}
              handleToolbarSlashCommand={handleToolbarSlashCommand}
              liveBadgeModel={liveBadgeModel}
              liveThinkingSelection={liveThinkingSelection}
              navigate={navigate}
              pendingInputRequest={pendingInputRequest}
              permissionMode={permissionMode}
              processState={processState}
              project={project}
              projectId={projectId}
              projectQueueNewSessionTarget={projectQueueNewSessionTarget}
              promptSuggestion={live.promptSuggestion}
              providerRuntimeStatus={providerRuntimeStatus}
              session={session}
              sessionDraftKey={sessionDraftKey}
              sessionDraftReference={sessionDraftReference}
              sessionId={sessionId}
              sessionLiveness={sessionLiveness}
              sessionUpdatesConnected={sessionUpdatesConnected}
              sessionUpdatesResubscribing={live.sessionUpdatesResubscribing}
              setApprovalCollapsed={setApprovalCollapsed}
              setPermissionMode={setPermissionMode}
              setProjectAppVoice={projectApp.setProjectAppVoice}
              showProjectQueueAction={showProjectQueueAction}
              sourceTransport={sourceTransport}
              speechVocabulary={speechVocabulary}
              status={status}
              syntheticDoneEnabled={syntheticDoneEnabled}
              transcriptPositionStore={composerStores.transcriptPositionStore}
              transferBtwTurnToMotherComposer={transferBtwTurnToMotherComposer}
            />
          </div>
        </FileDropZone>
        <SessionPageRightPane
          app={projectApp}
          sidePane={sidePane}
          isWideScreen={isWideScreen}
          projectId={projectId}
          project={project}
          insertQuotedSelection={insertQuotedSelection}
        />
      </MainContent>
    </SessionPageProviders>
  );
}
