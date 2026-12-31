import {
  ForkSummaryDraftNotice,
  ComposerPromptSuggestion,
  CorrectionDraftNotice,
} from "./ComposerDraftNotices";
import { DraftSyncNotice } from "./DraftSyncNotice";
import type { BossStart } from "../lib/bossStarts";
import { AudioMemoPanel } from "./AudioMemoPanel";
import { ComposerRecallMenu } from "./ComposerRecallMenu";
import { ComposerRecents } from "./ComposerRecents";
import { useComposerHistoryScope } from "../hooks/useComposerHistoryScope";
import { useComposerVoiceRef } from "../hooks/useComposerVoiceRef";
import {
  type ChosenNewSessionQueueTarget,
  type NewSessionDelivery,
  type NewSessionQueueTarget,
  NewSessionQueueOptions,
} from "./NewSessionQueueOptions";
import {
  clampPatientPatienceSeconds,
  DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS,
  DEFAULT_STEER_NOW_ENABLED,
  type EffortLevel,
  type FileViewLineTarget,
  type SessionLivenessSnapshot,
  type SlashCommand,
  type ThinkingMode,
} from "@yep-anywhere/shared";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useAudioMemoShortcut } from "../hooks/useAudioMemoShortcut";
import { useComposerBangMenu } from "../hooks/useComposerBangMenu";
import { useComposerDraftEdits } from "../hooks/useComposerDraftEdits";
import { useComposerMobileKeyboard } from "../hooks/useComposerMobileKeyboard";
import { useComposerPrimaryAction } from "../hooks/useComposerPrimaryAction";
import { useComposerSlashCompletion } from "../hooks/useComposerSlashCompletion";
import { useComposerSlashMenu } from "../hooks/useComposerSlashMenu";
import { useComposerTextareaSize } from "../hooks/useComposerTextareaSize";
import {
  type DraftControls,
  useDraftPersistence,
} from "../hooks/useDraftPersistence";
import { useFullPaneComposer } from "../hooks/useFullPaneComposer";
import { useKeepMobileKeyboardOpenAfterDelivery } from "../hooks/useKeepMobileKeyboardOpenAfterDelivery";
import { useLastSubmissionRecall } from "../hooks/useLastSubmissionRecall";
import { useMessageInputDictation } from "../hooks/useMessageInputDictation";
import { useNewSessionOptionsPanel } from "../hooks/useNewSessionOptionsPanel";
import { useSessionToolbarPresence } from "../hooks/useSessionToolbarPresence";
import { useSpeechCaptureSettings } from "../hooks/useSpeechCaptureSettings";
import {
  useSubmissionComposition,
  useSubmissionMetadataBuilder,
} from "../hooks/useSubmissionComposition";
import { useRecentSpeechAttribution } from "../hooks/useRecentSpeechAttribution";
import { useVersion } from "../hooks/useVersion";
import { useI18n } from "../i18n";
import {
  composeAudioMemoMessage,
  getAudioMemoDeliveryIntent,
} from "../lib/audioMemoMessage";
import type { ClientSummarySourceKey } from "../lib/clientSummaryStore";
import type { BtwToolbarMode } from "../lib/btwAsideRouting";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import type { DraftTextChangeMetadata } from "../lib/commentAnchors";
import {
  canSubmitComposer,
  describeCollapsedAction,
  describeCollapsedControls,
  describeKeyboardAlternateAction,
  describeKeyboardPrimaryAction,
  resolveManualDeliverySpeechPrefix,
} from "../lib/composerActionPresentation";
import { readComposerClientDefaults } from "../lib/composerClientDefaults";
import {
  clearTextareaContentsUndoably,
  scrollCollapsedTextareaToCursor,
} from "../lib/composerTextarea";
import type { ComposerTurnRecallEntry } from "../lib/composerTurnRecall";
import { getClipboardFiles } from "../lib/composerKeys";
import { describeQuestionAside } from "../lib/composerQuestionAside";
import { hasCoarsePointer } from "../lib/deviceDetection";
import { handleMessageInputKeyDown } from "../lib/messageInputKeys";
import {
  getSpeechInterimPreview,
  getSpeechVisibleDraftText,
} from "../lib/speechRecognition";
import {
  type BangCompletionSource,
  useComposerBangCompletion,
} from "../hooks/useComposerBangCompletion";
import { useComposerRecallDrawer } from "../hooks/useComposerRecallDrawer";
import { useComposerDelivery } from "../hooks/useComposerDelivery";
import { useComposerSpeechState } from "../hooks/useComposerSpeechState";
import { handleVoiceInputShortcutKeyDown } from "../lib/voiceInputShortcut";

import { hasComposerDraftContent } from "../lib/sessionComposerSubmission";
import type {
  ContextUsage,
  PermissionMode,
  ProviderRuntimeStatus,
} from "../types";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";
import { ComposerCollapsedActions } from "./ComposerCollapsedActions";
import { ComposerBangMenu, ComposerSlashMenu } from "./ComposerCompletionMenus";
import { ComposerInvocationStatus } from "./ComposerInvocationStatus";
import { ComposerKeyboardActions } from "./ComposerKeyboardActions";
import {
  ComposerClearButton,
  ComposerSizeToggles,
} from "./ComposerPanelControls";
import {
  MessageInputToolbar,
  type MessageInputToolbarProps,
} from "./MessageInputToolbar";
import { buildToolbarDeliveryProps } from "./messageInputToolbarDelivery";
import { SpeechDraftField } from "./SpeechDraftField";
import type { VoiceInputButtonRef } from "./VoiceInputButton";
import styles from "./MessageInput.module.css";
import { useFileViewCompletion } from "../hooks/useFileViewCompletion";
import { useProjectFileCompletion } from "../hooks/useProjectFileCompletion";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { FileViewCompletionSheet } from "./FileViewCompletionSheet";
import { ComposerAttachmentList } from "./ComposerAttachmentList";
import { ProjectFileCompletionMenu } from "./ProjectFileCompletionMenu";
import { QuestionAsideHint } from "./QuestionAsideCard";

