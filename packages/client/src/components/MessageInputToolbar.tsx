export type { LivenessDisplay } from "./composerToolbarStatus";
import {
  ToolbarStatusAges,
  type ToolbarStatusControl,
} from "./ComposerToolbarStatusAges";
import { useSourceContextMenu } from "./SourceContextMenu";
import { useEscapeInterruptDisabled } from "../hooks/useEscapeInterruptDisabled";
import type {
  ProviderRuntimeStatus,
  SessionLivenessSnapshot,
  SlashCommand,
} from "@yep-anywhere/shared";
import { DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED } from "@yep-anywhere/shared";
import type { CSSProperties, MouseEvent, RefObject } from "react";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { AsyncQuestionsButton } from "./AsyncQuestionsButton";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalRenderModeContext } from "../contexts/RenderModeContext";
import { useOptionalToastContext } from "../contexts/ToastContext";
import {
  type EffortLevel,
  type ThinkingMode,
  useModelSettings,
} from "../hooks/useModelSettings";
import { useBrowserDebugLease } from "../hooks/useBrowserDebugLease";
import { useConversationView } from "../hooks/useConversationView";
import { useSpeechSourceRuntime } from "../hooks/useSpeechSourceRuntime";
import {
  type MessageInputToolbarLayoutRefs,
  useMeasuredComposerOverflow,
} from "../hooks/useMessageInputToolbarLayout";
import { useTooltipMode } from "../hooks/useTooltipAppearance";
import { useProviders } from "../hooks/useProviders";
import { useRelativeNow } from "../hooks/useRelativeNow";
import {
  DEFAULT_SESSION_TOOLBAR_PRIORITY,
  type SessionToolbarPriority,
  type SessionToolbarVisibility,
  type SessionToolbarVisibilityKey,
  useSessionToolbarPresence,
} from "../hooks/useSessionToolbarPresence";
import { useVersion } from "../hooks/useVersion";
import {
  DEFAULT_WAVEFORM_BUTTON_BACKGROUND_OPACITY_PERCENT,
  useWaveformButtonBackgroundOpacity,
} from "../hooks/useWaveformButtonBackgroundOpacity";
import { useI18n } from "../i18n";
import type { BtwToolbarMode } from "../lib/btwAsideRouting";
import {
  sessionViewerShowsBottomController,
  sessionViewerUsesRightPane,
} from "../lib/sessionViewerPlacement";
import { useSessionViewerController } from "../lib/sessionViewerController";
import type { SessionViewerControllerState } from "../lib/sessionViewerTypes";
import { getPermissionModeOptions } from "../lib/permissionModes";

import {
  SESSION_ISEARCH_GUIDE_EVENT,
  type SessionIsearchGuideState,
  type SessionIsearchScope,
} from "../lib/sessionIsearchGuide";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import { DEFAULT_SPEECH_METHOD } from "../lib/speechProviders/methods";
import type {
  SpeechTranscriptionContext,
  SpeechTranscriptionResultMetadata,
  SpeechTranscriptionSettlement,
} from "../lib/speechProviders/SpeechProvider";
import type { SpeechCommitOutcome } from "../lib/speechDraftTransaction";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import type { ContextUsage, PermissionMode } from "../types";
import type { ToolbarThinkingControl } from "./ThinkingToolbarControl";
import type { ToolbarBrowserDebugControl } from "./ComposerToolbarBrowserDebug";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import { ToolbarOverflowMenu } from "./ComposerToolbarOverflowMenu";
import { ToolbarBtwButton } from "./ComposerToolbarBtwButton";
import { ToolbarContextUsage } from "./ComposerToolbarContextUsage";
import {
  ToolbarDeliveryActions,
  ToolbarStopButton,
} from "./ComposerToolbarDeliveryActions";
import {
  ToolbarMicrophone,
  type ToolbarSpeechControl,
} from "./ComposerToolbarMicrophone";
import {
  type ToolbarAttachmentControl,
  type ToolbarConversationViewControl,
  type ToolbarDoneControl,
  type ToolbarModeControl,
  type ToolbarRenderModeControl,
  ToolbarSessionOptions,
  type ToolbarSlashControl,
} from "./ComposerToolbarSessionOptions";
import {
  type ToolbarShortcutsControl,
  ToolbarShortcutsHelp,
} from "./ComposerToolbarShortcutsHelp";
import { ToolbarTranscriptSearchButton } from "./ComposerToolbarTranscriptSearch";
import { ToolbarHidePopover } from "./ComposerToolbarHidePopover";
import { SpeechWaveform } from "./SpeechWaveform";
import { SessionViewerToolbarController } from "./SessionViewerToolbarController";
import type {
  SpeechCycleSettlement,
  SpeechPendingKind,
  VoiceInputButtonRef,
} from "./VoiceInputButton";
import {
  createToolbarBtwControl,
  createToolbarProjectQueueControl,
  describeToolbarPrimaryAction,
} from "./composerToolbarActions";
import {
  describeToolbarDeliveryMembership,
  getToolbarMembershipLayoutKey,
  hasCollapsibleToolbarControls,
} from "./composerToolbarMembership";
import {
  ToolbarPendingApproval,
  type ToolbarPendingApprovalControl,
} from "./ComposerToolbarPendingApproval";
import {
  createEffectiveToolbarPriority,
  createToolbarControlPlacement,
} from "./composerToolbarPlacement";
import { describeToolbarStatusPresentation } from "./composerToolbarStatusPresentation";
import {
  getCompactStatusLayoutKey,
  getInitialCompactStatusMode,
  useCompactStatusMeasurement,
} from "../hooks/useCompactStatusMode";
import {
  useNewSessionQueueLongPress,
  useShortcutSettingsLongPress,
} from "../hooks/useToolbarLongPress";
import { useToolbarBrowserDebugControl } from "../hooks/useToolbarBrowserDebugControl";
import { useToolbarQuickHide } from "../hooks/useToolbarQuickHide";
import { useToolbarSpeechMethod } from "../hooks/useToolbarSpeechMethod";
import { useToolbarStatusControl } from "../hooks/useToolbarStatusControl";
import {
  useToolbarThinkingActions,
  useToolbarThinkingOptions,
} from "../hooks/useToolbarThinkingOptions";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

