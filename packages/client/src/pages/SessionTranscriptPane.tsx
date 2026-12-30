import {
  type ProviderName,
  thinkingOptionToConfig,
} from "@yep-anywhere/shared";
import { type ComponentProps, lazy, Suspense } from "react";
import type { useQueuedEffortContext } from "../components/QueuedEffortBadge";
import { LastSessionFile } from "../components/LastSessionFile";
import { SessionCreationNotice } from "../components/SessionCreationNotice";
import {
  SessionViewerProvider,
  SessionViewerTranscriptGate,
} from "../components/SessionManagedViewer";
import { SessionRouteModuleFallback } from "../components/SessionRouteModuleFallback";
import { SessionLivenessProvider } from "../contexts/SessionLivenessContext";
import { SessionMetadataProvider } from "../contexts/SessionMetadataContext";
import { SessionRewindProvider } from "../contexts/SessionRewindContext";
import { SubagentLaunchProvider } from "../contexts/SubagentLaunchContext";
import type { useBtwAsides } from "../hooks/useBtwAsides";
import { getThinkingSetting } from "../hooks/useModelSettings";
import type { useProjectQueues } from "../hooks/useProjectQueues";
import type { useProject } from "../hooks/useProjects";
import type { useSession } from "../hooks/useSession";
import type { useSessionBangCommands } from "../hooks/useSessionBangCommands";
import type { useSessionComposerStores } from "../hooks/useSessionComposerStores";
import type { useSessionCorrectionDraft } from "../hooks/useSessionCorrectionDraft";
import type { useSessionForkActions } from "../hooks/useSessionForkActions";
import type { useSessionPerformanceSettings } from "../hooks/useSessionPerformanceSettings";
import type {
  useSessionProjectAppState,
  SessionSidePane,
} from "../hooks/useSessionProjectApp";
import type { useSessionProjectQueueItems } from "../hooks/useSessionProjectQueueItems";
import type { useSessionQueuedMessageActions } from "../hooks/useSessionQueuedMessageActions";
import type { SessionRewindControls } from "../hooks/useSessionRewindControls";
import type { useSessionTranscriptJumps } from "../hooks/useSessionTranscriptJumps";
import type { useTranscriptComposerFocus } from "../hooks/useTranscriptComposerFocus";
import type { useTranscriptQuoting } from "../hooks/useTranscriptQuoting";
import { useI18n } from "../i18n";
import pageStyles from "../layouts/PageLayout.module.css";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import { isEffortLevel } from "../lib/effortLevels";
import type { SessionActivityUiState } from "../lib/sessionActivityUi";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import { loadMessageListModule } from "../lib/sessionRouteModules";
import { parseThinkingConfig } from "../lib/sourceControlNavigationState";
import type { SourceTransport } from "../lib/transport/types";
import { getSessionLoadingProgressText } from "./SessionLoadingProgress";
import styles from "./SessionPage.module.css";

const LazyMessageList = lazy(() =>
  loadMessageListModule().then(({ MessageList }) => ({
    default: MessageList,
  })),
);
function MessageList(props: ComponentProps<typeof LazyMessageList>) {
  return (
    <SessionViewerTranscriptGate>
      <Suspense
        fallback={<SessionRouteModuleFallback label="sessionLoading" />}
      >
        <LazyMessageList {...props} />
      </Suspense>
    </SessionViewerTranscriptGate>
  );
}

/** Model settings a source review started from this transcript begins with. */
function sourceReviewModelSettingsFor(
  effectiveModelConfig: SessionModelConfig | null,
) {
  const liveSourceReviewThinking = parseThinkingConfig(
    effectiveModelConfig?.thinking,
  );
  return liveSourceReviewThinking
    ? {
        thinking: liveSourceReviewThinking,
        effort: isEffortLevel(effectiveModelConfig?.effort)
          ? effectiveModelConfig.effort
          : undefined,
      }
    : thinkingOptionToConfig(getThinkingSetting());
}