/** Progress info for an in-flight upload */
export interface UploadProgress {
  fileId: string;
  fileName: string;
  bytesUploaded: number;
  totalBytes: number;
  percent: number;
}

export interface MessageInputAttachment {
  id: string;
  originalName: string;
  path?: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  previewUrl?: string;
  rendezAutoSendAt?: number | null;
  rendezPath?: string;
}

export interface FullPaneComposerControls {
  restore: () => void;
}

export type { MessageSubmissionMetadata } from "../types/messageSubmission";

interface Props {
  onVoiceControl?: (control: VoiceInputButtonRef | null) => void;
  onSend: (text: string, metadata?: MessageSubmissionMetadata) => void;
  questionAside?: {
    canAsk: boolean;
    onAsk: (rawText: string) => boolean;
    onSave?: () => void;
    onDismiss?: () => void;
  };
  /** Queue a deferred message (sent when agent's turn ends). Only provided when agent is running. */
  onQueue?: (text: string, metadata?: MessageSubmissionMetadata) => void;
  /** Queue through the project-level idle gate. Hidden unless opted in. */
  onProjectQueue?: (text: string, metadata?: MessageSubmissionMetadata) => void;
  /**
   * Queue this draft as the opening turn of a new session: in this project
   * with this session's settings, or at a target chosen from its options.
   */
  onProjectQueueNewSession?: (
    text: string,
    metadata?: MessageSubmissionMetadata,
    target?: ChosenNewSessionQueueTarget,
  ) => void;
  /**
   * What the new-session options start from. Present enables choosing another
   * project, provider or model by right-click or long-press.
   */
  projectQueueNewSessionTarget?: NewSessionQueueTarget;
  /** Takes the draft and its files for a session starting under this boss. */
  onHoldBossStart?: (text: string, label: string) => BossStart;
  /** Lets a control outside the box send its draft to a new session. */
  newSessionDeliveryRef?: RefObject<NewSessionDelivery | null>;
  disabled?: boolean;
  placeholder?: string;
  mode?: PermissionMode;
  onModeChange?: (mode: PermissionMode) => void;
  /** Permission mode changes are visibly staged for the next user turn. */
  modeChangesApplyNextTurn?: boolean;
  /** Selected permission mode is waiting for a provider turn boundary. */
  modeChangePending?: boolean;
  isRunning?: boolean;
  isThinking?: boolean;
  onStop?: (source: "esc" | "button") => void;
  onDone?: () => void;
  doneTitle?: string;
  draftKey: string; // localStorage key for draft persistence
  draftIndex?: {
    sourceKey: ClientSummarySourceKey;
    sessionId: string;
  };
  /** Collapse to single-line but keep visible and focusable (for when approval panel is showing) */
  collapsed?: boolean;
  /** Expose full-pane controls to a parent that coordinates adjacent UI. */
  onFullPaneControlsReady?: (controls: FullPaneComposerControls | null) => void;
  /** Callback to receive draft controls for success/failure handling */
  onDraftControlsReady?: (controls: DraftControls) => void;
  /** Notify parent of draft edits for UI linked to the composer text. */
  onDraftTextChange?: (text: string, metadata: DraftTextChangeMetadata) => void;
  /** Context usage for displaying usage indicator */
  contextUsage?: ContextUsage;
  /** Last session activity timestamp for stale composer liveness display. */
  lastActivityAt?: string | null;
  /** Timestamp for the hovered/scrolled transcript position, shown near activity age. */
  positionTimestampMs?: number | null;
  /** Latest-wins transcript position source for the status line. */
  positionTimestampStore?: TranscriptPositionStore;
  /** Server-derived provider/session liveness evidence. */
  sessionLiveness?: SessionLivenessSnapshot | null;
  /** Provider-owned retry/failure status for the active turn. */
  providerRuntimeStatus?: ProviderRuntimeStatus;
  /** Project ID for uploads (required to enable attach button) */
  projectId?: string;
  /** Project ID that names the session's files, when it is another. */
  filesProjectId?: string;
  completionRenderItems?: RenderItem[];
  speechVocabulary?: { terms(): string[]; heard(text: string): void };
  /** Session ID for uploads (required to enable attach button) */
  sessionId?: string;
  /** Completed file attachments */
  attachments?: MessageInputAttachment[];
  /** Callback when user selects files to attach */
  onAttach?: (files: File[]) => void;
  /** Resolves only once the audio memo is retained by the attachment pipeline. */
  onAttachAudioMemo?: (file: File) => Promise<void>;
  /** Callback when user removes an attachment */
  onRemoveAttachment?: (id: string) => void;
  /** Progress info for in-flight uploads */
  uploadProgress?: UploadProgress[];
  /** Whether the provider supports permission modes (default: true) */
  supportsPermissionMode?: boolean;
  /** Whether the provider supports thinking toggle (default: true) */
  supportsThinkingToggle?: boolean;
  /** Whether the provider supports active turn steering (default: false) */
  supportsSteering?: boolean;
  /** Whether provider steering supports soft-immediate in-flight generation abort. */
  supportsSteerNow?: boolean;
  /** Initial per-turn "now" toggle state; a click overrides it here. */
  steerNowDefault?: boolean;
  /** Current behavior of the primary composer action. */
  primaryActionKind?: "send" | "steer" | "queue";
  /** Available provider and client commands. */
  slashCommands?: SlashCommand[];
  /** Callback for custom client-side commands (e.g., "model"). Return true if handled. */
  onCustomCommand?: (command: string) => boolean;
  /**
   * Offer `/v` file-view completion. Set only where the owner handles a
   * submitted `/v` (topics/view-command.md); `open` shows a result without
   * submitting the draft (Ctrl+Enter).
   */
  fileViewCommand?: {
    open: (path: string, line?: FileViewLineTarget) => void;
  };
  /** Start a /btw aside. When text is present, the caller may send it immediately. */
  onBtwShortcut?: (text: string) => boolean;
  /** Whether this composer is currently routing sends to a focused /btw aside. */
  btwActive?: boolean;
  /** Whether this session has an active /btw aside available to focus. */
  btwHasAsides?: boolean;
  /** Explicit /btw toolbar display state when focus and footer routing differ. */
  btwToolbarMode?: BtwToolbarMode;
  /** Provider/model context used by the thinking effort chooser. */
  thinkingProvider?: string;
  thinkingModel?: string;
  /** Live process thinking selection for owned active sessions. */
  liveThinkingSelection?: {
    mode: ThinkingMode;
    level: EffortLevel;
    onSetMode: (mode: ThinkingMode) => void;
    onSetEffort: (level: EffortLevel) => void;
  };
  /** YA model id for the context quick-edit's per-model threshold keying. */
  contextRequestedModel?: string;
  /** Current quiet-period timeout used by patient queue mode. */
  patientQueuePatienceSeconds?: number | null;
  /** Whether the current draft will be sent as a correction to the latest user turn */
  correctionActive?: boolean;
  /** Cancel correction mode and clear the restored draft */
  onCancelCorrection?: () => void;
  /** Says under the text what else sending it does. */
  draftNotice?: ReactNode;
  /** Restore the last sent/queued text when the composer is blank */
  onRecallLastSubmission?: () => boolean;
  /** Cancel the newest cancellable queued message. */
  onCancelLatestDeferred?: () => boolean;
  /** Predicted next user prompt from the SDK; shown as a ghost/chip below the composer. */
  promptSuggestion?: string;
  /** Dismiss the current prompt suggestion without acting on it. */
  onDismissPromptSuggestion?: () => void;
  /** Temporary mode for entering fork-after-summary instructions. */
  forkSummaryMode?: {
    title: string;
    description: string;
    placeholder: string;
    submitLabel: string;
    tooltip: string;
    icon: string;
    noSummarySubmitLabel?: string;
    noSummaryTooltip?: string;
    noSummaryIcon?: string;
    submitting?: boolean;
    onCancel: () => void;
    onSubmit: (instructions: string) => void;
    onSubmitWithoutSummary?: (text: string) => void;
  };
  /** Composer shortcut for fork-after-summary using current draft as instructions. */
  onForkSummaryShortcut?: (instructions: string) => boolean | undefined;
  /**
   * `!!` bang-command support: routes bang drafts to a local run instead of
   * the provider, serves tab completions, and exposes Ctrl+↑ history.
   * Absent on composers without a wired bang path.
   */
  bangSupport?: {
    onRun: (command: string) => Promise<void>;
    fetchCompletions: BangCompletionSource["fetchCompletions"];
    history: readonly string[];
  };
  /**
   * Prior user turns for the always-on Ctrl+↑ composer recall drawer,
   * newest-first. `onGoToTurn`, when provided, powers the per-row go-to
   * control that scrolls the transcript to that turn by its render id
   * (navigation only — no composer/draft change). See
   * topics/composer-recall-drawer.md.
   */
  turnRecall?: {
    entries: ComposerTurnRecallEntry[];
    onGoToTurn?: (id: string) => void;
  };
}

