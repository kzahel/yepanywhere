import {
  describeSessionLiveness,
  describeLivenessSummary,
  getBtwTitle,
  isBtwPressed,
  LAST_ACTIVITY_TEXT_PREFIX_THRESHOLD_MS,
} from "./composerToolbarStatus";
export type { LivenessDisplay } from "./composerToolbarStatus";
import {
  ToolbarStatusAges,
  type ToolbarStatusControl,
} from "./ComposerToolbarStatusAges";
import { useSourceContextMenu } from "./SourceContextMenu";
import { useEscapeInterruptDisabled } from "../hooks/useEscapeInterruptDisabled";
import type {
  ModelInfo,
  ProviderRuntimeStatus,
  ProviderName,
  SessionLivenessSnapshot,
  SlashCommand,
} from "@yep-anywhere/shared";
import {
  DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED,
  VOICE_INPUT_CAPABILITY,
  hasServerCapabilityAdvertisement,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { CSSProperties, MouseEvent, RefObject } from "react";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { AsyncQuestionsButton } from "./AsyncQuestionsButton";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useOptionalRenderModeContext } from "../contexts/RenderModeContext";
import { useOptionalToastContext } from "../contexts/ToastContext";
import {
  type EffortLevel,
  type ThinkingMode,
  useModelSettings,
} from "../hooks/useModelSettings";
import { useBrowserXaiSttApiKey } from "../hooks/useBrowserXaiSttApiKey";
import { useBrowserDebugLease } from "../hooks/useBrowserDebugLease";
import { useConversationView } from "../hooks/useConversationView";
import { useSpeechSourceRuntime } from "../hooks/useSpeechSourceRuntime";
import {
  getComposerToolbarOverflowLayoutSignature,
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
  type ToolbarNarrowingPriority,
  useSessionToolbarPresence,
} from "../hooks/useSessionToolbarPresence";
import { useVersion } from "../hooks/useVersion";
import {
  DEFAULT_WAVEFORM_BUTTON_BACKGROUND_OPACITY_PERCENT,
  useWaveformButtonBackgroundOpacity,
} from "../hooks/useWaveformButtonBackgroundOpacity";
import { useI18n } from "../i18n";
import type { BtwToolbarMode } from "../lib/btwAsideRouting";
import { writeClipboardTextLater } from "../lib/clipboard";
import { BROWSER_DEBUG_LEASE_TTL_MS } from "../lib/browserDebugLease";
import {
  sessionViewerShowsBottomController,
  sessionViewerUsesRightPane,
} from "../lib/sessionViewerPlacement";
import {
  type SessionViewerControllerState,
  useSessionViewerController,
} from "../lib/sessionViewerController";
import {
  getEffortLevelOptions,
  getNextToggledThinkingMode,
  getThinkingModeOptions,
  resolveSupportedEffortLevel,
  resolveSupportedThinkingMode,
} from "../lib/effortLevels";
import {
  formatCompactRelativeAge,
  isStaleTimestamp,
  parseTimestampMs,
} from "../lib/messageAge";
import { normalizeProviderKey } from "../lib/modelIndicatorText";
import { describeProviderRuntimeStatus } from "../lib/providerRuntimeStatus";
import { getPermissionModeOptions } from "../lib/permissionModes";

import {
  SESSION_ISEARCH_GUIDE_EVENT,
  type SessionIsearchGuideState,
  type SessionIsearchScope,
} from "../lib/sessionIsearchGuide";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import {
  DEFAULT_SPEECH_METHOD,
  canSpeechMethodStream,
  getSpeechMethodCapabilities,
  getSpeechMethods,
  isBrowserNativeSpeechAvailable,
  isSpeechMethodId,
  resolveSpeechMethod,
  type SpeechMethodId,
} from "../lib/speechProviders/methods";
import type {
  SpeechSmartTurnSettings,
  SpeechTranscriptionContext,
  SpeechTranscriptionResultMetadata,
  SpeechTranscriptionSettlement,
} from "../lib/speechProviders/SpeechProvider";
import type { SpeechCommitOutcome } from "../lib/speechDraftTransaction";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import type { ContextUsage, PermissionMode } from "../types";
import type { FilterOption } from "./FilterDropdown";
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
import type { ToolbarControlMarker } from "./composerToolbarPlacement";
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
import {
  getToolbarControlTooltip,
  ToolbarHidePopover,
  type ToolbarHidePopoverState,
} from "./ComposerToolbarHidePopover";
import { SpeechWaveform } from "./SpeechWaveform";
import { SessionViewerToolbarController } from "./SessionViewerToolbarController";
import type {
  SpeechCycleSettlement,
  SpeechPendingKind,
  VoiceInputButtonRef,
} from "./VoiceInputButton";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

const subscribeToNoPositionStore = () => () => {};
const getNoPositionSnapshot = () => null;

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
  pendingApproval?: {
    type: "tool-approval" | "user-question";
    onExpand: () => void;
  };
}

const COMPACT_STATUS_QUERY = "(max-width: 600px)";

// Widening headroom required before measured-compact status mode releases;
// see updateCompactStatusMode for why exiting needs more than merely fitting.
const COMPACT_STATUS_EXIT_SLACK_PX = 72;