export interface SessionTranscriptPaneProps {
  projectId: string;
  sessionId: string;
  project: ReturnType<typeof useProject>["project"];
  live: ReturnType<typeof useSession>;
  clientSummarySourceKey: ClientSummarySourceKey;
  sourceTransport: SourceTransport;
  locationSearch: string;
  isDomLingerParked: boolean;
  isWideScreen: boolean;
  effectiveProvider: ProviderName | undefined;
  effectiveModelConfig: SessionModelConfig | null;
  liveBadgeModel: string | undefined;
  readOnly: boolean;
  routedSession: boolean;
  supportsForkFromTurn: boolean;
  /** Regular queued messages offer Steer, not only patient ones. */
  steersRegularQueued: boolean;
  forkAfterDisabled: boolean;
  sessionActivityUi: SessionActivityUiState;
  // Loading, tail and scroll
  clientTailActive: boolean;
  trimClientFromUserMessage: (messageId: string) => void;
  sessionLoadingProgressEnabled: boolean;
  sessionLoadingProgressDetailsVisible: boolean;
  progressiveRenderPauseSignal:
    | { readonly current: boolean; readonly activationVersion?: number }
    | undefined;
  sessionScrollBehaviorMode: ReturnType<
    typeof useSessionPerformanceSettings
  >["sessionScrollBehaviorMode"];
  scrollTrigger: number;
  scrollToTurnRequest: ReturnType<
    typeof useSessionTranscriptJumps
  >["scrollToTurnRequest"];
  handleFollowCurrent: () => void;
  // Feature hooks whose actions the transcript rows offer
  btwAsides: ReturnType<typeof useBtwAsides>;
  forkActions: ReturnType<typeof useSessionForkActions>;
  queuedMessageActions: ReturnType<typeof useSessionQueuedMessageActions>;
  composerStores: ReturnType<typeof useSessionComposerStores>;
  quoting: ReturnType<typeof useTranscriptQuoting>;
  projectApp: ReturnType<typeof useSessionProjectAppState>;
  sidePane: SessionSidePane;
  projectQueues: ReturnType<typeof useProjectQueues>;
  inlineProjectQueueMessages: ReturnType<
    typeof useSessionProjectQueueItems
  >["inlineProjectQueueMessages"];
  queuedEffortContext: ReturnType<typeof useQueuedEffortContext>;
  bangCommandHandlers: ReturnType<
    typeof useSessionBangCommands
  >["bangCommandHandlers"];
  sessionRewindContextValue: SessionRewindControls["contextValue"];
  handleCancelClearloop: SessionRewindControls["cancelClearloop"];
  correctLatestMessage: ReturnType<
    typeof useSessionCorrectionDraft
  >["handleCorrectLatestUserMessage"];
  transferBtwTurnToMotherComposer: (text: string) => void;
  startNewSessionFromSelection: (prefill: string) => void;
  handleSessionViewerCommentSend: (text: string) => Promise<boolean>;
  transcriptComposerFocus: ReturnType<typeof useTranscriptComposerFocus>;
}

/**
 * The session page's transcript pane: the creation notice, a failed read,
 * the loading state, and the message list inside the contexts its rows read.
 */