function composerShellClassName(
  collapsed: boolean | undefined,
  controls: ReturnType<typeof describeCollapsedControls>,
): string {
  const leadingMicrophone = controls.showMicrophone
    ? ` ${styles.collapsedWithLeadingMicrophone}`
    : "";
  const leadingMicrophoneOnly =
    controls.showMicrophone && !controls.showSendAction
      ? ` ${styles.collapsedWithLeadingMicrophoneOnly}`
      : "";
  return `${styles.messageInput} ${collapsed ? styles.messageInputCollapsed : ""} ${
    controls.showSideActions ? styles.hasCollapsedSideActions : ""
  }${leadingMicrophone}${leadingMicrophoneOnly}`;
}

export function MessageInput({
  onVoiceControl,
  onSend,
  questionAside,
  onQueue,
  onProjectQueue,
  onProjectQueueNewSession,
  projectQueueNewSessionTarget,
  newSessionDeliveryRef,
  onHoldBossStart,
  disabled,
  placeholder,
  mode = "default",
  onModeChange,
  modeChangesApplyNextTurn,
  modeChangePending,
  isRunning,
  isThinking,
  onStop,
  onDone,
  doneTitle,
  draftKey,
  draftIndex,
  collapsed: externalCollapsed,
  onFullPaneControlsReady,
  onDraftControlsReady,
  onDraftTextChange,
  contextUsage,
  lastActivityAt,
  positionTimestampMs,
  positionTimestampStore,
  sessionLiveness,
  providerRuntimeStatus,
  projectId,
  filesProjectId = projectId,
  completionRenderItems,
  speechVocabulary,
  sessionId,
  attachments = [],
  onAttach,
  onAttachAudioMemo,
  onRemoveAttachment,
  uploadProgress = [],
  supportsPermissionMode = true,
  supportsThinkingToggle = true,
  supportsSteering = false,
  supportsSteerNow = false,
  steerNowDefault = DEFAULT_STEER_NOW_ENABLED,
  primaryActionKind,
  slashCommands = [],
  onCustomCommand,
  fileViewCommand,
  onBtwShortcut,
  btwActive = false,
  btwHasAsides = false,
  btwToolbarMode,
  thinkingProvider,
  thinkingModel,
  liveThinkingSelection,
  contextRequestedModel,
  patientQueuePatienceSeconds,
  correctionActive = false,
  draftNotice,
  onCancelCorrection,
  onRecallLastSubmission,
  onCancelLatestDeferred,
  promptSuggestion,
  onDismissPromptSuggestion,
  forkSummaryMode,
  onForkSummaryShortcut,
  bangSupport,
  turnRecall,
}: Props) {
  const { t } = useI18n();
  const { visibility: toolbarVisibility } = useSessionToolbarPresence();
  const { keepMobileKeyboardOpenAfterDelivery } =
    useKeepMobileKeyboardOpenAfterDelivery();
  const [text, setText, controls] = useDraftPersistence(draftKey, {
    sessionDraft: draftIndex,
  });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hasNonTextComposerContent =
    attachments.length > 0 || uploadProgress.length > 0;
  const speech = useComposerSpeechState();
  const {
    interimTranscript,
    setInterimTranscript,
    speechPending,
    speechInsertionRangeRef,
    noteSpeechDraftEdit,
    restorePendingTextareaSelection,
  } = speech;
  const { untouchedRecallRef, recallLastSubmission } = useLastSubmissionRecall({
    text,
    correctionActive,
    textareaRef,
    disabled,
    hasNonTextComposerContent,
    onRecallLastSubmission,
    setInterimTranscript,
  });
  const [isComposing, setIsComposing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [audioMemoOpen, setAudioMemoOpen] = useState(false);
  const [attachmentPanelOpen, setAttachmentPanelOpen] = useState(false);
  const historyScope = useComposerHistoryScope();
  const voiceButtonRef = useRef<VoiceInputButtonRef>(null);
  const sharedVoiceRef = useComposerVoiceRef(voiceButtonRef, onVoiceControl);
  const composition = useSubmissionComposition(speech.speechTurnIdRef);
  const { noteComposerEdit, resetCompositionMetadata } = composition;
  // User-controlled collapse state (independent of external collapse from approval panel)
  const [userCollapsed, setUserCollapsed] = useState(false);
  const [fullPane, setFullPane] = useState(false);
  const {
    newSessionOptionsMode,
    setNewSessionOptionsMode,
    newSessionOptionsFormRef,
    openNewSessionOptions,
    openImmediateNewSessionOptions,
    closeNewSessionOptions,
    handleNewSessionOptionsKeyDown,
  } = useNewSessionOptionsPanel(textareaRef);
  const { asrAttributionMs, speechMessagePrefix } = useSpeechCaptureSettings();
  const {
    active: speechAttributionActive,
    noteSpeech: noteSpeechAttribution,
    isRecent: isRecentSpeechAttribution,
    consume: consumeSpeechAttribution,
  } = useRecentSpeechAttribution(asrAttributionMs);
  const [keyboardWaveformActive, setKeyboardWaveformActive] = useState(false);
  const [textareaImeGeneration, setTextareaImeGeneration] = useState(0);

  // Panel is collapsed if user collapsed it OR if externally collapsed (approval panel showing)
  const collapsed = userCollapsed || externalCollapsed;
  const composerIsEmpty = !hasComposerDraftContent(
    text,
    attachments.length + uploadProgress.length,
  );
  const {
    questionAsideEligible,
    showQuestionAsideHint,
    canSaveQuestionAside,
    questionActionLabel,
  } = describeQuestionAside({
    t,
    questionAside,
    text,
    btwActive,
    forkMode: !!forkSummaryMode,
    correctionActive,
    hasNonTextComposerContent,
    disabled,
    speechOrCompositionActive:
      isComposing || speechPending !== null || !!interimTranscript,
  });
  const bangCompletion = useComposerBangCompletion({
    text,
    collapsed,
    disabled,
    bangSupport,
  });
  const {
    applyBangMenuItem,
    performBangTabComplete,
    handleBangHistoryKeyDown,
    handleBangMenuKeyDown,
  } = useComposerBangMenu({
    text,
    setText,
    getDraft: controls.getDraft,
    noteComposerEdit,
    composerIsEmpty,
    bangSupport,
    completion: bangCompletion,
  });
  const canSubmit = canSubmitComposer({
    text,
    forkSummaryMode,
    canSaveQuestionAside,
    attachmentCount: attachments.length,
    hasNonTextComposerContent,
    hasSpeech: speechPending !== null || !!interimTranscript,
  });
  // Only mutable provisional speech uses the textarea mirror. Capture and
  // post-capture status live with the mic so the real draft and caret stay
  // untouched while transcription is pending.
  const { interimDisplayTranscript, interimInsertion } =
    getSpeechInterimPreview(
      text,
      interimTranscript,
      speechInsertionRangeRef.current,
    );
  const slashCompletion = useComposerSlashCompletion({
    text,
    slashCommands,
    collapsed,
    disabled,
    hasNonTextComposerContent,
  });
  const { setComposerCursor, releaseDismissedSlashQuery } = slashCompletion;

  const { version } = useVersion();
  const {
    busyComposerDefaultAction,
    collapsedComposerButton,
    patientQueueEnabled,
    topicShiftSupported,
    patientQueueCompactPercent,
    topicShiftCompactPercent,
    projectQueueCtrlEnterEnabled,
    hasYaServerSpeechBackend,
  } = readComposerClientDefaults(version);
  const projectQueueShortcutAvailable =
    projectQueueCtrlEnterEnabled &&
    toolbarVisibility.projectQueue &&
    !!onProjectQueue &&
    !forkSummaryMode;
  const {
    hasActiveDualActions,
    effectivePrimaryActionKind,
    steerHeld,
    steerNowEnabled,
    toggleSteerNow,
    toggleEnterActionKind,
  } = useComposerPrimaryAction({
    draftKey,
    primaryActionKind,
    supportsSteering,
    canQueue: !!onQueue,
    busyComposerDefaultAction,
    steerNowDefault,
  });
  const canAttach = !!(projectId && sessionId && onAttach);

  const buildSubmissionMetadata = useSubmissionMetadataBuilder(composition, {
    patienceSeconds:
      clampPatientPatienceSeconds(patientQueuePatienceSeconds) ??
      DEFAULT_PATIENT_QUEUE_PATIENCE_SECONDS,
    steerNowEnabled,
    supportsSteerNow,
  });

  const {
    draftTextChangeMetadataRef,
    noteDraftTextChange,
    replaceDraftRangeUndoably,
    draftControls,
    noteBeforeInput,
    noteInputTextChange,
  } = useComposerDraftEdits({
    controls,
    setText,
    textareaRef,
    noteComposerEdit,
    noteSpeechDraftReplacement: speech.noteSpeechDraftReplacement,
    setComposerCursor,
    releaseDismissedSlashQuery,
  });

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files?.length && onAttach) {
      onAttach(Array.from(files));
      e.target.value = ""; // Reset for re-selection
    }
  };

  const fileCompletion = useProjectFileCompletion({
    projectId: filesProjectId,
    text,
    textarea: textareaRef,
    setText,
    replace: replaceDraftRangeUndoably,
    items: completionRenderItems,
    disabled: disabled || collapsed || !!interimTranscript,
  });
  const fileViewCompletion = useFileViewCompletion({
    enabled: !!fileViewCommand,
    projectId: filesProjectId,
    text,
    textarea: textareaRef,
    replace: replaceDraftRangeUndoably,
    // Called from a key handler, after `deliver` below is initialized.
    submit: (draft) => {
      deliver({ kind: "send" }, { text: draft });
    },
    open: fileViewCommand?.open,
    enterInsertsNewline: fullPane,
    items: completionRenderItems,
    disabled: disabled || collapsed || !!interimTranscript,
  });

  // Provide controls to parent via callback
  useEffect(() => {
    onDraftControlsReady?.(draftControls);
  }, [draftControls, onDraftControlsReady]);

  useEffect(() => {
    const metadata = draftTextChangeMetadataRef.current ?? {
      mayAffectQuoteAnchors: true,
    };
    draftTextChangeMetadataRef.current = null;
    onDraftTextChange?.(text, metadata);
  }, [draftTextChangeMetadataRef, onDraftTextChange, text]);

  useLayoutEffect(() => {
    restorePendingTextareaSelection(text, textareaRef.current);
  }, [text]);

  const revealCollapsedTextareaCursor = useCallback(() => {
    if (!collapsed) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const schedule =
      window.requestAnimationFrame ??
      ((fn: FrameRequestCallback) => window.setTimeout(fn, 0));
    schedule(() => {
      if (textareaRef.current === textarea) {
        scrollCollapsedTextareaToCursor(textarea);
      }
    });
  }, [collapsed]);

  useComposerTextareaSize({
    textareaRef,
    text,
    collapsed,
    fullPane,
    revealCollapsedTextareaCursor,
  });

  const toggleFullPane = useFullPaneComposer({
    externalCollapsed,
    setFullPane,
    setUserCollapsed,
    textareaRef,
    onFullPaneControlsReady,
  });

  const {
    showMobileKeyboardCompact,
    mobileKeyboardMoreOpen,
    toggleMobileKeyboardMore,
    noteTextareaFocus,
    noteTextareaBlur,
  } = useComposerMobileKeyboard({ canSubmit });

  const delivery = useComposerDelivery({
    ...speech,
    ...composition,
    attachments,
    bangSupport,
    buildSubmissionMetadata,
    canSaveQuestionAside,
    consumeSpeechAttribution,
    controls,
    disabled,
    effectivePrimaryActionKind,
    steerHeld,
    forkSummaryMode,
    isComposing,
    isRecentSpeechAttribution,
    keepMobileKeyboardOpenAfterDelivery,
    onDone,
    onProjectQueue,
    onProjectQueueNewSession,
    onHoldBossStart,
    onQueue,
    onSend,
    patientQueueCompactPercent,
    patientQueueEnabled,
    questionAside,
    questionAsideEligible,
    setNewSessionOptionsMode,
    setTextareaImeGeneration,
    speechMessagePrefix,
    textareaRef,
    topicShiftCompactPercent,
    topicShiftSupported,
    uploadProgress,
    voiceButtonRef,
  });
  const { deliver, pendingSpeechDeliveryRef } = delivery;
  useEffect(() => {
    if (!newSessionDeliveryRef) return;
    newSessionDeliveryRef.current = (newSessionTarget) =>
      deliver(
        { kind: "project-queue", newSession: true, newSessionTarget },
        { focusAfterSubmit: !hasCoarsePointer() },
      );
    return () => {
      newSessionDeliveryRef.current = null;
    };
  }, [deliver, newSessionDeliveryRef]);

  const handleBtwClick = useCallback(() => {
    if (disabled || !onBtwShortcut) return;
    const pendingVoice = voiceButtonRef.current?.stopAndFinalize() ?? "";
    const message = getSpeechVisibleDraftText(
      controls.getDraft(),
      pendingVoice,
      speechInsertionRangeRef.current,
    ).trim();
    if (onBtwShortcut(message) && message) {
      controls.clearInput();
      resetCompositionMetadata();
      setInterimTranscript("");
    }
    textareaRef.current?.focus();
  }, [controls, disabled, onBtwShortcut, resetCompositionMetadata]);

  const manualDeliverySpeechPrefix = resolveManualDeliverySpeechPrefix({
    speechMessagePrefix,
    visibleDraft: getSpeechVisibleDraftText(
      controls.getDraft(),
      interimTranscript,
      speechInsertionRangeRef.current,
    ),
    runsBangLocally: !forkSummaryMode && !!bangSupport,
    speechDeliveryPending:
      speechPending !== null || pendingSpeechDeliveryRef.current !== null,
    speechAttributionActive,
  });
  const actionState = {
    t,
    forkSummaryMode,
    questionActionLabel,
    hasActiveDualActions,
    effectivePrimaryActionKind,
  };
  const collapsedControls = describeCollapsedControls({
    text,
    collapsed: !!collapsed,
    forkMode: !!forkSummaryMode,
    collapsedComposerButton,
    hasYaServerSpeechBackend,
  });

  const {
    handleSlashCommand,
    handleSlashArgumentCompletion,
    handleSlashMenuKeyDown,
  } = useComposerSlashMenu({
    text,
    setText,
    textareaRef,
    noteComposerEdit,
    noteDraftTextChange,
    onCustomCommand,
    completion: slashCompletion,
  });

  const {
    recallDrawer,
    openRecallDrawer,
    cancelRecallDrawer,
    acceptRecallEntry,
    goToRecallTurn,
    highlightRecallEntry,
    handleRecallDrawerKeyDown,
  } = useComposerRecallDrawer({
    text,
    setText,
    noteComposerEdit,
    textareaRef,
    hasNonTextComposerContent,
    turnRecall,
  });

  const clearComposer = () => {
    if (disabled) return;
    voiceButtonRef.current?.stopAndFinalize();
    if (textareaRef.current) {
      clearTextareaContentsUndoably(textareaRef.current);
    }
    setInterimTranscript("");
    noteDraftTextChange(text, "", {
      start: 0,
      end: text.length,
      insertedText: "",
      inputType: "deleteContent",
    });
    setText("");
    resetCompositionMetadata();
    controls.flushDraft();
    for (const attachment of attachments) {
      onRemoveAttachment?.(attachment.id);
    }
    onCancelCorrection?.();
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent) =>
    handleMessageInputKeyDown(e, {
      deliver,
      primaryRoute: delivery.primaryRoute,
      handleQuestionAsideSubmission: delivery.handleQuestionAsideSubmission,
      text,
      textarea: textareaRef.current,
      controls,
      setText,
      noteComposerEdit,
      noteDraftTextChange,
      resetCompositionMetadata,
      setInterimTranscript,
      clearComposer,
      composerIsEmpty,
      attachmentCount: attachments.length,
      handleFileCompletionKeyDown: fileCompletion.onKeyDown,
      handleFileViewCompletionKeyDown: fileViewCompletion.onKeyDown,
      handleBangHistoryKeyDown,
      handleRecallDrawerKeyDown,
      handleBangMenuKeyDown,
      handleSlashMenuKeyDown,
      fullPane,
      toggleFullPane,
      questionAside,
      canSaveQuestionAside,
      speechPending,
      voice: voiceButtonRef.current,
      cancelTranscription: handleCancelTranscription,
      untouchedRecallRef,
      recallLastSubmission,
      correctionActive,
      onCancelCorrection,
      onInterrupt: isRunning && isThinking ? onStop : undefined,
      onCancelLatestDeferred,
      handleBtwClick,
      onForkSummaryShortcut,
      promptSuggestion,
      onDismissPromptSuggestion,
      forkSummaryMode,
      projectQueueShortcutAvailable,
      canQueue: !!onQueue,
      hasActiveDualActions,
      effectivePrimaryActionKind,
    });

  const handlePaste = (e: ClipboardEvent) => {
    if (!canAttach || !onAttach) return;

    const files = getClipboardFiles(e);
    if (files.length > 0) {
      // Prevent default only if we have files to handle
      // This allows text paste to still work normally
      e.preventDefault();
      onAttach(files);
    }
  };

  const {
    handleSpeechSelectionTarget,
    clearSpeechSelectionTarget,
    handleCancelTranscription,
    voiceProps,
  } = useMessageInputDictation({
    speech,
    composition,
    delivery,
    controls,
    draftKey,
    projectId,
    sessionId,
    speechVocabulary,
    textareaRef,
    voiceButtonRef,
    noteSpeechAttribution,
    disabled,
  });

  const handleTextareaSelectionTarget = useCallback(() => {
    handleSpeechSelectionTarget(true);
    setComposerCursor(textareaRef.current?.selectionStart ?? text.length);
    revealCollapsedTextareaCursor();
  }, [
    handleSpeechSelectionTarget,
    revealCollapsedTextareaCursor,
    setComposerCursor,
    text.length,
  ]);

  const handleTextareaClickTarget = useCallback(() => {
    window.setTimeout(handleTextareaSelectionTarget, 0);
  }, [handleTextareaSelectionTarget]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (handleNewSessionOptionsKeyDown(event)) return;
      handleVoiceInputShortcutKeyDown(event, () => {
        const voice = voiceButtonRef.current;
        if (voice?.isAvailable) voice.toggle();
      });
    },
    [handleNewSessionOptionsKeyDown],
  );

  const handleTextareaChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    untouchedRecallRef.current = null;
    const nextText = fileCompletion.normalizeInput(e.target.value);
    noteInputTextChange(text, nextText);
    noteSpeechDraftEdit(text, nextText);
    handleSpeechSelectionTarget(true, nextText);
    noteComposerEdit(nextText);
    setText(nextText);
    const nextCursor = e.target.selectionStart;
    setComposerCursor(nextCursor);
    releaseDismissedSlashQuery(nextText, nextCursor);
  };

  const handleTextareaSelect = () => {
    const textarea = textareaRef.current;
    if (
      textarea &&
      (textarea.selectionStart !== textarea.value.length ||
        textarea.selectionEnd !== textarea.value.length)
    ) {
      untouchedRecallRef.current = null;
    }
    handleTextareaSelectionTarget();
    fileCompletion.onSelect();
  };

  useAudioMemoShortcut({
    onAttachAudioMemo,
    disabled,
    speechPending,
    audioMemoOpen,
    setAudioMemoOpen,
    textareaRef,
  });
  const openAudioMemo = () => setAudioMemoOpen(true);
  const canRecordAudioMemo = !!onAttachAudioMemo && !speechPending;

  const toolbarProps: MessageInputToolbarProps = {
    onAttachmentPanel:
      canAttach && !disabled ? () => setAttachmentPanelOpen(true) : undefined,
    onRecordAudioMemo:
      canRecordAudioMemo && !disabled ? openAudioMemo : undefined,
    sessionId,
    mode,
    onModeChange,
    modeChangesApplyNextTurn,
    modeChangePending,
    supportsPermissionMode,
    supportsThinkingToggle,
    canAttach,
    attachmentCount: attachments.length,
    onAttachClick: () => fileInputRef.current?.click(),
    voiceButtonRef,
    onVoiceTranscript: voiceProps.onTranscript,
    onInterimTranscript: voiceProps.onInterimTranscript,
    onListeningStart: voiceProps.onListeningStart,
    onListeningStop: voiceProps.onListeningStop,
    onPendingSpeechChange: voiceProps.onPendingSpeechChange,
    onTranscriptionSettled: voiceProps.onTranscriptionSettled,
    voiceDisabled: disabled,
    getTranscriptionContext: voiceProps.getTranscriptionContext,
    slashCommands,
    onSelectSlashCommand: handleSlashCommand,
    onBtwClick: onBtwShortcut ? handleBtwClick : undefined,
    btwActive,
    btwHasAsides,
    btwToolbarMode,
    thinkingProvider,
    thinkingModel,
    liveThinkingSelection,
    contextRequestedModel,
    contextUsage,
    lastActivityAt,
    positionTimestampMs,
    positionTimestampStore,
    sessionLiveness,
    providerRuntimeStatus,
    showSteerNowMode: supportsSteerNow && hasActiveDualActions,
    steerNowEnabled,
    onToggleSteerNow: toggleSteerNow,
    onSwapEnterAction: toggleEnterActionKind,
    isRunning,
    isThinking,
    onStop,
    onDone,
    doneTitle,
    ...buildToolbarDeliveryProps({
      t,
      forkSummaryMode,
      questionActionLabel,
      newSessionOptionsOpen: newSessionOptionsMode !== null,
      hasActiveDualActions,
      effectivePrimaryActionKind,
      topicShiftSupported,
      canQueue: !!onQueue,
      canProjectQueue: !!onProjectQueue,
      canProjectQueueNewSession: !!onProjectQueueNewSession,
      hasNewSessionTarget: !!projectQueueNewSessionTarget,
      openNewSessionOptions,
      openImmediateNewSessionOptions,
      delivery,
    }),
    canForkAfterSummary: !!onForkSummaryShortcut,
    canSend: canSubmit,
    speechMessagePrefix: manualDeliverySpeechPrefix,
    primarySpeechMessagePrefix: manualDeliverySpeechPrefix,
    disabled,
  };

  const composer = (
    <div
      className={`${styles.messageInputWrapper}${fullPane ? ` ${styles.fullPane}` : ""}`}
      data-message-input-wrapper
      data-composer-full-pane={fullPane ? "true" : undefined}
      onKeyDownCapture={handleComposerKeyDown}
    >
      <DraftSyncNotice draftKey={draftKey} sessionId={sessionId} />
      {attachmentPanelOpen && onAttach && (
        <ComposerRecents
          scope={historyScope}
          onFiles={onAttach}
          uploadsOpen
          onUploadsClose={() => setAttachmentPanelOpen(false)}
          onBrowse={() => fileInputRef.current?.click()}
          onMemo={canRecordAudioMemo ? openAudioMemo : undefined}
          disabled={disabled}
        />
      )}
      {!composerIsEmpty && (
        <ComposerClearButton disabled={disabled} onClear={clearComposer} />
      )}
      {!externalCollapsed && (
        <ComposerSizeToggles
          userCollapsed={userCollapsed}
          onToggleCollapsed={() => setUserCollapsed(!userCollapsed)}
          fullPane={fullPane}
          onToggleFullPane={toggleFullPane}
        />
      )}
      <div
        className={composerShellClassName(collapsed, collapsedControls)}
        data-message-input
        data-message-input-collapsed={collapsed || undefined}
        data-composer-shell="true"
        data-collapsed-leading-microphone={
          collapsedControls.showMicrophone || undefined
        }
      >
        <SpeechDraftField
          interimDisplayTranscript={interimDisplayTranscript}
          interimInsertion={interimInsertion}
          interimTranscript={interimTranscript}
        >
          <textarea
            data-draft-key={draftKey}
            key={textareaImeGeneration}
            ref={textareaRef}
            data-composer-input
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            value={text}
            onBeforeInput={noteBeforeInput}
            onChange={handleTextareaChange}
            onBlur={() => {
              fileCompletion.onBlur();
              fileViewCompletion.onBlur();
              cancelRecallDrawer();
              controls.flushDraft();
              noteTextareaBlur();
            }}
            onFocus={() => {
              fileCompletion.onFocus();
              fileViewCompletion.onFocus();
              noteTextareaFocus();
              revealCollapsedTextareaCursor();
            }}
            onKeyDown={handleKeyDown}
            onSelect={handleTextareaSelect}
            onPointerUp={handleTextareaSelectionTarget}
            onClick={handleTextareaClickTarget}
            onKeyUp={handleTextareaSelectionTarget}
            onCut={clearSpeechSelectionTarget}
            onCopy={clearSpeechSelectionTarget}
            onPaste={(event) => {
              clearSpeechSelectionTarget();
              handlePaste(event);
            }}
            enterKeyHint="enter"
            placeholder={
              externalCollapsed
                ? t("messageInputContinueAbove")
                : forkSummaryMode
                  ? forkSummaryMode.placeholder
                  : placeholder
            }
            disabled={disabled}
            rows={collapsed ? 1 : 3}
          />
        </SpeechDraftField>

        <ProjectFileCompletionMenu
          completion={fileCompletion}
          spans={fileCompletion.spans}
        />
        <FileViewCompletionSheet
          completion={fileViewCompletion}
          onGoToTurn={turnRecall?.onGoToTurn}
        />
        <ComposerInvocationStatus
          bangCompletion={bangCompletion}
          slashCompletion={slashCompletion}
        />

        <ComposerBangMenu
          completion={bangCompletion}
          onAccept={(item) => {
            applyBangMenuItem(item);
            textareaRef.current?.focus();
          }}
        />

        <ComposerSlashMenu
          completion={slashCompletion}
          onSelectCommand={handleSlashCommand}
          onSelectArgument={handleSlashArgumentCompletion}
        />

        {recallDrawer && (
          <ComposerRecallMenu
            matches={recallDrawer.matches}
            activeIndex={recallDrawer.index}
            showGoTo={!!turnRecall?.onGoToTurn}
            onHighlight={highlightRecallEntry}
            onAccept={acceptRecallEntry}
            onGoTo={goToRecallTurn}
          />
        )}

        {collapsed && (
          <ComposerCollapsedActions
            controls={collapsedControls}
            action={describeCollapsedAction(
              actionState,
              collapsedComposerButton,
              delivery,
            )}
            voiceRef={sharedVoiceRef}
            voiceProps={voiceProps}
            disabled={disabled}
            canSubmit={canSubmit}
          />
        )}

        {correctionActive && (
          <CorrectionDraftNotice onCancel={onCancelCorrection} />
        )}

        {draftNotice}

        {!collapsed && forkSummaryMode && (
          <ForkSummaryDraftNotice mode={forkSummaryMode} />
        )}

        {/* Attachment chips - show below textarea when not collapsed */}
        {!collapsed && hasNonTextComposerContent && (
          <ComposerAttachmentList
            attachments={attachments}
            uploadProgress={uploadProgress}
            projectId={projectId}
            draftHasText={text.length > 0}
            onRemoveAttachment={onRemoveAttachment}
          />
        )}

        {/* Hidden file input */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: "none" }}
          onChange={handleFileSelect}
        />

        {!collapsed && composerIsEmpty && promptSuggestion && (
          <ComposerPromptSuggestion
            suggestion={promptSuggestion}
            onDismiss={onDismissPromptSuggestion}
            onAccept={() => {
              const metadata = buildSubmissionMetadata("direct");
              onDismissPromptSuggestion?.();
              onSend(promptSuggestion, metadata);
              textareaRef.current?.focus();
            }}
          />
        )}

        {!collapsed && showMobileKeyboardCompact && !newSessionOptionsMode && (
          <ComposerKeyboardActions
            toolbarProps={toolbarProps}
            visibility={toolbarVisibility}
            moreOpen={mobileKeyboardMoreOpen}
            onToggleMore={toggleMobileKeyboardMore}
            voiceRef={sharedVoiceRef}
            voiceProps={voiceProps}
            waveformActive={keyboardWaveformActive}
            onWaveformActiveChange={setKeyboardWaveformActive}
            disabled={disabled}
            speechPrefix={manualDeliverySpeechPrefix}
            forkMode={!!forkSummaryMode}
            forkWithoutSummary={!!forkSummaryMode?.onSubmitWithoutSummary}
            supportsSteering={supportsSteering}
            canProjectQueue={!!onProjectQueue}
            canProjectQueueNewSession={!!onProjectQueueNewSession}
            projectQueueShortcutAvailable={projectQueueShortcutAvailable}
            primaryAction={describeKeyboardPrimaryAction(actionState)}
            alternateAction={describeKeyboardAlternateAction(
              actionState,
              delivery,
            )}
            delivery={delivery}
            hasBangQuery={bangCompletion.bangQuery !== null}
            onBangTabComplete={performBangTabComplete}
            canRecall={
              !!turnRecall?.entries.length &&
              !hasNonTextComposerContent &&
              !recallDrawer
            }
            onOpenRecall={openRecallDrawer}
          />
        )}

        {!collapsed && !showMobileKeyboardCompact && (
          <MessageInputToolbar {...toolbarProps} />
        )}
        {!collapsed &&
          newSessionOptionsMode &&
          projectQueueNewSessionTarget && (
            <NewSessionQueueOptions
              initial={projectQueueNewSessionTarget}
              primaryDelivery={newSessionOptionsMode}
              formRef={newSessionOptionsFormRef}
              disabled={!canSubmit || disabled}
              onSubmit={delivery.queueNewSessionAtChosenTarget}
              onClose={closeNewSessionOptions}
            />
          )}
      </div>
    </div>
  );
  if (audioMemoOpen && onAttachAudioMemo) {
    return (
      <AudioMemoPanel
        projectId={projectId}
        sessionId={sessionId}
        onCancel={() => setAudioMemoOpen(false)}
        onCommit={async (file, transcript) => {
          const draft = controls.getDraft();
          const metadata = buildSubmissionMetadata(
            getAudioMemoDeliveryIntent(effectivePrimaryActionKind),
          );
          await onAttachAudioMemo(file);
          const message = composeAudioMemoMessage(draft, transcript, t);
          controls.setDraft(message);
          controls.clearInput();
          resetCompositionMetadata();
          onSend(message, metadata);
          setAudioMemoOpen(false);
        }}
      />
    );
  }
  return (
    <>
      {showQuestionAsideHint && (
        <QuestionAsideHint mobile={hasCoarsePointer()} />
      )}
      {composer}
    </>
  );
}