export interface MessageInputToolbarProps {
  onAttachmentPanel?: () => void;
  onRecordAudioMemo?: () => void;
  /** Canonical YA session id represented by this composer. */
  sessionId?: string;
  // Mode selector
  mode?: PermissionMode;
  onModeChange?: (mode: PermissionMode) => void;
  modeChangesApplyNextTurn?: boolean;
  modeChangePending?: boolean;

  // Provider capability flags (default to true for backwards compatibility)
  supportsPermissionMode?: boolean;
  supportsThinkingToggle?: boolean;

  // Attachments
  canAttach?: boolean;
  attachmentCount?: number;
  onAttachClick?: () => void;

  // Voice input
  voiceButtonRef?: RefObject<VoiceInputButtonRef | null>;
  onVoiceTranscript?: (
    transcript: string,
    metadata?: SpeechTranscriptionResultMetadata,
  ) => SpeechCommitOutcome | undefined;
  onInterimTranscript?: (transcript: string) => void;
  onListeningStart?: () => void;
  onListeningStop?: () => boolean | undefined;
  onPendingSpeechChange?: (
    kind: SpeechPendingKind | null,
    settlement?: SpeechCycleSettlement,
  ) => void;
  onTranscriptionSettled?: (settlement: SpeechTranscriptionSettlement) => void;
  voiceDisabled?: boolean;
  getTranscriptionContext?: () => SpeechTranscriptionContext | undefined;

  // Slash commands
  slashCommands?: SlashCommand[];
  onSelectSlashCommand?: (command: SlashCommand) => void;
  onBtwClick?: () => void;
  btwActive?: boolean;
  btwHasAsides?: boolean;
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
  /**
   * YA model id (launch alias) used to key the context quick-edit's per-model
   * compaction threshold. Distinct from `thinkingModel` (the reported model);
   * falls back to it when absent. See topics/provider-abstraction.md.
   */
  contextRequestedModel?: string;

  // Context usage
  contextUsage?: ContextUsage;
  /** Last session activity timestamp for stale composer liveness display. */
  lastActivityAt?: string | null;
  /** Hovered or scrolled transcript position timestamp for the status line. */
  positionTimestampMs?: number | null;
  /** Latest-wins transcript position source for the status line. */
  positionTimestampStore?: TranscriptPositionStore;
  /** Server-derived provider/session liveness evidence. */
  sessionLiveness?: SessionLivenessSnapshot | null;
  /** Provider-owned retry/failure status for the active turn. */
  providerRuntimeStatus?: ProviderRuntimeStatus;
  /** Whether the provider exposes a soft-immediate steer lane. */
  showSteerNowMode?: boolean;
  /** Whether steering uses the soft-immediate lane for future sends. */
  steerNowEnabled?: boolean;
  /** Toggle soft-immediate steering for future steer sends. */
  onToggleSteerNow?: () => void;
  /** The action currently bound to Enter in dual-action steering sessions. */
  enterActionKind?: "steer" | "queue";
  /** Whether Enter and Ctrl+Enter may be swapped. */
  canSwapEnterAction?: boolean;
  /** Swap Enter and Ctrl+Enter in dual-action steering sessions. */
  onSwapEnterAction?: () => void;