export function SessionTranscriptPane({
  projectId,
  sessionId,
  project,
  live,
  clientSummarySourceKey,
  sourceTransport,
  locationSearch,
  isDomLingerParked,
  isWideScreen,
  effectiveProvider,
  effectiveModelConfig,
  liveBadgeModel,
  readOnly,
  routedSession,
  supportsForkFromTurn,
  steersRegularQueued,
  forkAfterDisabled,
  sessionActivityUi,
  clientTailActive,
  trimClientFromUserMessage,
  sessionLoadingProgressEnabled,
  sessionLoadingProgressDetailsVisible,
  progressiveRenderPauseSignal,
  sessionScrollBehaviorMode,
  scrollTrigger,
  scrollToTurnRequest,
  handleFollowCurrent,
  btwAsides,
  forkActions,
  queuedMessageActions,
  composerStores,
  quoting,
  projectApp: { setProjectAppOpen },
  sidePane: { rightPane, rightPaneTarget, viewerLayerTarget },
  projectQueues,
  inlineProjectQueueMessages,
  queuedEffortContext,
  bangCommandHandlers,
  sessionRewindContextValue,
  handleCancelClearloop,
  correctLatestMessage,
  transferBtwTurnToMotherComposer,
  startNewSessionFromSelection,
  handleSessionViewerCommentSend,
  transcriptComposerFocus,
}: SessionTranscriptPaneProps) {
  const { t } = useI18n();
  const {
    session,
    messages,
    toolUseToAgent,
    status,
    processState,
    sessionLiveness,
    sessionUpdatesConnected,
    actualSessionId,
    loading,
    error,
    pagination,
  } = live;
  const { insertQuotedSelection } = quoting;
  // Suppress current-turn orphan markers while owned process state says the
  // turn is active. Completed assistant text only settles stale fallback
  // evidence, such as old pending tool rows after the process goes idle.
  const activeToolApproval = sessionActivityUi.shouldSuppressCurrentTurnOrphans;
  // One route of one session: a changed tail query is a different view.
  const transcriptViewKey = `${clientSummarySourceKey}:${projectId}:${sessionId}:${locationSearch}`;
  const sessionLoadingProgressText =
    sessionLoadingProgressEnabled && sessionLoadingProgressDetailsVisible
      ? getSessionLoadingProgressText(live.sessionLoadProgress, t)
      : null;
  const sourceReviewModelSettings =
    sourceReviewModelSettingsFor(effectiveModelConfig);

  return (
    <main
      className={`${styles.messages} ${styles["session-messages"]}`}
      data-session-messages
      tabIndex={-1}
      data-session-read-scope={sessionId}
      {...transcriptComposerFocus}
    >
      <SessionCreationNotice
        creation={session?.creation}
        prompt={session?.initialPrompt}
        onRefresh={live.refreshSessionMetadata}
        onStartFresh={startNewSessionFromSelection}
        paused={isDomLingerParked}
        transportStatus={sourceTransport.status}
      />
      {error && (
        <div role="status">
          {t("sessionErrorPrefix")} {error.message}
        </div>
      )}
      {loading ? (
        <div className={pageStyles.loading} data-loading>
          <div>{t("sessionLoading")}</div>
          {sessionLoadingProgressText && (
            <div className={pageStyles.loadingDetail} data-loading-detail>
              {sessionLoadingProgressText}
            </div>
          )}
        </div>
      ) : (
        <SessionMetadataProvider
          projectId={projectId}
          projectPath={project?.path ?? null}
          worktreePath={session?.worktreePath}
          sessionId={sessionId}
          provider={effectiveProvider}
          model={effectiveModelConfig?.requestedModel ?? liveBadgeModel}
          thinking={sourceReviewModelSettings.thinking}
          effort={sourceReviewModelSettings.effort}
        >
          <SubagentLaunchProvider
            providerChildren={session?.providerChildren}
            transcript={{ messages, childIdByCall: toolUseToAgent }}
            ownership={status}
            streamConnected={sessionUpdatesConnected}
            processState={processState}
            sessionLiveness={sessionLiveness}
          >
            <SessionRewindProvider value={sessionRewindContextValue}>
              <SessionViewerProvider
                sessionId={actualSessionId}
                inactive={isDomLingerParked}
                onSendComment={handleSessionViewerCommentSend}
                onOpenApp={
                  rightPane.enabled
                    ? (url) => {
                        setProjectAppOpen(false);
                        return rightPane.select(url);
                      }
                    : undefined
                }
                onAnnounceApp={rightPane.announce}
                appConfig={rightPane.config}
                rightPaneTarget={rightPaneTarget}
                rightPaneWide={isWideScreen}
              >
                <LastSessionFile
                  sessionId={actualSessionId}
                  target={viewerLayerTarget}
                  inactive={isDomLingerParked}
                  quoteReply={quoting.quoteFromTranscript}
                />
                <SessionLivenessProvider value={sessionLiveness}>
                  <MessageList
                    messages={messages}
                    transcriptDisplayObjects={session?.transcriptDisplayObjects}
                    messageHydration={live.messageHydration}
                    provider={effectiveProvider}
                    isProcessing={sessionActivityUi.showProcessingIndicator}
                    isCompacting={live.isCompacting}
                    scrollTrigger={scrollTrigger}
                    scrollToTurnRequest={scrollToTurnRequest}
                    pendingMessages={live.pendingMessages}
                    deferredMessages={live.deferredMessages}
                    queuedEffortContext={queuedEffortContext}
                    projectQueueMessages={inlineProjectQueueMessages}
                    projectQueueDispatchPaused={
                      projectQueues.dispatchState.status === "paused"
                    }
                    projectQueueDispatchMutating={
                      projectQueues.mutatingDispatchState
                    }
                    btwAsides={btwAsides.historyBtwAsides}
                    onFocusBtwAside={btwAsides.setFocusedBtwAsideId}
                    onDoneBtwAside={btwAsides.handleDoneBtwAside}
                    onStopBtwAside={btwAsides.handleStopBtwAsideFromTranscript}
                    onToggleBtwAsideExpanded={btwAsides.toggleBtwAsideExpanded}
                    onTransferBtwAsideTurn={transferBtwTurnToMotherComposer}
                    onQuoteSelection={
                      readOnly ? undefined : insertQuotedSelection
                    }
                    quoteTextBlockRef={quoting.quoteTextBlockRef}
                    onStartNewSessionFromSelection={
                      startNewSessionFromSelection
                    }
                    composerDraftSignal={composerStores.composerDraftSignal}
                    composerEditAvailabilityStore={
                      composerStores.composerEditAvailabilityStore
                    }
                    quoteClearSignal={quoting.quoteClearSignal}
                    onCancelDeferred={queuedMessageActions.handleCancelDeferred}
                    onCancelClearloop={handleCancelClearloop}
                    onEditDeferred={queuedMessageActions.handleEditDeferred}
                    onCancelUnconfirmedUserMessage={
                      queuedMessageActions.handleCancelUnconfirmedUserMessage
                    }
                    onSteerDeferred={queuedMessageActions.handleSteerDeferred}
                    steersRegularQueued={steersRegularQueued}
                    onDeliverDeferredWithoutCompaction={
                      queuedMessageActions.handleDeliverDeferredWithoutCompaction
                    }
                    onResumeRecoveredDeferred={
                      queuedMessageActions.handleResumeRecoveredDeferred
                    }
                    onSteerRecoveredDeferred={
                      queuedMessageActions.handleSteerRecoveredDeferred
                    }
                    onDeleteRecoveredDeferred={
                      queuedMessageActions.handleDeleteRecoveredDeferred
                    }
                    onCancelProjectQueueMessage={
                      queuedMessageActions.handleCancelProjectQueueItem
                    }
                    onEditProjectQueueMessage={
                      queuedMessageActions.handleEditProjectQueueItem
                    }
                    onSteerProjectQueueMessage={
                      queuedMessageActions.handleSteerProjectQueueItem
                    }
                    onResumeProjectQueueDispatch={
                      queuedMessageActions.handleResumeProjectQueueDispatch
                    }
                    onCorrectLatestUserMessage={
                      readOnly ? undefined : correctLatestMessage
                    }
                    onTrimBeforeUserMessage={trimClientFromUserMessage}
                    onForkBeforeUserMessage={
                      supportsForkFromTurn
                        ? forkActions.forkBeforeUserMessage
                        : undefined
                    }
                    onForkAfterUserMessage={
                      supportsForkFromTurn
                        ? forkActions.forkAfterUserMessage
                        : undefined
                    }
                    onForkAfterSummaryUserMessage={
                      supportsForkFromTurn && !routedSession
                        ? forkActions.beginForkAfterSummary
                        : undefined
                    }
                    forkAfterUserMessageDisabled={forkAfterDisabled}
                    onCopyUserMessage={forkActions.copyUserMessage}
                    onHandoffFromUserMessage={
                      routedSession
                        ? undefined
                        : forkActions.handoffFromUserMessage
                    }
                    markdownAugments={live.markdownAugments}
                    activeToolApproval={activeToolApproval}
                    hasOlderMessages={pagination?.hasOlderMessages}
                    totalMessageCount={pagination?.totalMessageCount}
                    olderMessagesCursor={
                      pagination?.truncatedBeforeMessageId ?? null
                    }
                    activeWindowTrimRevision={live.activeWindowTrimRevision}
                    loadingOlder={live.loadingOlder}
                    olderLoadContinuationRequired={
                      live.olderLoadContinuationRequired
                    }
                    onLoadOlderMessages={live.loadOlderMessages}
                    onReadOlderSearchPage={live.readOlderSearchPage}
                    clientTailActive={clientTailActive}
                    progressiveRenderEnabled={sessionLoadingProgressEnabled}
                    progressiveRenderStatusVisible={
                      sessionLoadingProgressDetailsVisible
                    }
                    progressiveRenderKey={transcriptViewKey}
                    progressiveRenderPauseSignal={progressiveRenderPauseSignal}
                    conversationViewStateKey={transcriptViewKey}
                    initialScrollSnapshot={live.initialScrollSnapshot}
                    onScrollSnapshotChange={live.updateRouteScrollSnapshot}
                    onFollowingBottomChange={
                      live.updateActiveWindowFollowingBottom
                    }
                    onFollowCurrent={handleFollowCurrent}
                    scrollBehaviorMode={sessionScrollBehaviorMode}
                    getForkSummaryTargetHref={
                      forkActions.getForkSummaryTargetHref
                    }
                    onCancelForkSummary={forkActions.handleCancelForkSummary}
                    onToggleForkSummaryAutoOpen={
                      forkActions.handleToggleForkSummaryAutoOpen
                    }
                    onFollowForkSummary={forkActions.followForkSummary}
                    bangCommandHandlers={bangCommandHandlers}
                    transcriptPositionStore={
                      composerStores.transcriptPositionStore
                    }
                    inert={isDomLingerParked}
                  />
                </SessionLivenessProvider>
              </SessionViewerProvider>
            </SessionRewindProvider>
          </SubagentLaunchProvider>
        </SessionMetadataProvider>
      )}
    </main>
  );
}
