import chromeSessionComposerFooterStyles from "./SessionComposerFooter.module.css";
import { type ComponentProps, lazy, Suspense, useRef } from "react";
import { loadMessageInputModule } from "../lib/sessionRouteModules";
import { SessionRouteModuleFallback } from "./SessionRouteModuleFallback";
import { type TranslationFn, useI18n } from "../i18n";
import { sessionFilesProjectId } from "../contexts/SessionMetadataContext";
import { useMobileComposerReply } from "../contexts/MobileSelectionReplyContext";
import {
  getSessionCreation,
  type PendingCreation,
  pendingSessionCreationPrompt,
  settleSessionCreation,
} from "../lib/sessionCreation";
import {
  type useBossStarts,
  useUnconfirmedBossStart,
} from "../hooks/useBossStarts";
import { SessionCreationRecovery } from "./SessionCreationRecovery";
import styles from "../pages/SessionPage.module.css";
import { usePermissionModeAdvisory } from "../hooks/usePermissionModeAdvisory";
import type { WorkerReplyMode } from "../hooks/useWorkerReply";
import { workerReplyInput } from "./WorkerReplyBanner";
import { BtwAsideStickyCards } from "./BtwAsideStickyCards";
import { ComposerRails } from "./ComposerRails";
import {
  CodexHardwareKeyNotice,
  needsCodexHardwareKey,
} from "./CodexHardwareKeyNotice";
import { MessageInputToolbar } from "./MessageInputToolbar";
import { QuestionAnswerPanel } from "./QuestionAnswerPanel";
import { QuestionAsideCard } from "./QuestionAsideCard";
import { ToolApprovalPanel } from "./ToolApprovalPanel";
import { isSessionCreationPending } from "@yep-anywhere/shared";
import { Banner } from "./ui/Banner";
import { useActivityBusState } from "../hooks/useActivityBusState";
import type { useBtwAsides } from "../hooks/useBtwAsides";
import { useDeveloperMode } from "../hooks/useDeveloperMode";
import { childProcessId } from "../lib/liveProviderChildren";
import type { DraftControls } from "../hooks/useDraftPersistence";
import type { useProject } from "../hooks/useProjects";
import type { useQuestionAside } from "../hooks/useQuestionAside";
import type { useQuestionAsideSetting } from "../hooks/useQuestionAsideSetting";
import type { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import type { useSession } from "../hooks/useSession";
import type { useSessionAttachmentUploads } from "../hooks/useSessionAttachmentUploads";
import type { useSessionBangCommands } from "../hooks/useSessionBangCommands";
import type { useSessionForkActions } from "../hooks/useSessionForkActions";
import type { useSessionQueuedMessageActions } from "../hooks/useSessionQueuedMessageActions";
import type { useSessionSpeechVocabulary } from "../hooks/useSessionSpeechVocabulary";
import type { useSessionThinkingSelection } from "../hooks/useSessionThinkingSelection";
import type { useSessionTranscriptJumps } from "../hooks/useSessionTranscriptJumps";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import type { useProviderRuntimeStatusForSession } from "../lib/clientSummaryStore";
import type { DraftTextChangeMetadata } from "../lib/commentAnchors";
import type { ComposerAttachment } from "../lib/sessionComposerAttachments";
import { getSessionConnectionBarStatus } from "../lib/sessionConnectionBar";
import type { SessionModelConfig } from "../lib/sessionModelConfig";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import type { SourceTransport } from "../lib/transport/types";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";
import type { FullPaneComposerControls, UploadProgress } from "./MessageInput";
import type {
  ChosenNewSessionQueueTarget,
  NewSessionDelivery,
  NewSessionQueueTarget,
} from "./NewSessionQueueOptions";
import type { VoiceInputButtonRef } from "./VoiceInputButton";
import type {
  EffortLevel,
  FileViewLineTarget,
  InputRequest,
  PermissionMode,
  ProviderName,
  SlashCommand,
  ThinkingMode,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { useNavigate } from "react-router-dom";

const LazyMessageInput = lazy(() =>
  loadMessageInputModule().then(({ MessageInput }) => ({
    default: MessageInput,
  })),
);

type MessageInputProps = ComponentProps<typeof LazyMessageInput>;

function MessageInput(props: MessageInputProps) {
  return (
    <Suspense fallback={<SessionRouteModuleFallback label="loading" />}>
      <LazyMessageInput {...props} />
    </Suspense>
  );
}

export interface SessionComposerFooterProps {
  activityAt: string | null;
  activityRenderItems: RenderItem[];
  actualSessionId: ReturnType<typeof useSession>["actualSessionId"];
  allSlashCommands: SlashCommand[];
  approvalCollapsed: boolean;
  attachments: ComposerAttachment[];
  attachmentsRef: RefObject<ComposerAttachment[]>;
  basePath: ReturnType<typeof useRemoteBasePath>;
  beginForkAfterInitialTurn: ReturnType<
    typeof useSessionForkActions
  >["beginForkAfterInitialTurn"];
  btwToolbarMode: ReturnType<typeof useBtwAsides>["btwToolbarMode"];
  canStopOwnedProcess: boolean;
  captureCreationView: () => {
    key: string;
    href: string;
    // biome-ignore lint/suspicious/noExplicitAny: the page infers `any` from `history.state.idx`.
    historyIndex: any;
    activation: number | undefined;
  };
  childSessionParentHref: ReturnType<
    typeof useBtwAsides
  >["childSessionParentHref"];
  codexPermissionModeChangePending: boolean;
  composerBangSupport: ReturnType<
    typeof useSessionBangCommands
  >["composerBangSupport"];
  composerStickyBtwAsides: ReturnType<
    typeof useBtwAsides
  >["composerStickyBtwAsides"];
  composerTurnRecall: ReturnType<
    typeof useSessionTranscriptJumps
  >["composerTurnRecall"];
  correctionDraft: {
    messageId: string;
    originalText: string;
    recalled?: boolean;
  } | null;
  creationKey: string;
  creationRecovery: {
    key: string;
    requestId: string;
    accepted?: boolean;
  } | null;
  dismissPromptSuggestion: ReturnType<
    typeof useSession
  >["dismissPromptSuggestion"];
  draftControlsRef: RefObject<DraftControls | null>;
  effectiveModelConfig: SessionModelConfig | null;
  effectiveProvider: ProviderName | undefined;
  readOnly: boolean;
  fileViewCommandOptions: {
    open: (path: string, line?: FileViewLineTarget) => void;
  };
  focusedBtwAside: ReturnType<typeof useBtwAsides>["focusedBtwAside"];
  focusedBtwAsideId: ReturnType<typeof useBtwAsides>["focusedBtwAsideId"];
  forkSummaryDraft: ReturnType<
    typeof useSessionForkActions
  >["forkSummaryDraft"];
  generallySupportsSteering: boolean;
  handleAbort: (source: "esc" | "button") => Promise<void>;
  handleApprove: () => Promise<void>;
  handleApproveAcceptEdits: () => Promise<void>;
  handleAttach: ReturnType<typeof useSessionAttachmentUploads>["handleAttach"];
  handleBtwShortcut: ReturnType<typeof useBtwAsides>["handleBtwShortcut"];
  handleCancelCorrection: () => void;
  handleCancelLatestDeferred: ReturnType<
    typeof useSessionQueuedMessageActions
  >["handleCancelLatestDeferred"];
  handleComposerDraftTextChange: (
    draft: string,
    metadata: DraftTextChangeMetadata,
  ) => void;
  handleCustomCommand: (command: string, argument?: string) => boolean;
  handleDeny: () => Promise<void>;
  handleDenyWithFeedback: (feedback: string) => Promise<void>;
  handleDoneAction: () => void;
  handleDraftControlsReady: (controls: DraftControls) => void;
  handleFocusedBtwSend: (text: string, source?: "main" | "pane") => void;
  handleFullPaneControlsReady: (
    controls: FullPaneComposerControls | null,
  ) => void;
  handleProjectQueue: (
    text: string,
    metadata?: MessageSubmissionMetadata,
  ) => Promise<void>;
  holdBossStart: ReturnType<typeof useBossStarts>["holdBossStart"];
  handleProjectQueueNewSession: (
    text: string,
    metadata?: MessageSubmissionMetadata,
    target?: ChosenNewSessionQueueTarget,
  ) => Promise<void>;
  handleQuestionSubmit: (answers: UserQuestionAnswers) => Promise<void>;
  handleRecallLastSubmission: () => boolean;
  handleRemoveAttachment: (id: string) => void;
  handleSemanticComposerDefer: (
    text: string,
    metadata?: MessageSubmissionMetadata,
  ) => Promise<void>;
  handleSemanticComposerSend: (
    text: string,
    metadata?: MessageSubmissionMetadata,
  ) => Promise<boolean>;
  handleSetLiveThinkingEffort: (effortLevel: EffortLevel) => void;
  handleSetLiveThinkingMode: (mode: ThinkingMode) => void;
  handleStopBtwAside: ReturnType<typeof useBtwAsides>["handleStopBtwAside"];
  handleToolbarSlashCommand: (command: SlashCommand) => void;
  hideBtwAside: ReturnType<typeof useBtwAsides>["hideBtwAside"];
  isAskUserQuestion: boolean;
  liveBadgeModel: string | undefined;
  liveThinkingSelection: ReturnType<
    typeof useSessionThinkingSelection
  >["selection"];
  mainComposerForAside: ReturnType<typeof useBtwAsides>["mainComposerForAside"];
  navigate: ReturnType<typeof useNavigate>;
  ownsCreationView: (
    token: ReturnType<SessionComposerFooterProps["captureCreationView"]>,
  ) => boolean;
  pendingInputRequest: ReturnType<typeof useSession>["pendingInputRequest"];
  pendingUploadsRef: RefObject<Map<string, Promise<ComposerAttachment | null>>>;
  permissionMode: PermissionMode;
  primaryComposerAction: "steer" | "queue" | "send";
  processState: ReturnType<typeof useSession>["processState"];
  project: ReturnType<typeof useProject>["project"];
  projectId: string;
  projectQueueNewSessionTarget: NewSessionQueueTarget;
  promptSuggestion: ReturnType<typeof useSession>["promptSuggestion"];
  providerRuntimeStatus: ReturnType<typeof useProviderRuntimeStatusForSession>;
  questionAside: ReturnType<typeof useQuestionAside>;
  questionAsidesEnabled: ReturnType<
    typeof useQuestionAsideSetting
  >["questionAsidesEnabled"];
  session: ReturnType<typeof useSession>["session"];
  sessionDraftKey: string;
  sessionDraftReference: {
    sourceKey: ClientSummarySourceKey;
    sessionId: string;
  };
  sessionId: string;
  sessionLiveness: ReturnType<typeof useSession>["sessionLiveness"];
  sessionUpdatesConnected: boolean;
  sessionUpdatesResubscribing: boolean;
  setApprovalCollapsed: Dispatch<SetStateAction<boolean>>;
  setComposerAttachments: (
    updater:
      | ComposerAttachment[]
      | ((previous: readonly ComposerAttachment[]) => ComposerAttachment[]),
    options?: { persistDraft?: boolean; revokeRemovedPreviewUrls?: boolean },
  ) => void;
  setCreationRecovery: Dispatch<
    SetStateAction<{
      key: string;
      requestId: string;
      accepted?: boolean;
    } | null>
  >;
  setFocusedBtwAsideId: ReturnType<typeof useBtwAsides>["setFocusedBtwAsideId"];
  setForkSummaryDraft: ReturnType<
    typeof useSessionForkActions
  >["setForkSummaryDraft"];
  setPermissionMode: ReturnType<typeof useSession>["setPermissionMode"];
  setProjectAppVoice: Dispatch<SetStateAction<VoiceInputButtonRef | null>>;
  shouldDeferMessages: boolean;
  showProjectQueueAction: boolean;
  sourceTransport: SourceTransport;
  speechVocabulary: ReturnType<typeof useSessionSpeechVocabulary>;
  status: ReturnType<typeof useSession>["status"];
  steerNowDefault: boolean;
  stickyBtwAsides: ReturnType<typeof useBtwAsides>["stickyBtwAsides"];
  submitForkAfterSummary: ReturnType<
    typeof useSessionForkActions
  >["submitForkAfterSummary"];
  submitForkAfterWithoutSummary: ReturnType<
    typeof useSessionForkActions
  >["submitForkAfterWithoutSummary"];
  supportsBtwAsides: ReturnType<typeof useBtwAsides>["supportsBtwAsides"];
  supportsFileViewCommand: boolean;
  supportsForkFromTurn: boolean;
  supportsPermissionMode: boolean;
  supportsSteerNow: boolean;
  supportsThinkingToggle: boolean;
  syntheticDoneEnabled: boolean;
  toggleBtwAsideExpanded: ReturnType<
    typeof useBtwAsides
  >["toggleBtwAsideExpanded"];
  transcriptPositionStore: TranscriptPositionStore;
  /** Set while the composer replies to a session under this boss. */
  workerReply: WorkerReplyMode | null;
  transferBtwTurnToMotherComposer: (text: string) => void;
  uploadAttachedFiles: ReturnType<
    typeof useSessionAttachmentUploads
  >["uploadAttachedFiles"];
  uploadProgress: UploadProgress[];
}

type SelectionReply = ReturnType<typeof useMobileComposerReply>;

/** The saved-request notice, which also settles the draft it was sent from. */
function FooterCreationRecovery({
  attachmentsRef,
  basePath,
  captureCreationView,
  storageKey,
  underBoss,
  draftControlsRef,
  navigate,
  ownsCreationView,
  pendingUploadsRef,
  setComposerAttachments,
  setCreationRecovery,
  sourceTransport,
}: SessionComposerFooterProps & {
  storageKey: string;
  /** A start under this boss, whose text is in the draft already. */
  underBoss?: boolean;
}) {
  const { t } = useI18n();
  /** Whether the composer still holds exactly what the pending request sent. */
  const composerHoldsRequest = (
    controls: DraftControls | null,
    pending: PendingCreation,
  ) =>
    !pendingUploadsRef.current.size &&
    attachmentsRef.current.map((file) => file.id).join("\0") ===
      (pending.draftFileIds ?? []).join("\0") &&
    controls?.getDraft() === pending.draftText &&
    JSON.stringify(controls?.getAttachmentState()?.refs ?? []) ===
      (pending.draftAttachments ?? "[]");

  return (
    <SessionCreationRecovery
      storageKey={storageKey}
      className={chromeSessionComposerFooterStyles["session-creation-recovery"]}
      checkLabel={t("sessionCreationOpenSaved")}
      onStartFresh={(pending) => {
        if (underBoss) return;
        setCreationRecovery(null);
        const controls = draftControlsRef.current;
        const saved = pendingSessionCreationPrompt(pending);
        if (controls && !controls.getDraft() && saved) controls.setDraft(saved);
      }}
      onCheck={async (pending) => {
        const view = captureCreationView();
        const controls = draftControlsRef.current;
        const captured = composerHoldsRequest(controls, pending)
          ? controls?.captureSubmission?.()
          : undefined;
        // A check that finds nothing must leave the draft as an ordinary
        // unsent draft, not as a copy awaiting delivery.
        const receipt = await getSessionCreation(
          sourceTransport,
          pending.requestId,
        ).catch((error: unknown) => {
          captured?.cancel();
          throw error;
        });
        if (!ownsCreationView(view)) return;
        const stillMatches = composerHoldsRequest(controls, pending);
        const cleared = stillMatches && (captured?.confirm() ?? false);
        if (cleared)
          setComposerAttachments([], {
            persistDraft: false,
            revokeRemovedPreviewUrls: true,
          });
        if (cleared || !stillMatches) {
          settleSessionCreation(storageKey, receipt.requestId);
          setCreationRecovery(null);
        }
        navigate(
          `${basePath}/projects/${receipt.projectId}/sessions/${receipt.sessionId}`,
        );
      }}
    />
  );
}

function composerThinkingSelection({
  handleSetLiveThinkingEffort,
  handleSetLiveThinkingMode,
  liveThinkingSelection,
}: SessionComposerFooterProps) {
  return liveThinkingSelection
    ? {
        mode: liveThinkingSelection.mode,
        level: liveThinkingSelection.effortLevel,
        onSetMode: handleSetLiveThinkingMode,
        onSetEffort: handleSetLiveThinkingEffort,
      }
    : undefined;
}

/** The tool approval panel over the toolbar the composer would have shown. */
function FooterToolApproval(
  props: SessionComposerFooterProps & { request: InputRequest },
) {
  const {
    request,
    activityAt,
    actualSessionId,
    allSlashCommands,
    approvalCollapsed,
    canStopOwnedProcess,
    codexPermissionModeChangePending,
    effectiveModelConfig,
    effectiveProvider,
    handleAbort,
    handleApprove,
    handleApproveAcceptEdits,
    handleDeny,
    handleDenyWithFeedback,
    handleDoneAction,
    handleToolbarSlashCommand,
    liveBadgeModel,
    mainComposerForAside,
    permissionMode,
    project,
    providerRuntimeStatus,
    session,
    sessionLiveness,
    setApprovalCollapsed,
    setPermissionMode,
    shouldDeferMessages,
    status,
    supportsPermissionMode,
    supportsThinkingToggle,
    syntheticDoneEnabled,
    transcriptPositionStore,
  } = props;
  const { t } = useI18n();
  const selectPermissionMode = usePermissionModeAdvisory(
    effectiveProvider,
    setPermissionMode,
  );
  return (
    <>
      <ToolApprovalPanel
        request={request}
        sessionId={actualSessionId}
        onApprove={handleApprove}
        onDeny={handleDeny}
        onApproveAcceptEdits={handleApproveAcceptEdits}
        onDenyWithFeedback={handleDenyWithFeedback}
        collapsed={approvalCollapsed}
        onCollapsedChange={setApprovalCollapsed}
        projectPath={project?.path ?? null}
      />
      <MessageInputToolbar
        sessionId={actualSessionId}
        mode={permissionMode}
        onModeChange={selectPermissionMode}
        modeChangesApplyNextTurn={
          effectiveProvider === "codex" && shouldDeferMessages
        }
        modeChangePending={codexPermissionModeChangePending}
        supportsPermissionMode={supportsPermissionMode}
        supportsThinkingToggle={supportsThinkingToggle}
        slashCommands={allSlashCommands}
        onSelectSlashCommand={handleToolbarSlashCommand}
        thinkingProvider={effectiveProvider}
        thinkingModel={liveBadgeModel}
        liveThinkingSelection={composerThinkingSelection(props)}
        contextRequestedModel={effectiveModelConfig?.requestedModel}
        contextUsage={session?.contextUsage}
        lastActivityAt={activityAt}
        positionTimestampStore={transcriptPositionStore}
        sessionLiveness={sessionLiveness}
        providerRuntimeStatus={providerRuntimeStatus}
        isRunning={status.owner === "self"}
        isThinking={canStopOwnedProcess}
        onStop={handleAbort}
        onDone={
          syntheticDoneEnabled || mainComposerForAside
            ? handleDoneAction
            : undefined
        }
        doneTitle={mainComposerForAside ? t("btwAsideDoneTitle") : undefined}
        pendingApproval={
          approvalCollapsed
            ? {
                type: "tool-approval",
                onExpand: () => setApprovalCollapsed(false),
              }
            : undefined
        }
      />
    </>
  );
}

function composerPlaceholder(
  {
    mainComposerForAside,
    processState,
    session,
    shouldDeferMessages,
    status,
  }: SessionComposerFooterProps,
  selectionReply: SelectionReply,
  t: TranslationFn,
): string {
  const creation = session?.creation;
  if (isSessionCreationPending(creation)) {
    if (creation?.state === "failed" || creation?.state === "uncertain")
      return t("sessionCreationBlocked");
    return t(
      creation?.state === "queued"
        ? "sessionCreationQueueProgress"
        : "sessionCreationProgress",
    );
  }
  if (selectionReply.placeholder != null) return selectionReply.placeholder;
  if (mainComposerForAside) return "/btw follow-up";
  if (status.owner === "external") return t("sessionPlaceholderExternal");
  return t(
    processState === "idle" && !shouldDeferMessages
      ? "sessionPlaceholderResume"
      : "sessionPlaceholderQueue",
  );
}

/** Asking a question aside while the main composer has a turn under way. */
function composerQuestionAside({
  forkSummaryDraft,
  mainComposerForAside,
  processState,
  questionAside,
  questionAsidesEnabled,
  supportsBtwAsides,
}: SessionComposerFooterProps): MessageInputProps["questionAside"] {
  if (mainComposerForAside || forkSummaryDraft) return undefined;
  const turnOpen =
    processState === "in-turn" || processState === "waiting-input";
  return {
    canAsk:
      questionAsidesEnabled &&
      supportsBtwAsides &&
      !questionAside.aside &&
      turnOpen,
    onAsk: (rawText) => turnOpen && questionAside.ask(rawText),
    onSave:
      questionAside.aside?.status === "complete"
        ? () => {
            void questionAside.save();
          }
        : undefined,
    onDismiss: questionAside.aside ? questionAside.discard : undefined,
  };
}

function composerSendAction({
  handleFocusedBtwSend,
  handleSemanticComposerDefer,
  handleSemanticComposerSend,
  mainComposerForAside,
  primaryComposerAction,
  shouldDeferMessages,
}: SessionComposerFooterProps): MessageInputProps["onSend"] {
  if (mainComposerForAside) return (text) => handleFocusedBtwSend(text, "main");
  return shouldDeferMessages && primaryComposerAction !== "steer"
    ? handleSemanticComposerDefer
    : handleSemanticComposerSend;
}

function composerForkSummary(
  {
    forkSummaryDraft,
    mainComposerForAside,
    setForkSummaryDraft,
    submitForkAfterSummary,
    submitForkAfterWithoutSummary,
  }: SessionComposerFooterProps,
  t: TranslationFn,
): MessageInputProps["forkSummaryMode"] {
  if (mainComposerForAside || !forkSummaryDraft) return undefined;
  return {
    title: t("forkSummaryComposerTitle"),
    description: t("forkSummaryComposerDescription"),
    placeholder: t("forkSummaryComposerPlaceholder"),
    submitLabel: t("forkSummarySubmit"),
    tooltip: t("forkSummaryTooltip"),
    icon: "⑂",
    noSummarySubmitLabel: t("forkSummaryNoSummarySubmit"),
    noSummaryTooltip: t("forkSummaryNoSummaryTooltip"),
    noSummaryIcon: "↱",
    // The composer fork mode is dismissed the moment we
    // submit (generation backgrounds into the indicator),
    // so it never sits in a submitting state.
    submitting: false,
    onCancel: () => setForkSummaryDraft(null),
    onSubmit: (instructions) => {
      void submitForkAfterSummary(
        forkSummaryDraft.sourceMessageId,
        instructions,
      );
    },
    onSubmitWithoutSummary: (nextTurnText) => {
      void submitForkAfterWithoutSummary(
        forkSummaryDraft.sourceMessageId,
        nextTurnText,
      );
    },
  };
}

/** The composer itself, sending to the session or to a focused aside. */
function FooterMessageInput(
  props: SessionComposerFooterProps & {
    newSessionDeliveryRef: RefObject<NewSessionDelivery | null>;
    selectionReply: SelectionReply;
    showHardwareKeyNotice: boolean;
  },
) {
  const {
    newSessionDeliveryRef,
    selectionReply,
    showHardwareKeyNotice,
    activityAt,
    activityRenderItems,
    actualSessionId,
    allSlashCommands,
    attachments,
    beginForkAfterInitialTurn,
    btwToolbarMode,
    canStopOwnedProcess,
    childSessionParentHref,
    codexPermissionModeChangePending,
    composerBangSupport,
    composerTurnRecall,
    correctionDraft,
    dismissPromptSuggestion,
    effectiveModelConfig,
    effectiveProvider,
    fileViewCommandOptions,
    focusedBtwAside,
    generallySupportsSteering,
    handleAbort,
    handleAttach,
    handleBtwShortcut,
    handleCancelCorrection,
    handleCancelLatestDeferred,
    handleComposerDraftTextChange,
    handleCustomCommand,
    handleDoneAction,
    handleDraftControlsReady,
    handleFullPaneControlsReady,
    handleProjectQueue,
    handleProjectQueueNewSession,
    holdBossStart,
    handleRecallLastSubmission,
    handleRemoveAttachment,
    handleSemanticComposerDefer,
    liveBadgeModel,
    mainComposerForAside,
    pendingInputRequest,
    permissionMode,
    primaryComposerAction,
    projectId,
    projectQueueNewSessionTarget,
    promptSuggestion,
    providerRuntimeStatus,
    session,
    sessionDraftKey,
    sessionDraftReference,
    sessionId,
    sessionLiveness,
    setPermissionMode,
    setProjectAppVoice,
    shouldDeferMessages,
    showProjectQueueAction,
    speechVocabulary,
    status,
    steerNowDefault,
    stickyBtwAsides,
    supportsBtwAsides,
    supportsFileViewCommand,
    supportsForkFromTurn,
    supportsPermissionMode,
    supportsSteerNow,
    supportsThinkingToggle,
    syntheticDoneEnabled,
    transcriptPositionStore,
    uploadAttachedFiles,
    uploadProgress,
  } = props;
  const { t } = useI18n();
  const selectPermissionMode = usePermissionModeAdvisory(
    effectiveProvider,
    setPermissionMode,
  );
  return (
    <MessageInput
      onVoiceControl={setProjectAppVoice}
      questionAside={composerQuestionAside(props)}
      completionRenderItems={activityRenderItems}
      speechVocabulary={speechVocabulary}
      onSend={composerSendAction(props)}
      onQueue={
        !mainComposerForAside && shouldDeferMessages
          ? handleSemanticComposerDefer
          : undefined
      }
      onProjectQueue={
        !mainComposerForAside && showProjectQueueAction
          ? handleProjectQueue
          : undefined
      }
      onProjectQueueNewSession={
        !mainComposerForAside && effectiveProvider
          ? handleProjectQueueNewSession
          : undefined
      }
      projectQueueNewSessionTarget={projectQueueNewSessionTarget}
      newSessionDeliveryRef={newSessionDeliveryRef}
      onHoldBossStart={holdBossStart}
      primaryActionKind={mainComposerForAside ? "send" : primaryComposerAction}
      disabled={isSessionCreationPending(session?.creation)}
      placeholder={composerPlaceholder(props, selectionReply, t)}
      mode={permissionMode}
      onModeChange={selectPermissionMode}
      modeChangesApplyNextTurn={
        effectiveProvider === "codex" && shouldDeferMessages
      }
      modeChangePending={codexPermissionModeChangePending}
      supportsPermissionMode={supportsPermissionMode}
      supportsThinkingToggle={supportsThinkingToggle}
      supportsSteering={generallySupportsSteering}
      supportsSteerNow={supportsSteerNow}
      steerNowDefault={steerNowDefault}
      isRunning={status.owner === "self"}
      isThinking={canStopOwnedProcess}
      onStop={handleAbort}
      onDone={
        syntheticDoneEnabled || mainComposerForAside
          ? handleDoneAction
          : undefined
      }
      doneTitle={mainComposerForAside ? t("btwAsideDoneTitle") : undefined}
      draftKey={
        mainComposerForAside && focusedBtwAside
          ? `draft-btw-${focusedBtwAside.sessionId ?? focusedBtwAside.id}`
          : sessionDraftKey
      }
      draftIndex={
        mainComposerForAside && focusedBtwAside
          ? undefined
          : sessionDraftReference
      }
      onDraftControlsReady={handleDraftControlsReady}
      onDraftTextChange={handleComposerDraftTextChange}
      bangSupport={mainComposerForAside ? undefined : composerBangSupport}
      turnRecall={composerTurnRecall}
      correctionActive={!mainComposerForAside && correctionDraft !== null}
      onCancelCorrection={
        mainComposerForAside ? undefined : handleCancelCorrection
      }
      onRecallLastSubmission={handleRecallLastSubmission}
      onCancelLatestDeferred={handleCancelLatestDeferred}
      collapsed={
        !!pendingInputRequest &&
        pendingInputRequest.sessionId === actualSessionId
      }
      onFullPaneControlsReady={handleFullPaneControlsReady}
      contextUsage={session?.contextUsage}
      lastActivityAt={activityAt}
      positionTimestampStore={transcriptPositionStore}
      sessionLiveness={sessionLiveness}
      providerRuntimeStatus={
        showHardwareKeyNotice ? null : providerRuntimeStatus
      }
      projectId={projectId}
      filesProjectId={sessionFilesProjectId(projectId, session?.worktreePath)}
      sessionId={sessionId}
      attachments={mainComposerForAside ? [] : attachments}
      onAttach={mainComposerForAside ? undefined : handleAttach}
      onAttachAudioMemo={
        mainComposerForAside
          ? undefined
          : async (file) => {
              const uploaded = await uploadAttachedFiles([file]);
              if (!uploaded[0]) throw new Error(t("audioMemoUploadFailed"));
            }
      }
      onRemoveAttachment={
        mainComposerForAside ? undefined : handleRemoveAttachment
      }
      uploadProgress={mainComposerForAside ? [] : uploadProgress}
      slashCommands={allSlashCommands}
      onCustomCommand={handleCustomCommand}
      fileViewCommand={
        supportsFileViewCommand ? fileViewCommandOptions : undefined
      }
      onBtwShortcut={
        childSessionParentHref || supportsBtwAsides
          ? handleBtwShortcut
          : undefined
      }
      btwActive={!!mainComposerForAside || !!childSessionParentHref}
      btwHasAsides={stickyBtwAsides.length > 0 || !!childSessionParentHref}
      btwToolbarMode={btwToolbarMode}
      thinkingProvider={effectiveProvider}
      thinkingModel={liveBadgeModel}
      liveThinkingSelection={composerThinkingSelection(props)}
      contextRequestedModel={effectiveModelConfig?.requestedModel}
      promptSuggestion={
        mainComposerForAside ? undefined : (promptSuggestion ?? undefined)
      }
      onDismissPromptSuggestion={
        mainComposerForAside ? undefined : dismissPromptSuggestion
      }
      forkSummaryMode={composerForkSummary(props, t)}
      onForkSummaryShortcut={
        !mainComposerForAside && supportsForkFromTurn
          ? beginForkAfterInitialTurn
          : undefined
      }
      {...workerReplyInput(props.workerReply)}
    />
  );
}

/**
 * The session page's composer footer: the creation recovery notice, the
 * connection bar, the btw sticky cards, the question and tool approval
 * panels with the approval toolbar, the question aside card, and the
 * composer itself.
 * Moved verbatim from `SessionPage.tsx`
 * (docs/tactical/182-session-page-header-and-footer.md slice 5).
 */
export function SessionComposerFooter(props: SessionComposerFooterProps) {
  const {
    activityRenderItems,
    actualSessionId,
    basePath,
    canStopOwnedProcess,
    composerStickyBtwAsides,
    creationKey,
    creationRecovery,
    focusedBtwAsideId,
    forkSummaryDraft,
    handleDeny,
    handleQuestionSubmit,
    handleStopBtwAside,
    hideBtwAside,
    isAskUserQuestion,
    mainComposerForAside,
    pendingInputRequest,
    processState,
    projectId,
    providerRuntimeStatus,
    readOnly,
    questionAside,
    session,
    sessionLiveness,
    sessionUpdatesConnected,
    sessionUpdatesResubscribing,
    setFocusedBtwAsideId,
    status,
    toggleBtwAsideExpanded,
    transferBtwTurnToMotherComposer,
  } = props;
  const { t } = useI18n();
  const newSessionDeliveryRef = useRef<NewSessionDelivery | null>(null);
  const unconfirmedStart = useUnconfirmedBossStart(creationKey);
  const selectionReply = useMobileComposerReply(
    !mainComposerForAside && !forkSummaryDraft,
  );
  const footerClassName = `${styles.input} ${chromeSessionComposerFooterStyles["session-input"]}`;
  // The real connection state is always computed. Developer settings hide the
  // bar only while connected or idle: a broken live pipe (a dropped SSH tunnel
  // or relay) always shows.
  const { showConnectionBars } = useDeveloperMode();
  const { connectionState } = useActivityBusState();
  const sessionConnectionStatus = getSessionConnectionBarStatus({
    hasSessionUpdateStream:
      status.owner === "self" || status.owner === "external",
    sessionUpdatesConnected,
    sessionUpdatesResubscribing,
    showConnectionBars,
    transportReconnecting: connectionState === "reconnecting",
  });
  const showHardwareKeyNotice =
    session &&
    !pendingInputRequest &&
    needsCodexHardwareKey(providerRuntimeStatus);
  // The panels show only this session's own request.
  const ownRequest =
    pendingInputRequest?.sessionId === actualSessionId
      ? pendingInputRequest
      : null;
  const questionRequest = isAskUserQuestion ? ownRequest : null;
  const approvalRequest = isAskUserQuestion ? null : ownRequest;
  if (session && readOnly) {
    return (
      <footer className={footerClassName} data-session-input>
        <div data-selection-actions-mobile-slot />
        <Banner compact>
          {t(
            session.provider === "copilot"
              ? "sessionCopilotReadOnly"
              : "sessionProviderUnsupported",
          )}
        </Banner>
      </footer>
    );
  }
  return (
    <footer
      className={footerClassName}
      data-session-input
      {...selectionReply.handlers}
    >
      {creationRecovery?.key === creationKey && (
        <FooterCreationRecovery {...props} storageKey={creationKey} />
      )}
      {unconfirmedStart && (
        <FooterCreationRecovery
          {...props}
          storageKey={unconfirmedStart}
          underBoss
        />
      )}
      <div
        className={`${chromeSessionComposerFooterStyles["session-connection-bar"]} ${{ connected: chromeSessionComposerFooterStyles["session-connection-connected"], connecting: chromeSessionComposerFooterStyles["session-connection-connecting"], disconnected: chromeSessionComposerFooterStyles["session-connection-disconnected"], idle: chromeSessionComposerFooterStyles["session-connection-idle"] }[sessionConnectionStatus]}`}
      />
      <div data-selection-actions-mobile-slot />
      <div
        className={`${chromeSessionComposerFooterStyles["session-input-inner"]}`}
        data-session-input-inner
      >
        <BtwAsideStickyCards
          asides={composerStickyBtwAsides}
          focusedAsideId={focusedBtwAsideId}
          onFocusAside={setFocusedBtwAsideId}
          onToggleAsideExpanded={toggleBtwAsideExpanded}
          onDoneAside={hideBtwAside}
          onHideAside={hideBtwAside}
          onStopAside={(asideId) => void handleStopBtwAside(asideId)}
          onTransferToComposer={transferBtwTurnToMotherComposer}
        />

        {showHardwareKeyNotice && (
          <CodexHardwareKeyNotice
            basePath={basePath}
            className={chromeSessionComposerFooterStyles["hardware-key-notice"]}
            routed={Boolean(session?.routerBinding)}
          />
        )}

        {/* User question panel */}
        {questionRequest && (
          <QuestionAnswerPanel
            request={questionRequest}
            sessionId={actualSessionId}
            onSubmit={handleQuestionSubmit}
            onDeny={handleDeny}
          />
        )}

        {/* Tool approval: show panel + always-visible toolbar */}
        {approvalRequest && (
          <FooterToolApproval {...props} request={approvalRequest} />
        )}

        {questionAside.aside && (
          <QuestionAsideCard
            {...questionAside.aside}
            onSave={() => {
              void questionAside.save();
            }}
            onDiscard={questionAside.discard}
            onSteer={() => {
              void questionAside.steer();
            }}
            onContinueAsBtw={() => {
              void questionAside.continueAsBtw();
            }}
          />
        )}

        <ComposerRails
          activityRenderItems={activityRenderItems}
          basePath={basePath}
          canStopOwnedProcess={canStopOwnedProcess}
          hidden={Boolean(pendingInputRequest)}
          newSessionDeliveryRef={
            mainComposerForAside ? undefined : newSessionDeliveryRef
          }
          processId={childProcessId(status)}
          processState={processState}
          projectId={projectId}
          session={session}
          sessionId={actualSessionId}
          sessionLiveness={sessionLiveness}
          streamConnected={sessionUpdatesConnected}
        />

        {/* No pending approval: show full message input */}
        {!approvalRequest && (
          <FooterMessageInput
            {...props}
            selectionReply={selectionReply}
            showHardwareKeyNotice={Boolean(showHardwareKeyNotice)}
            newSessionDeliveryRef={newSessionDeliveryRef}
          />
        )}
      </div>
    </footer>
  );
}