  // Actions
  isRunning?: boolean;
  isThinking?: boolean;
  onStop?: (source: "button") => void;
  onDone?: () => void;
  doneTitle?: string;
  onSend?: () => void;
  /** Queue a deferred message. Only provided when agent is running. */
  onQueue?: () => void;
  /** Queue through the project-level idle gate. Hidden unless opted in. */
  onProjectQueue?: () => void;
  /** Queue the draft as a new session after the project becomes idle. */
  onProjectQueueNewSession?: () => void;
  /** Right-click/long-press on the new-session action: choose its target. */
  onProjectQueueNewSessionOptions?: () => void;
  /** Queue the draft as this session's next topic once the agent is done. */
  onTopicShift?: () => void;
  onSendOptions?: () => void;
  /** Steer the current turn. Used as the alternate action when Enter queues. */
  onSteer?: () => void;
  primaryActionKind?: "send" | "steer" | "queue";
  sendOverride?: {
    label: string;
    tooltip: string;
    icon: string;
  };
  sendAlternate?: {
    label: string;
    tooltip: string;
    icon: string;
    onClick: () => void;
  };
  canForkAfterSummary?: boolean;
  canSend?: boolean;
  /** Exact prefix this delivery will prepend, or null for an unchanged payload. */
  speechMessagePrefix?: string | null;
  /** Primary-action override for local-only composer commands. */
  primarySpeechMessagePrefix?: string | null;
  disabled?: boolean;
  /** Keep toolbar utilities/settings but omit the ordinary primary/alternate actions. */
  hidePrimaryDeliveryActions?: boolean;
  /** Keep the live mic outside this toolbar instance. */
  hideVoiceInput?: boolean;

  // Pending approval indicator
  pendingApproval?: ToolbarPendingApprovalControl;
}

export interface MessageInputToolbarViewProps {
  t: ToolbarTranslate;
  refs?: MessageInputToolbarLayoutRefs;
  visibility: SessionToolbarVisibility;
  onHideControl?: (key: SessionToolbarVisibilityKey) => void;
  /** Per-control narrowing priority; defaults to the built-in tiers when absent. */
  priority?: SessionToolbarPriority;
  isCompactStatusMode?: boolean;
  modeControl?: ToolbarModeControl | null;
  attachmentControl: ToolbarAttachmentControl;
  slashControl?: ToolbarSlashControl | null;
  thinkingControl?: ToolbarThinkingControl | null;
  renderModeControl?: ToolbarRenderModeControl | null;
  conversationViewControl?: ToolbarConversationViewControl | null;
  browserDebugControl?: ToolbarBrowserDebugControl | null;
  doneControl?: ToolbarDoneControl | null;
  speechControl?: ToolbarSpeechControl | null;
  speechWaveformActive?: boolean;
  speechWaveformPreview?: boolean;
  waveformButtonBackgroundOpacityPercent?: number;
  fileViewerController?: SessionViewerControllerState | null;
  statusControl?: ToolbarStatusControl | null;
  pendingApproval?: MessageInputToolbarProps["pendingApproval"];
  shortcutsControl: ToolbarShortcutsControl;
  actionsControl: ToolbarActionsControl;
  hidePrimaryDeliveryActions?: boolean;
}