function getCompactStatusMatchMedia() {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return null;
  }
  return window.matchMedia(COMPACT_STATUS_QUERY);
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

const TOOLBAR_HIDE_TOUCH_CONTEXT_WINDOW_MS = 1_500;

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
  const [hidePopover, setHidePopover] =
    useState<ToolbarHidePopoverState | null>(null);
  const lastTouchAtRef = useRef(0);
  const closeHidePopover = useCallback(() => setHidePopover(null), []);
  const toolbarControlMarker = (
    key: SessionToolbarVisibilityKey,
    hasSpecialContextAction = false,
  ): ToolbarControlMarker => ({
    "data-session-toolbar-control": key,
    "data-session-toolbar-priority": effectivePriority(key),
    "data-session-toolbar-special-context": hasSpecialContextAction
      ? "true"
      : undefined,
  });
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
  const effectivePriority = (
    key: SessionToolbarVisibilityKey,
  ): ToolbarNarrowingPriority => {
    const configured = controlPriority[key];
    if (fileViewerController && configured === "pin" && key !== "microphone") {
      return "last";
    }
    return configured;
  };
  // Module classes label measurement candidates. Individual hidden membership
  // keeps each control's inline and menu presentations mutually exclusive.
  const inlineTierClass = (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ): string =>
    [
      ...extra,
      toolbarModuleStyles.composerBottomOverflowInline,
      hiddenControls.has(key) ? toolbarModuleStyles.overflowHidden : "",
    ]
      .filter(Boolean)
      .join(" ");
  const menuTierClass = (
    key: SessionToolbarVisibilityKey,
    ...extra: (string | undefined)[]
  ): string => {
    return [
      ...extra,
      hiddenControls.has(key)
        ? toolbarModuleStyles.overflowVisible
        : toolbarModuleStyles.overflowHidden,
    ]
      .filter(Boolean)
      .join(" ");
  };
  const isPriorityCollapsible = (key: SessionToolbarVisibilityKey): boolean =>
    effectivePriority(key) !== "pin";
  // The status ages float whenever the inline expanded row is unavailable:
  // compact viewport, mobile layout, or the sessionStatus toggle off.
  const statusFloats = isCompactStatusMode || !visibility.sessionStatus;
  // The float carries only the two ages. The liveness chip is inline-only:
  // floated it degrades to a bare "now"/"5m" pill with none of the liveness
  // framing the inline row gives it.
  const showLivenessChip =
    !statusFloats && (statusControl?.showLivenessChip ?? false);
  const livenessDisplay = statusControl?.livenessDisplay ?? null;
  const providerRuntimeDisplay = statusControl?.providerRuntimeDisplay ?? null;
  const showPositionChip =
    (statusControl?.showPositionTimestamp ?? false) ||
    (statusFloats && (statusControl?.hasPositionAge ?? false));
  const showLastActivityChip =
    (statusControl?.showLastActivityChip ?? false) ||
    (statusFloats && (statusControl?.hasLastActivityAge ?? false));
  const showProviderRuntimeChip = !!providerRuntimeDisplay;
  const showToolbarStatus =
    showProviderRuntimeChip ||
    showLivenessChip ||
    showPositionChip ||
    showLastActivityChip;
  // The floating presentation needs `[data-status-floats]` so the ages anchor over
  // the composer; wide+enabled keeps the inline row's positioning context.
  const applyStatusFloats =
    isCompactStatusMode || (statusFloats && showToolbarStatus);
  const showSendButton = !!(
    !hidePrimaryDeliveryActions && actionsControl.send?.onSend
  );
  const showStopButton = !!actionsControl.stop;
  const showCurrentSessionProjectQueueButton = !!(
    visibility.projectQueue &&
    actionsControl.projectQueue?.onProjectQueue &&
    actionsControl.send
  );
  const showNewSessionProjectQueueButton = !!(
    visibility.projectQueueNewSessionShortcut &&
    actionsControl.projectQueue?.onProjectQueueNewSession &&
    actionsControl.send
  );
  const showProjectQueueButton =
    showCurrentSessionProjectQueueButton || showNewSessionProjectQueueButton;
  const showTopicShiftButton = !!(
    visibility.topicShift &&
    actionsControl.topicShift &&
    actionsControl.send
  );
  const selectedSpeechMethod = speechControl?.selectedMethod ?? null;
  const queueControl = actionsControl.send?.queue;
  const canToggleSteerNow = !!(
    visibility.steerNow &&
    actionsControl.send?.showSteerNowMode &&
    actionsControl.send.onToggleSteerNow
  );
  const showActionsControl =
    showProjectQueueButton ||
    showTopicShiftButton ||
    showSendButton ||
    canToggleSteerNow;
  const hasBottomOverflowControls = !!(
    hasAsyncQuestions ||
    (visibility.modeSelector &&
      modeControl &&
      isPriorityCollapsible("modeSelector")) ||
    (visibility.attachments && isPriorityCollapsible("attachments")) ||
    (visibility.slashMenu &&
      slashControl &&
      isPriorityCollapsible("slashMenu")) ||
    (visibility.thinkingToggle &&
      thinkingControl &&
      isPriorityCollapsible("thinkingToggle")) ||
    (visibility.renderMode &&
      renderModeControl &&
      isPriorityCollapsible("renderMode")) ||
    (visibility.conversationView &&
      conversationViewControl &&
      isPriorityCollapsible("conversationView")) ||
    (visibility.browserDebug &&
      browserDebugControl &&
      isPriorityCollapsible("browserDebug")) ||
    (visibility.syntheticDone &&
      doneControl &&
      isPriorityCollapsible("syntheticDone")) ||
    (visibility.sessionStatus &&
      showToolbarStatus &&
      statusControl &&
      isPriorityCollapsible("sessionStatus")) ||
    (visibility.shortcutsHelp && isPriorityCollapsible("shortcutsHelp")) ||
    (visibility.transcriptSearch &&
      isPriorityCollapsible("transcriptSearch")) ||
    (visibility.contextUsage &&
      actionsControl.contextUsage &&
      isPriorityCollapsible("contextUsage")) ||
    (visibility.btw && actionsControl.btw && isPriorityCollapsible("btw")) ||
    (canToggleSteerNow && isPriorityCollapsible("steerNow")) ||
    (showTopicShiftButton && isPriorityCollapsible("topicShift")) ||
    (showCurrentSessionProjectQueueButton &&
      actionsControl.send &&
      isPriorityCollapsible("projectQueue")) ||
    (showNewSessionProjectQueueButton &&
      actionsControl.send &&
      isPriorityCollapsible("projectQueueNewSessionShortcut"))
  );
  const bottomOverflowLayoutKey = `${getComposerToolbarOverflowLayoutSignature({
    modeSelector:
      visibility.modeSelector && modeControl
        ? effectivePriority("modeSelector")
        : "off",
    attachments: visibility.attachments
      ? effectivePriority("attachments")
      : "off",
    slashMenu:
      visibility.slashMenu && slashControl
        ? effectivePriority("slashMenu")
        : "off",
    thinkingToggle:
      visibility.thinkingToggle && thinkingControl
        ? effectivePriority("thinkingToggle")
        : "off",
    renderMode:
      visibility.renderMode && renderModeControl
        ? effectivePriority("renderMode")
        : "off",
    conversationView:
      visibility.conversationView && conversationViewControl
        ? effectivePriority("conversationView")
        : "off",
    browserDebug:
      visibility.browserDebug && browserDebugControl
        ? effectivePriority("browserDebug")
        : "off",
    syntheticDone:
      visibility.syntheticDone && doneControl
        ? effectivePriority("syntheticDone")
        : "off",
    sessionStatus:
      visibility.sessionStatus && showToolbarStatus && statusControl
        ? effectivePriority("sessionStatus")
        : "off",
    shortcutsHelp: visibility.shortcutsHelp
      ? effectivePriority("shortcutsHelp")
      : "off",
    transcriptSearch: visibility.transcriptSearch
      ? effectivePriority("transcriptSearch")
      : "off",
    contextUsage:
      visibility.contextUsage && actionsControl.contextUsage
        ? effectivePriority("contextUsage")
        : "off",
    btw:
      visibility.btw && actionsControl.btw ? effectivePriority("btw") : "off",
    steerNow: canToggleSteerNow ? effectivePriority("steerNow") : "off",
    topicShift: showTopicShiftButton ? effectivePriority("topicShift") : "off",
    projectQueue:
      showCurrentSessionProjectQueueButton && actionsControl.send
        ? effectivePriority("projectQueue")
        : "off",
    projectQueueNewSessionShortcut:
      showNewSessionProjectQueueButton && actionsControl.send
        ? effectivePriority("projectQueueNewSessionShortcut")
        : "off",
    microphone:
      visibility.microphone &&
      selectedSpeechMethod &&
      speechControl?.voiceButton
        ? speechControl.voiceButton.kind
        : "off",
    waveform: speechWaveformActive,
    send: showSendButton ? actionsControl.send?.primaryActionKind : "off",
    queue:
      !hidePrimaryDeliveryActions && queueControl?.hasDualActions
        ? [
            actionsControl.send?.primaryActionKind,
            !!queueControl.onQueue,
            !!queueControl.onSteer,
          ].join(":")
        : "off",
    alternate: !hidePrimaryDeliveryActions && !!actionsControl.send?.alternate,
    stop: showStopButton,
    pending: pendingApproval?.type ?? "off",
  })}|fileViewer:${fileViewerController ? "on" : "off"}|questions:${hasAsyncQuestions}`;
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
  const shortcutsLongPressTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const newSessionOptionsLongPressTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  // A long-press that opened the options must not also queue on release.
  const suppressNewSessionQueueClickRef = useRef(false);
  const clearNewSessionOptionsLongPress = () => {
    if (newSessionOptionsLongPressTimerRef.current) {
      clearTimeout(newSessionOptionsLongPressTimerRef.current);
      newSessionOptionsLongPressTimerRef.current = null;
    }
  };
  const startNewSessionOptionsLongPress = (open: () => void) => {
    clearNewSessionOptionsLongPress();
    suppressNewSessionQueueClickRef.current = false;
    newSessionOptionsLongPressTimerRef.current = setTimeout(() => {
      newSessionOptionsLongPressTimerRef.current = null;
      suppressNewSessionQueueClickRef.current = true;
      open();
    }, 520);
  };

  const openShortcutSettings = () => {
    shortcutsControl.setOpen(true);
    shortcutsControl.setSettingsOpen(true);
  };
  const clearShortcutsLongPress = () => {
    if (shortcutsLongPressTimerRef.current) {
      clearTimeout(shortcutsLongPressTimerRef.current);
      shortcutsLongPressTimerRef.current = null;
    }
  };
  const startShortcutsLongPress = () => {
    clearShortcutsLongPress();
    shortcutsLongPressTimerRef.current = setTimeout(() => {
      shortcutsLongPressTimerRef.current = null;
      openShortcutSettings();
    }, 520);
  };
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
  const handleToolbarTouchStartCapture = () => {
    lastTouchAtRef.current = Date.now();
  };
  const handleToolbarContextMenuCapture = (
    event: MouseEvent<HTMLDivElement>,
  ) => {
    if (!onHideControl || !(event.target instanceof Element)) return;
    if (event.target.closest('[data-attachment-menu="true"]')) return;
    const controlTarget = event.target.closest<HTMLElement>(
      "[data-session-toolbar-control]",
    );
    if (!controlTarget || !event.currentTarget.contains(controlTarget)) return;
    const nestedPopup = event.target.closest<HTMLElement>(
      '[role="dialog"], [role="menu"]',
    );
    if (nestedPopup && controlTarget.contains(nestedPopup)) return;

    const touch =
      Date.now() - lastTouchAtRef.current <=
      TOOLBAR_HIDE_TOUCH_CONTEXT_WINDOW_MS;
    const hasSpecialContextAction =
      controlTarget.dataset.sessionToolbarSpecialContext === "true";
    if (!touch && hasSpecialContextAction) return;

    if (!hasSpecialContextAction) {
      event.preventDefault();
      event.stopPropagation();
    }
    const key = controlTarget.dataset
      .sessionToolbarControl as SessionToolbarVisibilityKey;
    const target =
      event.target.closest<HTMLElement>(
        "button, input, label, [role='button']",
      ) ?? controlTarget;
    setHidePopover({
      key,
      target,
      tooltip: getToolbarControlTooltip(event.target, controlTarget),
      touch,
    });
  };

  const placement = {
    toolbarControlMarker,
    inlineTierClass,
    menuTierClass,
    isPriorityCollapsible,
  };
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
    suppressNewSessionQueueClickRef,
    clearNewSessionOptionsLongPress,
    startNewSessionOptionsLongPress,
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
            selectedSpeechMethod={selectedSpeechMethod}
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
          <button
            type="button"
            className={`${toolbarModuleStyles.pendingApprovalIndicator} ${pendingApproval.type}`}
            onClick={pendingApproval.onExpand}
            title={
              pendingApproval.type === "tool-approval"
                ? t("toolbarPendingApprovalExpand")
                : t("toolbarPendingQuestionExpand")
            }
          >
            <span className={toolbarModuleStyles.pendingApprovalDot} />
            <span className={toolbarModuleStyles.pendingApprovalText}>
              {pendingApproval.type === "tool-approval"
                ? t("toolbarApproval")
                : t("toolbarQuestion")}
            </span>
          </button>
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
  const [isCompactStatusMode, setIsCompactStatusMode] = useState(() =>
    typeof window === "undefined"
      ? false
      : (getCompactStatusMatchMedia()?.matches ?? false),
  );
  const normalizedThinkingProvider = useMemo(
    () => normalizeProviderKey(thinkingProvider),
    [thinkingProvider],
  );
  const thinkingProviderInfo = useMemo(
    () =>
      providers.find(
        (provider) => provider.name === normalizedThinkingProvider,
      ) ?? null,
    [normalizedThinkingProvider, providers],
  );
  const thinkingModelInfo = useMemo<ModelInfo | null>(
    () =>
      thinkingProviderInfo?.models?.find(
        (model) => model.id === thinkingModel,
      ) ?? null,
    [thinkingModel, thinkingProviderInfo],
  );
  const thinkingEffortOptions = useMemo(
    () =>
      getEffortLevelOptions({
        provider:
          thinkingProviderInfo ?? (normalizedThinkingProvider as ProviderName),
        model: thinkingModelInfo ?? thinkingModel,
        translate: t,
      }),
    [
      thinkingModel,
      thinkingModelInfo,
      thinkingProviderInfo,
      normalizedThinkingProvider,
      t,
    ],
  );
  const effectiveThinkingLevel = useMemo(
    () =>
      resolveSupportedEffortLevel(selectedThinkingLevel, thinkingEffortOptions),
    [selectedThinkingLevel, thinkingEffortOptions],
  );
  const thinkingModeOptions = useMemo(
    () =>
      getThinkingModeOptions({
        provider:
          thinkingProviderInfo ?? (normalizedThinkingProvider as ProviderName),
        model: thinkingModelInfo ?? thinkingModel,
        effortOptions: thinkingEffortOptions,
      }),
    [
      thinkingEffortOptions,
      thinkingModel,
      thinkingModelInfo,
      thinkingProviderInfo,
      normalizedThinkingProvider,
    ],
  );
  const effectiveThinkingMode = useMemo(
    () =>
      resolveSupportedThinkingMode(selectedThinkingMode, thinkingModeOptions),
    [selectedThinkingMode, thinkingModeOptions],
  );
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
  const lastActivityMs = parseTimestampMs(lastActivityAt);
  const showLastActivityAge = isStaleTimestamp(lastActivityMs, nowMs);
  const lastActivityAgeMs =
    lastActivityMs === null ? null : nowMs - lastActivityMs;
  // Keep the long "Last activity 35m" prefix exclusive to the inline row.
  const statusFloats = isCompactStatusMode || !toolbarVisibility.sessionStatus;
  const showLastActivityPrefix =
    showLastActivityAge &&
    !statusFloats &&
    lastActivityAgeMs !== null &&
    lastActivityAgeMs >= LAST_ACTIVITY_TEXT_PREFIX_THRESHOLD_MS;
  const lastActivityIsPast =
    showLastActivityAge &&
    !showLastActivityPrefix &&
    lastActivityMs !== null &&
    formatCompactRelativeAge(lastActivityMs, nowMs) !== "now";
  const storedPositionTimestampMs = useSyncExternalStore(
    positionTimestampStore?.subscribe ?? subscribeToNoPositionStore,
    positionTimestampStore?.getSnapshot ?? getNoPositionSnapshot,
    positionTimestampStore?.getSnapshot ?? getNoPositionSnapshot,
  );
  const effectivePositionTimestampMs = positionTimestampStore
    ? storedPositionTimestampMs
    : positionTimestampMs;
  const positionAgeLabel =
    effectivePositionTimestampMs === null ||
    effectivePositionTimestampMs === undefined
      ? null
      : formatCompactRelativeAge(effectivePositionTimestampMs, nowMs);
  const lastActivityAgeLabel =
    lastActivityMs === null
      ? null
      : formatCompactRelativeAge(lastActivityMs, nowMs);
  // Age *content* independent of the sessionStatus toggle. The compact
  // "float over the composer" presentation reuses these so width-constrained
  // clients (mobile defaults sessionStatus off) still get the ages; the
  // sessionStatus toggle gates only the inline row + liveness chip.
  // "at N ago" stays follow-mode-safe: positionTimestampMs is null at the
  // scroll bottom (MessageList), so hasPositionAge is false in follow mode.
  // A current position ("now") always counts as duplicating the session
  // freshness, even when the freshness label is missing or suppressed as
  // current, so it never earns a chip.
  const hasPositionAge =
    effectivePositionTimestampMs !== null &&
    effectivePositionTimestampMs !== undefined &&
    positionAgeLabel !== null &&
    positionAgeLabel !== "now" &&
    positionAgeLabel !== lastActivityAgeLabel;
  const showPositionTimestamp =
    toolbarVisibility.sessionStatus && hasPositionAge;
  const livenessDisplay = sessionLiveness
    ? describeSessionLiveness(sessionLiveness, t)
    : null;
  const providerRuntimeDisplay = describeProviderRuntimeStatus(
    providerRuntimeStatus ?? null,
    t,
  );
  const showLivenessChip =
    toolbarVisibility.sessionStatus &&
    !providerRuntimeDisplay &&
    !!livenessDisplay &&
    !(
      showLastActivityAge &&
      (isCompactStatusMode ||
        livenessDisplay.tone === "ok" ||
        livenessDisplay.tone === "muted")
    );
  const livenessSummary = livenessDisplay
    ? describeLivenessSummary(t, livenessDisplay, nowMs)
    : null;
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
  const browserDebugRemainingFraction = browserDebugLease.expiresAtMs
    ? Math.max(
        0,
        Math.min(
          1,
          (browserDebugLease.expiresAtMs - Date.now()) /
            BROWSER_DEBUG_LEASE_TTL_MS,
        ),
      )
    : 0;
  const browserDebugPerformanceLabel =
    browserDebugActive && browserDebugLease.performanceSummary
      ? t("toolbarBrowserDebugPerformanceCompact", {
          delay: Math.round(
            browserDebugLease.performanceSummary.recentMaxDelayMs,
          ),
          tasks: browserDebugLease.performanceSummary.recentLongTaskCount,
        })
      : null;
  const browserDebugTitle = browserDebugActive
    ? [
        t("toolbarBrowserDebugDisable", {
          expiry: new Date(
            browserDebugLease.expiresAtMs ?? Date.now(),
          ).toLocaleTimeString(),
        }),
        browserDebugLease.performanceSummary
          ? t("toolbarBrowserDebugPerformanceTitle", {
              seconds: Math.max(
                1,
                Math.round(
                  browserDebugLease.performanceSummary.recentWindowMs / 1_000,
                ),
              ),
              delay: Math.round(
                browserDebugLease.performanceSummary.recentMaxDelayMs,
              ),
              tasks: browserDebugLease.performanceSummary.recentLongTaskCount,
              frameGaps:
                browserDebugLease.performanceSummary.recentFrameGapCount,
              keystrokes:
                browserDebugLease.performanceSummary
                  .recentDelayedKeystrokeCount,
            })
          : null,
      ]
        .filter(Boolean)
        .join("\n")
    : t("toolbarBrowserDebugEnable");
  const toggleBrowserDebug = useCallback(() => {
    if (browserDebugActive) {
      void browserDebugLease.disable();
      return;
    }
    if (!sessionId) return;
    const prompt = browserDebugLease.enable(sessionId);
    const copy = writeClipboardTextLater(prompt);
    void Promise.all([prompt, copy])
      .then(([, copied]) => {
        showToast?.(
          copied
            ? t("browserDebugCopiedBanner")
            : t("browserDebugClipboardFailed"),
          "error",
        );
      })
      .catch((error) => {
        showToast?.(
          t("browserDebugEnableFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      });
  }, [browserDebugActive, browserDebugLease, sessionId, showToast, t]);
  const reactivateBrowserDebug = useCallback(() => {
    void browserDebugLease.reactivate().catch((error) => {
      showToast?.(
        t("browserDebugReactivateFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    });
  }, [browserDebugLease, showToast, t]);
  const reloadWithBrowserDebug = useCallback(() => {
    if (!browserDebugActive) return;
    try {
      const reloadUrl = browserDebugLease.prepareFrontendReload(
        window.location.href,
        String(Date.now()),
      );
      window.location.replace(reloadUrl);
    } catch (error) {
      showToast?.(
        t("browserDebugReloadFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
        "error",
      );
    }
  }, [browserDebugActive, browserDebugLease, showToast, t]);
  const hasPotentialDualActions = !!(onSend && onQueue && onSteer);
  const effectivePrimaryActionKind =
    primaryActionKind ?? (hasPotentialDualActions ? "steer" : "send");
  const hasDualActions =
    hasPotentialDualActions &&
    (effectivePrimaryActionKind === "steer" ||
      effectivePrimaryActionKind === "queue");
  const queueActionTooltip = t("toolbarQueueTooltip");
  const projectQueueCtrlEnterEnabled =
    versionInfo?.clientDefaults?.projectQueueCtrlEnterEnabled ??
    DEFAULT_PROJECT_QUEUE_CTRL_ENTER_ENABLED;
  const showProjectQueueShortcut = Boolean(
    toolbarVisibility.projectQueue &&
      onProjectQueue &&
      projectQueueCtrlEnterEnabled,
  );
  const sendTooltip = sendOverride
    ? sendOverride.tooltip
    : effectivePrimaryActionKind === "steer"
      ? t("toolbarSteerTooltip")
      : effectivePrimaryActionKind === "queue"
        ? queueActionTooltip
        : t("toolbarSendTooltip");
  const queueTooltip = queueActionTooltip;
  const canSwapDisplayedEnterAction =
    canSwapEnterAction && !showProjectQueueShortcut;
  const queueShortcutLabel = showProjectQueueShortcut
    ? t("toolbarShortcutProjectQueue")
    : canSwapDisplayedEnterAction && effectivePrimaryActionKind === "queue"
      ? t("toolbarShortcutSteerCurrentTurn")
      : t("toolbarShortcutQueueCurrentTurn");
  const effectiveBtwToolbarMode =
    btwToolbarMode ??
    (btwActive ? "focused-footer" : btwHasAsides ? "focus-existing" : "start");
  const btwTitle = getBtwTitle(effectiveBtwToolbarMode, t);
  const btwPressed = isBtwPressed(effectiveBtwToolbarMode);
  const primaryActionIcon = sendOverride
    ? sendOverride.icon
    : effectivePrimaryActionKind === "steer"
      ? "↗"
      : effectivePrimaryActionKind === "queue"
        ? "→"
        : "↑";
  const primaryActionLabel = sendOverride
    ? sendOverride.label
    : effectivePrimaryActionKind === "steer"
      ? t("toolbarSteerTooltip")
      : effectivePrimaryActionKind === "queue"
        ? hasDualActions
          ? t("toolbarQueuePrimaryActionLabel")
          : t("toolbarQueueLabel")
        : t("toolbarSend");
  const showStopButton = !!(isRunning && onStop && isThinking && !canSend);
  const showSendButton = !!(onSend && (!showStopButton || canSend));
  const serverVoiceEnabled =
    !hasServerCapabilityAdvertisement(versionInfo) ||
    serverHasCapability(versionInfo, VOICE_INPUT_CAPABILITY);
  const { hasBrowserXaiSttApiKey } = useBrowserXaiSttApiKey();
  const speechMethodOptions = useMemo((): FilterOption<SpeechMethodId>[] => {
    const serverBackends = versionInfo?.voiceBackends ?? [];
    return getSpeechMethods(serverBackends, undefined, {
      directXaiAvailable: hasBrowserXaiSttApiKey,
    }).map((method) => ({
      value: method.id,
      label: method.label,
      description: method.description,
      disabled: !method.clientSupported,
    }));
  }, [versionInfo?.voiceBackends, hasBrowserXaiSttApiKey]);
  const selectedSpeechMethod = useMemo(
    () =>
      resolveSpeechMethod(
        speechMethod,
        versionInfo?.voiceBackends,
        hasStoredSpeechMethod,
        {
          directXaiAvailable: hasBrowserXaiSttApiKey,
          browserNativeAvailable: isBrowserNativeSpeechAvailable(),
        },
      ),
    [
      speechMethod,
      versionInfo?.voiceBackends,
      hasStoredSpeechMethod,
      hasBrowserXaiSttApiKey,
    ],
  );
  const handleSpeechMethodSelect = useCallback(
    (selected: string[]) => {
      const next = selected[0];
      if (next && isSpeechMethodId(next)) {
        setSpeechMethod?.(next);
      }
    },
    [setSpeechMethod],
  );
  const showSpeechMethodSelector =
    toolbarVisibility.microphone &&
    voiceInputEnabled &&
    serverVoiceEnabled &&
    speechMethodOptions.length > 1;
  const selectedSpeechMethodCapabilities =
    selectedSpeechMethod === null
      ? {}
      : getSpeechMethodCapabilities(
          selectedSpeechMethod,
          versionInfo?.voiceBackendCapabilities,
        );
  const selectedSpeechCanStream =
    selectedSpeechMethod !== null &&
    canSpeechMethodStream({
      methodId: selectedSpeechMethod,
      serverCapabilities: versionInfo?.voiceBackendCapabilities,
      relayTransport,
      relayedServerSpeechAvailable,
    });
  const supportsSelectedSpeechSmartTurn =
    selectedSpeechCanStream &&
    selectedSpeechMethodCapabilities.smartTurn === true;
  const activeSpeechSmartTurnSettings: SpeechSmartTurnSettings | undefined =
    supportsSelectedSpeechSmartTurn ? speechSmartTurnSettings : undefined;
  const hasLastActivityAge = showLastActivityAge;
  const showLastActivityChip =
    toolbarVisibility.sessionStatus && hasLastActivityAge;
  const showToolbarStatus =
    showLivenessChip || showLastActivityChip || showPositionTimestamp;
  const compactStatusLayoutKey = [
    livenessDisplay?.prefix ?? "",
    livenessDisplay?.timestampMs ?? "",
    livenessDisplay?.tone ?? "",
    nowMs,
    showLastActivityAge,
    showLastActivityChip,
    showLivenessChip,
    showToolbarStatus,
    showPositionTimestamp,
    showStopButton,
    showSendButton,
  ].join("\0");

  useEffect(() => {
    if (effectiveThinkingMode !== "off") {
      lastNonOffThinkingModeRef.current = effectiveThinkingMode;
    }
  }, [effectiveThinkingMode]);

  const toggleThinkingEnabled = useCallback(() => {
    setSelectedThinkingMode(
      getNextToggledThinkingMode(
        effectiveThinkingMode,
        lastNonOffThinkingModeRef.current,
        thinkingModeOptions,
      ),
    );
  }, [effectiveThinkingMode, setSelectedThinkingMode, thinkingModeOptions]);
  const setSelectedThinkingEffortMode = useCallback(
    (level: EffortLevel) => {
      if (liveThinkingSelection) {
        liveThinkingSelection.onSetEffort(level);
        return;
      }
      setSelectedEffortLevel(level);
      setSelectedThinkingMode("on");
    },
    [liveThinkingSelection, setSelectedEffortLevel, setSelectedThinkingMode],
  );

  useLayoutEffect(() => {
    void compactStatusLayoutKey;
    const compactStatusQuery = getCompactStatusMatchMedia();
    const toolbar = toolbarRef.current;
    const left = toolbarLeftRef.current;
    const actions = toolbarActionsRef.current;

    if (!toolbar || !left || !actions || typeof window === "undefined") {
      setIsCompactStatusMode(compactStatusQuery?.matches ?? false);
      return;
    }

    let raf = 0;

    const pxOrZero = (value: string) => {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };

    // Content demand of a toolbar section, immune to flex stretching. A
    // stretched section reports its grown size through scrollWidth:
    // [data-message-input-left] is flex: 1, so once the status floats (leaving the
    // row) the left section absorbs the freed room, and measuring rendered
    // sizes feeds that growth back into requiredWidth — compact mode then
    // stays latched at any window width. Children that are themselves
    // stretchy fillers (flex-grow, e.g. the speech waveform) count as their
    // flex basis.
    const sectionDemand = (section: HTMLElement) => {
      const styles = getComputedStyle(section);
      const gap = pxOrZero(styles.columnGap || styles.gap);
      let width = 0;
      let inFlow = 0;
      for (const child of Array.from(section.children)) {
        if (!(child instanceof HTMLElement)) {
          continue;
        }
        const childStyles = getComputedStyle(child);
        if (
          childStyles.display === "none" ||
          childStyles.position === "absolute"
        ) {
          continue;
        }
        inFlow += 1;
        width +=
          pxOrZero(childStyles.flexGrow) > 0
            ? pxOrZero(childStyles.flexBasis)
            : child.getBoundingClientRect().width;
      }
      return width + gap * Math.max(0, inFlow - 1);
    };

    const updateCompactStatusMode = () => {
      const status = toolbarStatusRef.current;
      const viewportCompact = compactStatusQuery?.matches ?? false;

      if (!status) {
        setIsCompactStatusMode(viewportCompact);
        return;
      }

      const toolbarStyles = getComputedStyle(toolbar);
      const gap = pxOrZero(toolbarStyles.columnGap || toolbarStyles.gap);
      const requiredWidth =
        sectionDemand(left) +
        sectionDemand(status) +
        sectionDemand(actions) +
        gap * 2;

      setIsCompactStatusMode((current) => {
        if (viewportCompact || requiredWidth > toolbar.clientWidth + 1) {
          return true;
        }
        if (!current) {
          return false;
        }
        // Exiting compact needs slack beyond merely fitting: the float omits
        // the liveness chip and restyles the ages, so demand measured while
        // floating understates the inline row it would return to. Without
        // the slack the mode can oscillate at the boundary.
        return requiredWidth + COMPACT_STATUS_EXIT_SLACK_PX >
          toolbar.clientWidth
          ? current
          : false;
      });
    };

    const scheduleCompactStatusUpdate = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(updateCompactStatusMode);
    };

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleCompactStatusUpdate);
    resizeObserver?.observe(toolbar);
    resizeObserver?.observe(left);
    resizeObserver?.observe(actions);
    if (toolbarStatusRef.current) {
      resizeObserver?.observe(toolbarStatusRef.current);
    }

    window.addEventListener("resize", scheduleCompactStatusUpdate);
    compactStatusQuery?.addEventListener("change", scheduleCompactStatusUpdate);
    scheduleCompactStatusUpdate();

    return () => {
      window.cancelAnimationFrame(raf);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleCompactStatusUpdate);
      compactStatusQuery?.removeEventListener(
        "change",
        scheduleCompactStatusUpdate,
      );
    };
  }, [compactStatusLayoutKey]);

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
      refs={{
        toolbar: toolbarRef,
        left: toolbarLeftRef,
        status: toolbarStatusRef,
        actions: toolbarActionsRef,
      }}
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
      browserDebugControl={
        sessionId
          ? {
              active: browserDebugActive,
              connected: browserDebugLease.connected,
              enabling: browserDebugLease.phase === "enabling",
              remainingFraction: browserDebugRemainingFraction,
              performanceLabel: browserDebugPerformanceLabel,
              title: browserDebugTitle,
              onToggle: toggleBrowserDebug,
              onReactivate: reactivateBrowserDebug,
              onReload: reloadWithBrowserDebug,
            }
          : null
      }
      doneControl={
        onDone
          ? {
              onDone,
              title: doneTitle ?? t("syntheticDoneToolbarTitle"),
            }
          : null
      }
      speechControl={{
        showMethodSelector: showSpeechMethodSelector,
        methodOptions: speechMethodOptions,
        selectedMethod: selectedSpeechMethod,
        onMethodChange: handleSpeechMethodSelect,
        smartTurnSettings: activeSpeechSmartTurnSettings,
        onSmartTurnSettingsChange: supportsSelectedSpeechSmartTurn
          ? setSpeechSmartTurnSettings
          : undefined,
        smartTurnDisabled: voiceDisabled,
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
                speechMethod: selectedSpeechMethod,
                getTranscriptionContext,
                smartTurn: activeSpeechSmartTurnSettings,
              }
            : undefined,
      }}
      speechWaveformActive={
        toolbarVisibility.waveform &&
        speechCaptureActive &&
        selectedSpeechMethod !== DEFAULT_SPEECH_METHOD
      }
      waveformButtonBackgroundOpacityPercent={
        waveformButtonBackgroundOpacityPercent
      }
      statusControl={{
        showToolbarStatus,
        showLivenessChip,
        livenessDisplay,
        livenessSummary,
        providerRuntimeDisplay,
        nowMs,
        showLastActivityChip,
        showLastActivityPrefix,
        lastActivityMs,
        lastActivityIsPast,
        positionTimestampMs: effectivePositionTimestampMs ?? null,
        showPositionTimestamp,
        hasPositionAge,
        hasLastActivityAge,
      }}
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
        btw: onBtwClick
          ? {
              onClick: onBtwClick,
              pressed: btwPressed,
              mode: effectiveBtwToolbarMode,
              title: btwTitle,
            }
          : null,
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
        projectQueue:
          onProjectQueue || onProjectQueueNewSession
            ? {
                onProjectQueue,
                onProjectQueueNewSession,
                onProjectQueueNewSessionOptions,
                canSend,
                tooltip: onProjectQueue
                  ? showProjectQueueShortcut
                    ? t("toolbarProjectQueueTooltipWithShortcut")
                    : t("toolbarProjectQueueTooltip")
                  : undefined,
                newSessionTooltip: onProjectQueueNewSession
                  ? onProjectQueueNewSessionOptions
                    ? t("toolbarProjectQueueNewSessionOptionsTooltip")
                    : t("toolbarProjectQueueNewSessionTooltip")
                  : undefined,
              }
            : null,
      }}
      hidePrimaryDeliveryActions={hidePrimaryDeliveryActions}
    />
  );
}