export function MessageInputToolbarView({
  t,
  refs,
  visibility,
  onHideControl,
  priority,
  isCompactStatusMode = false,
  modeControl,
  attachmentControl,
  slashControl,
  thinkingControl,
  renderModeControl,
  conversationViewControl,
  browserDebugControl,
  doneControl,
  speechControl,
  speechWaveformActive = false,
  speechWaveformPreview = false,
  waveformButtonBackgroundOpacityPercent = DEFAULT_WAVEFORM_BUTTON_BACKGROUND_OPACITY_PERCENT,
  fileViewerController = null,
  statusControl,
  pendingApproval,
  shortcutsControl,
  actionsControl,
  hidePrimaryDeliveryActions = false,
}: MessageInputToolbarViewProps) {
  const { escapeInterruptDisabled, setEscapeInterruptDisabled } =
    useEscapeInterruptDisabled();
  const stopMenu = useSourceContextMenu(t, {
    menu: t("toolbarStopOptions"),
  });
  const asyncQuestions = useAsyncQuestions();
  const hasAsyncQuestions =
    (asyncQuestions?.questions.length ?? 0) > 0 &&
    asyncQuestions?.reminderTurns !== 0;
  const tooltipMode = useTooltipMode();
  const {
    hidePopover,
    closeHidePopover,
    handleToolbarTouchStartCapture,
    handleToolbarContextMenuCapture,
  } = useToolbarQuickHide(onHideControl);
  const normalizedWaveformButtonBackgroundOpacity = Math.min(
    100,
    Math.max(0, waveformButtonBackgroundOpacityPercent),
  );
  const waveformBackdropActive = speechWaveformActive;
  const waveformBackdropStyle = waveformBackdropActive
    ? ({
        "--waveform-control-surface-opacity": `${normalizedWaveformButtonBackgroundOpacity}%`,
      } as CSSProperties)
    : undefined;
  const controlPriority = priority ?? DEFAULT_SESSION_TOOLBAR_PRIORITY;
  const effectivePriority = createEffectiveToolbarPriority(
    controlPriority,
    !!fileViewerController,
  );
  const {
    livenessDisplay,
    providerRuntimeDisplay,
    showLivenessChip,
    showPositionChip,
    showLastActivityChip,
    showProviderRuntimeChip,
    showToolbarStatus,
    applyStatusFloats,
  } = describeToolbarStatusPresentation(
    statusControl,
    visibility,
    isCompactStatusMode,
  );
  const delivery = describeToolbarDeliveryMembership(
    visibility,
    actionsControl,
    hidePrimaryDeliveryActions,
  );
  const {
    showSendButton,
    showStopButton,
    showCurrentSessionProjectQueueButton,
    showNewSessionProjectQueueButton,
    showProjectQueueButton,
    showTopicShiftButton,
    canToggleSteerNow,
    showActionsControl,
  } = delivery;
  const membership = {
    visibility,
    modeControl,
    slashControl,
    thinkingControl,
    renderModeControl,
    conversationViewControl,
    browserDebugControl,
    doneControl,
    statusControl,
    actionsControl,
    showToolbarStatus,
    hasAsyncQuestions,
    delivery,
  };
  const hasBottomOverflowControls = hasCollapsibleToolbarControls(
    membership,
    (key) => effectivePriority(key) !== "pin",
  );
  const bottomOverflowLayoutKey = getToolbarMembershipLayoutKey(
    {
      ...membership,
      speechControl,
      speechWaveformActive,
      hidePrimaryDeliveryActions,
      pendingApproval,
      fileViewerActive: !!fileViewerController,
    },
    effectivePriority,
  );
  const [bottomOverflowOpen, setBottomOverflowOpen] = useState(false);
  const questionMenuWasOpen = useRef(false);
  useEffect(() => {
    if (questionMenuWasOpen.current && !asyncQuestions?.menuOpen)
      setBottomOverflowOpen(false);
    questionMenuWasOpen.current = asyncQuestions?.menuOpen === true;
  }, [asyncQuestions?.menuOpen]);
  const {
    tier: bottomOverflowTier,
    hiddenControls,
    setToolbarRef,
  } = useMeasuredComposerOverflow({
    priority: controlPriority,
    pinOnlyMicrophone: !!fileViewerController,
    layoutKey: bottomOverflowLayoutKey,
    hasControls: hasBottomOverflowControls,
    refs,
  });
  const showBottomOverflow =
    hasBottomOverflowControls &&
    (bottomOverflowTier !== "none" || hasAsyncQuestions);
  const {
    openShortcutSettings,
    startShortcutsLongPress,
    clearShortcutsLongPress,
  } = useShortcutSettingsLongPress(shortcutsControl);
  const newSessionQueueLongPress = useNewSessionQueueLongPress();
  const coveringViewerOpen =
    fileViewerController &&
    !sessionViewerUsesRightPane(fileViewerController) &&
    !fileViewerController.minimized;
  const handleToolbarClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (!coveringViewerOpen) return;
    if (!(event.target instanceof Element)) return;
    const action = event.target.closest(
      "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [role='button']:not([aria-disabled='true'])",
    );
    if (!action || !event.currentTarget.contains(action)) return;
    fileViewerController.minimize();
  };

  const placement = createToolbarControlPlacement(
    effectivePriority,
    hiddenControls,
  );
  const { toolbarControlMarker, inlineTierClass } = placement;
  const sessionOptions = {
    t,
    visibility,
    onHideControl,
    modeControl,
    attachmentControl,
    slashControl,
    thinkingControl,
    renderModeControl,
    conversationViewControl,
    browserDebugControl,
    doneControl,
  };
  const statusAges = {
    t,
    toolbarControlMarker,
    showToolbarStatus,
    livenessDisplay,
    providerRuntimeDisplay,
    statusControl,
    showLivenessChip,
    showProviderRuntimeChip,
    showPositionChip,
    showLastActivityChip,
  };
  const projectQueueButtons = {
    t,
    actionsControl,
    showProjectQueueButton,
    showCurrentSessionProjectQueueButton,
    showNewSessionProjectQueueButton,
    ...newSessionQueueLongPress,
  };

  return (
    <div
      ref={setToolbarRef}
      className={`${toolbarModuleStyles.messageInputToolbar}${applyStatusFloats ? ` ${toolbarModuleStyles.statusFloats}` : ""}${fileViewerController ? ` ${toolbarModuleStyles.fileViewerControllerActive}` : ""}${coveringViewerOpen ? ` ${toolbarModuleStyles.fileViewerOpen}` : ""}${waveformBackdropActive ? ` ${toolbarModuleStyles.waveformBackdropActive}` : ""}`}
      data-message-input-toolbar
      data-overflow-tier={bottomOverflowTier}
      data-status-floats={applyStatusFloats || undefined}
      data-waveform-button-background-opacity={
        waveformBackdropActive
          ? normalizedWaveformButtonBackgroundOpacity
          : undefined
      }
      style={waveformBackdropStyle}
      onClickCapture={handleToolbarClickCapture}
      onContextMenuCapture={handleToolbarContextMenuCapture}
      onTouchStartCapture={handleToolbarTouchStartCapture}
    >
      <div
        className={`${toolbarModuleStyles.waveformRegion}${speechWaveformPreview ? ` ${toolbarModuleStyles.waveformPreviewRegion}` : ""}`}
      >
        <div
          ref={refs?.left}
          className={toolbarModuleStyles.messageInputLeft}
          data-message-input-left
        >
          <ToolbarSessionOptions
            {...sessionOptions}
            toolbarControlMarker={toolbarControlMarker}
            inlineTierClass={inlineTierClass}
          />
          <ToolbarMicrophone
            t={t}
            visibility={visibility}
            speechControl={speechControl}
            selectedSpeechMethod={speechControl?.selectedMethod ?? null}
            toolbarControlMarker={toolbarControlMarker}
          />
        </div>
        {fileViewerController && (
          <SessionViewerToolbarController
            controller={fileViewerController}
            t={t}
            waveformButtonBackgroundOpacityPercent={
              waveformBackdropActive
                ? normalizedWaveformButtonBackgroundOpacity
                : undefined
            }
          />
        )}
        {speechWaveformActive && (
          <SpeechWaveform preview={speechWaveformPreview} />
        )}
      </div>
      <ToolbarStatusAges
        {...statusAges}
        className={
          visibility.sessionStatus
            ? inlineTierClass(
                "sessionStatus",
                toolbarModuleStyles.composerStatusAges,
              )
            : toolbarModuleStyles.composerStatusAges
        }
        containerRef={refs?.status}
      />
      {showBottomOverflow && (
        <ToolbarOverflowMenu
          {...sessionOptions}
          statusAges={statusAges}
          shortcutsControl={shortcutsControl}
          openShortcutSettings={openShortcutSettings}
          startShortcutsLongPress={startShortcutsLongPress}
          clearShortcutsLongPress={clearShortcutsLongPress}
          actionsControl={actionsControl}
          canToggleSteerNow={canToggleSteerNow}
          showTopicShiftButton={showTopicShiftButton}
          projectQueueButtons={projectQueueButtons}
          bottomOverflowOpen={bottomOverflowOpen}
          setBottomOverflowOpen={setBottomOverflowOpen}
          {...placement}
        />
      )}
      <div
        ref={refs?.actions}
        className={toolbarModuleStyles.messageInputActions}
        data-message-input-actions
      >
        <AsyncQuestionsButton compact={bottomOverflowTier} />
        {pendingApproval && (
          <ToolbarPendingApproval t={t} pendingApproval={pendingApproval} />
        )}
        <ToolbarTranscriptSearchButton
          t={t}
          className={`${inlineTierClass("transcriptSearch")} ${toolbarModuleStyles.transcriptSearchButton}`}
          visibility={visibility}
          shortcutsControl={shortcutsControl}
          setBottomOverflowOpen={setBottomOverflowOpen}
          toolbarControlMarker={toolbarControlMarker}
        />
        {visibility.shortcutsHelp && (
          <ToolbarShortcutsHelp
            t={t}
            shortcutsControl={shortcutsControl}
            escapeInterruptDisabled={escapeInterruptDisabled}
            openShortcutSettings={openShortcutSettings}
            startShortcutsLongPress={startShortcutsLongPress}
            clearShortcutsLongPress={clearShortcutsLongPress}
            toolbarControlMarker={toolbarControlMarker}
            inlineTierClass={inlineTierClass}
          />
        )}
        <ToolbarContextUsage
          className={inlineTierClass(
            "contextUsage",
            toolbarModuleStyles.contextToolbarControl,
          )}
          visibility={visibility}
          actionsControl={actionsControl}
          toolbarControlMarker={toolbarControlMarker}
        />
        <ToolbarBtwButton
          className={inlineTierClass(
            "btw",
            toolbarModuleStyles.btwToolbarButton,
            actionsControl.btw?.pressed ? toolbarModuleStyles.active : "",
            actionsControl.btw?.mode === "focus-existing"
              ? toolbarModuleStyles.hasAsides
              : "",
          )}
          visibility={visibility}
          actionsControl={actionsControl}
          toolbarControlMarker={toolbarControlMarker}
        />
        <ToolbarStopButton
          t={t}
          actionsControl={actionsControl}
          showStopButton={showStopButton}
          stopMenu={stopMenu}
          escapeInterruptDisabled={escapeInterruptDisabled}
          setEscapeInterruptDisabled={setEscapeInterruptDisabled}
        />
        <ToolbarDeliveryActions
          t={t}
          actionsControl={actionsControl}
          hidePrimaryDeliveryActions={hidePrimaryDeliveryActions}
          showActionsControl={showActionsControl}
          showSendButton={showSendButton}
          showTopicShiftButton={showTopicShiftButton}
          canToggleSteerNow={canToggleSteerNow}
          projectQueueButtons={projectQueueButtons}
          tooltipMode={tooltipMode}
          {...placement}
        />
      </div>
      {stopMenu.menu}
      {hidePopover && onHideControl && (
        <ToolbarHidePopover
          state={hidePopover}
          t={t}
          onClose={closeHidePopover}
          onHide={onHideControl}
        />
      )}
    </div>
  );
}

export function MessageInputToolbar({
  onAttachmentPanel,
  onRecordAudioMemo,
  sessionId,
  mode = "default",
  onModeChange,
  modeChangesApplyNextTurn,
  modeChangePending,
  supportsPermissionMode = true,
  supportsThinkingToggle = true,
  canAttach,
  attachmentCount = 0,
  onAttachClick,
  voiceButtonRef,
  onVoiceTranscript,
  onInterimTranscript,
  onListeningStart,
  onListeningStop,
  onPendingSpeechChange,
  onTranscriptionSettled,
  voiceDisabled,
  getTranscriptionContext,
  slashCommands = [],
  onSelectSlashCommand,
  onBtwClick,
  btwActive = false,
  btwHasAsides = false,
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
  showSteerNowMode = false,
  steerNowEnabled = false,
  onToggleSteerNow,
  enterActionKind,
  canSwapEnterAction = false,
  onSwapEnterAction,
  isRunning,
  isThinking,
  onStop,
  onDone,
  doneTitle,
  onSend,
  onQueue,
  onProjectQueue,
  onProjectQueueNewSession,
  onProjectQueueNewSessionOptions,
  onTopicShift,
  onSendOptions,
  onSteer,
  primaryActionKind,
  sendOverride,
  sendAlternate,
  canForkAfterSummary,
  canSend,
  speechMessagePrefix,
  primarySpeechMessagePrefix,
  disabled,
  hidePrimaryDeliveryActions = false,
  hideVoiceInput = false,
  pendingApproval,
}: MessageInputToolbarProps) {
  const { t } = useI18n();
  const showToast = useOptionalToastContext()?.showToast;
  const sessionViewerController = useSessionViewerController();
  const fileViewerController =
    sessionViewerController?.sessionId === (sessionId ?? "") &&
    sessionViewerShowsBottomController(sessionViewerController)
      ? sessionViewerController
      : null;
  const {
    thinkingMode,
    thinkingLevel,
    setThinkingMode,
    setEffortLevel,
    showThinking = "default",
    setShowThinking,
    voiceInputEnabled = true,
    speechMethod = "browser-native",
    hasStoredSpeechMethod = false,
    setSpeechMethod,
    speechSmartTurnSettings,
    setSpeechSmartTurnSettings,
  } = useModelSettings();
  const { version: versionInfo } = useVersion();
  const browserDebugLease = useBrowserDebugLease();
  const { relayTransport, relayedServerSpeechAvailable } =
    useSpeechSourceRuntime();

  const { providers } = useProviders();
  const {
    visibility: toolbarVisibility,
    priority: toolbarPriority,
    setControlPresence,
  } = useSessionToolbarPresence();
  const hideToolbarControl = useCallback(
    (key: SessionToolbarVisibilityKey) => setControlPresence(key, "hidden"),
    [setControlPresence],
  );
  const { waveformButtonBackgroundOpacityPercent } =
    useWaveformButtonBackgroundOpacity();
  const { conversationViewEnabled, setConversationViewEnabled } =
    useConversationView();
  const renderMode = useOptionalRenderModeContext();
  const nowMs = useRelativeNow();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutSettingsOpen, setShortcutSettingsOpen] = useState(false);
  const [isearchScope, setIsearchScope] = useState<SessionIsearchScope | null>(
    null,
  );
  const [speechCaptureActive, setSpeechCaptureActive] = useState(false);
  const lastNonOffThinkingModeRef =
    useRef<Exclude<ThinkingMode, "off">>("auto");
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarLeftRef = useRef<HTMLDivElement | null>(null);
  const toolbarStatusRef = useRef<HTMLDivElement | null>(null);
  const toolbarActionsRef = useRef<HTMLDivElement | null>(null);
  const selectedThinkingMode = liveThinkingSelection?.mode ?? thinkingMode;
  const selectedThinkingLevel = liveThinkingSelection?.level ?? thinkingLevel;
  const setSelectedThinkingMode =
    liveThinkingSelection?.onSetMode ?? setThinkingMode;
  const setSelectedEffortLevel =
    liveThinkingSelection?.onSetEffort ?? setEffortLevel;
  const [isCompactStatusMode, setIsCompactStatusMode] = useState(
    getInitialCompactStatusMode,
  );
  const {
    normalizedThinkingProvider,
    thinkingProviderInfo,
    thinkingModelInfo,
    thinkingEffortOptions,
    effectiveThinkingLevel,
    thinkingModeOptions,
    effectiveThinkingMode,
  } = useToolbarThinkingOptions({
    t,
    providers,
    thinkingProvider,
    thinkingModel,
    selectedThinkingMode,
    selectedThinkingLevel,
  });
  const permissionModeOptions = useMemo(
    () =>
      getPermissionModeOptions({
        model: thinkingModelInfo,
        currentMode: mode,
      }),
    [mode, thinkingModelInfo],
  );
  const hasThinkingModeOptions = thinkingModeOptions.some(
    (option) => option !== "off",
  );
  const statusControl = useToolbarStatusControl({
    t,
    nowMs,
    toolbarVisibility,
    isCompactStatusMode,
    lastActivityAt,
    positionTimestampMs,
    positionTimestampStore,
    sessionLiveness,
    providerRuntimeStatus,
  });
  const renderModeTitle =
    renderMode?.state === "rendered"
      ? t("toolbarRenderModeRendered")
      : renderMode?.state === "source"
        ? t("toolbarRenderModeSource")
        : t("toolbarRenderModeMixed");
  const conversationViewTitle = conversationViewEnabled
    ? t("toolbarConversationViewDisable")
    : t("toolbarConversationViewEnable");
  const browserDebugActive = browserDebugLease.phase === "active";
  const effectiveToolbarVisibility = useMemo(
    () =>
      browserDebugActive && !toolbarVisibility.browserDebug
        ? { ...toolbarVisibility, browserDebug: true }
        : toolbarVisibility,
    [browserDebugActive, toolbarVisibility],
  );
  const browserDebugControl = useToolbarBrowserDebugControl({
    t,
    browserDebugLease,
    sessionId,
    showToast,
  });
  const {
    effectivePrimaryActionKind,
    hasDualActions,
    sendTooltip,
    queueTooltip,
    primaryActionIcon,
    primaryActionLabel,
  } = describeToolbarPrimaryAction({
    t,
    onSend,
    onQueue,
    onSteer,
    primaryActionKind,
    sendOverride,
  });
  const projectQueueCtrlEnterEnabled =
    versionInfo?.clientDefaults?.projectQueueCtrlEnterEnabled ??
    DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED;
  const showProjectQueueShortcut = Boolean(
    toolbarVisibility.projectQueue &&
      onProjectQueue &&
      projectQueueCtrlEnterEnabled,
  );
  const canSwapDisplayedEnterAction =
    canSwapEnterAction && !showProjectQueueShortcut;
  const queueShortcutLabel = showProjectQueueShortcut
    ? t("toolbarShortcutProjectQueue")
    : canSwapDisplayedEnterAction && effectivePrimaryActionKind === "queue"
      ? t("toolbarShortcutSteerCurrentTurn")
      : t("toolbarShortcutQueueCurrentTurn");
  const showStopButton = !!(isRunning && onStop && isThinking && !canSend);
  const showSendButton = !!(onSend && (!showStopButton || canSend));
  const speechMethodControl = useToolbarSpeechMethod({
    versionInfo,
    microphoneVisible: toolbarVisibility.microphone,
    voiceInputEnabled,
    speechMethod,
    hasStoredSpeechMethod,
    setSpeechMethod,
    speechSmartTurnSettings,
    setSpeechSmartTurnSettings,
    relayTransport,
    relayedServerSpeechAvailable,
    voiceDisabled,
  });
  const layoutRefs = {
    toolbar: toolbarRef,
    left: toolbarLeftRef,
    status: toolbarStatusRef,
    actions: toolbarActionsRef,
  };

  const { toggleThinkingEnabled, setSelectedThinkingEffortMode } =
    useToolbarThinkingActions({
      lastNonOffThinkingModeRef,
      effectiveThinkingMode,
      thinkingModeOptions,
      liveThinkingSelection,
      setSelectedThinkingMode,
      setSelectedEffortLevel,
    });
  useCompactStatusMeasurement({
    compactStatusLayoutKey: getCompactStatusLayoutKey(
      statusControl,
      showStopButton,
      showSendButton,
    ),
    refs: layoutRefs,
    setIsCompactStatusMode,
  });

  useEffect(() => {
    const handleIsearchGuide = (event: Event) => {
      const detail = (event as CustomEvent<SessionIsearchGuideState>).detail;
      if (detail?.active) {
        setIsearchScope(detail.scope);
        return;
      }
      setIsearchScope(null);
      setShortcutsOpen(false);
    };

    window.addEventListener(SESSION_ISEARCH_GUIDE_EVENT, handleIsearchGuide);
    return () =>
      window.removeEventListener(
        SESSION_ISEARCH_GUIDE_EVENT,
        handleIsearchGuide,
      );
  }, []);
  const handleToolbarPendingSpeechChange = useCallback(
    (kind: SpeechPendingKind | null, settlement?: SpeechCycleSettlement) => {
      setSpeechCaptureActive(kind === "listening");
      onPendingSpeechChange?.(kind, settlement);
    },
    [onPendingSpeechChange],
  );

  return (
    <MessageInputToolbarView
      t={t}
      refs={layoutRefs}
      visibility={effectiveToolbarVisibility}
      onHideControl={hideToolbarControl}
      priority={toolbarPriority}
      isCompactStatusMode={isCompactStatusMode}
      fileViewerController={fileViewerController}
      modeControl={
        onModeChange && supportsPermissionMode
          ? {
              mode,
              onModeChange,
              modes: permissionModeOptions,
              changesApplyNextTurn: modeChangesApplyNextTurn,
              modeChangePending,
            }
          : null
      }
      attachmentControl={{
        onAttachmentPanel,
        onRecordAudioMemo,
        canAttach,
        attachmentCount,
        onAttachClick,
      }}
      slashControl={
        onSelectSlashCommand
          ? {
              commands: slashCommands,
              onSelectCommand: onSelectSlashCommand,
              disabled: voiceDisabled,
            }
          : null
      }
      thinkingControl={
        supportsThinkingToggle && hasThinkingModeOptions
          ? {
              mode: effectiveThinkingMode,
              modeOptions: thinkingModeOptions,
              level: effectiveThinkingLevel,
              effortOptions: thinkingEffortOptions,
              onSetMode: setSelectedThinkingMode,
              onSetEffort: setSelectedEffortLevel,
              onSetEffortMode: setSelectedThinkingEffortMode,
              onToggleEnabled: toggleThinkingEnabled,
              showThinking,
              onSetShowThinking: setShowThinking ?? (() => {}),
              provider: normalizedThinkingProvider,
            }
          : null
      }
      renderModeControl={
        renderMode
          ? {
              state: renderMode.state,
              title: renderModeTitle,
              onToggle: renderMode.toggleGlobalMode,
            }
          : null
      }
      conversationViewControl={{
        enabled: conversationViewEnabled,
        title: conversationViewTitle,
        onToggle: () => setConversationViewEnabled(!conversationViewEnabled),
      }}
      browserDebugControl={browserDebugControl}
      doneControl={
        onDone
          ? {
              onDone,
              title: doneTitle ?? t("syntheticDoneToolbarTitle"),
            }
          : null
      }
      speechControl={{
        ...speechMethodControl,
        voiceButton:
          !hideVoiceInput &&
          toolbarVisibility.microphone &&
          voiceButtonRef &&
          onVoiceTranscript &&
          onInterimTranscript
            ? {
                kind: "live",
                ref: voiceButtonRef,
                onTranscript: onVoiceTranscript,
                onInterimTranscript,
                onListeningStart,
                onListeningStop,
                onPendingSpeechChange: handleToolbarPendingSpeechChange,
                onTranscriptionSettled,
                showWaveform: toolbarVisibility.waveform,
                disabled: voiceDisabled,
                speechMethod: speechMethodControl.selectedMethod,
                getTranscriptionContext,
                smartTurn: speechMethodControl.smartTurnSettings,
              }
            : undefined,
      }}
      speechWaveformActive={
        toolbarVisibility.waveform &&
        speechCaptureActive &&
        speechMethodControl.selectedMethod !== DEFAULT_SPEECH_METHOD
      }
      waveformButtonBackgroundOpacityPercent={
        waveformButtonBackgroundOpacityPercent
      }
      statusControl={statusControl}
      pendingApproval={pendingApproval}
      shortcutsControl={{
        open: shortcutsOpen,
        isearchScope,
        setOpen: setShortcutsOpen,
        settingsOpen: shortcutSettingsOpen,
        setSettingsOpen: setShortcutSettingsOpen,
        hasDualActions,
        enterActionKind: enterActionKind ?? effectivePrimaryActionKind,
        canSwapEnterAction: canSwapDisplayedEnterAction,
        onSwapEnterAction,
        queueShortcutLabel,
        canForkAfterSummary,
      }}
      actionsControl={{
        disabled,
        voiceDisabled,
        contextUsage,
        contextModel: contextRequestedModel ?? thinkingModel,
        contextProvider: thinkingProviderInfo?.name,
        contextWindow: thinkingModelInfo?.contextWindow,
        contextSessionId: sessionId,
        btw: createToolbarBtwControl({
          t,
          onBtwClick,
          btwToolbarMode,
          btwActive,
          btwHasAsides,
        }),
        stop: showStopButton
          ? {
              onStop: () => onStop!("button"),
            }
          : null,
        send: showSendButton
          ? {
              onSend,
              onSendOptions,
              onSteer,
              canSend,
              primaryActionKind: effectivePrimaryActionKind,
              primaryActionLabel,
              tooltip: sendTooltip,
              icon: primaryActionIcon,
              speechMessagePrefix,
              primarySpeechMessagePrefix:
                primarySpeechMessagePrefix === undefined
                  ? speechMessagePrefix
                  : primarySpeechMessagePrefix,
              showSteerNowMode,
              steerNowEnabled,
              onToggleSteerNow,
              queue: {
                onQueue,
                onSteer,
                hasDualActions,
                queueTooltip,
              },
              alternate: sendAlternate,
            }
          : null,
        topicShift: onTopicShift ? { onTopicShift, canSend } : null,
        projectQueue: createToolbarProjectQueueControl({
          t,
          onProjectQueue,
          onProjectQueueNewSession,
          onProjectQueueNewSessionOptions,
          canSend,
          showProjectQueueShortcut,
        }),
      }}
      hidePrimaryDeliveryActions={hidePrimaryDeliveryActions}
    />
  );
}
