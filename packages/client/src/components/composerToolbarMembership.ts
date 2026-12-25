import { getComposerToolbarOverflowLayoutSignature } from "../hooks/useMessageInputToolbarLayout";
import type {
  SessionToolbarVisibility,
  SessionToolbarVisibilityKey,
} from "../hooks/useSessionToolbarPresence";
import type { ToolbarActionsControl } from "./composerToolbarActions";
import type { ToolbarSpeechControl } from "./ComposerToolbarMicrophone";
import type { ToolbarPendingApprovalControl } from "./ComposerToolbarPendingApproval";
import type { EffectiveToolbarPriority } from "./composerToolbarPlacement";
import type { ToolbarSessionOptionControls } from "./ComposerToolbarSessionOptions";
import type { ToolbarStatusControl } from "./ComposerToolbarStatusAges";

/** Which delivery buttons the row holds. */
export function describeToolbarDeliveryMembership(
  visibility: SessionToolbarVisibility,
  actionsControl: ToolbarActionsControl,
  hidePrimaryDeliveryActions: boolean,
) {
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

  return {
    showSendButton,
    showStopButton,
    showCurrentSessionProjectQueueButton,
    showNewSessionProjectQueueButton,
    showProjectQueueButton,
    showTopicShiftButton,
    canToggleSteerNow,
    showActionsControl,
  };
}

/** The controls and flags that decide what occupies the bottom row. */
interface ToolbarMembership
  extends Omit<
    ToolbarSessionOptionControls,
    "t" | "onHideControl" | "attachmentControl"
  > {
  statusControl?: ToolbarStatusControl | null;
  actionsControl: ToolbarActionsControl;
  showToolbarStatus: boolean;
  hasAsyncQuestions: boolean;
  delivery: ReturnType<typeof describeToolbarDeliveryMembership>;
}

export function hasCollapsibleToolbarControls(
  {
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
    delivery: {
      showCurrentSessionProjectQueueButton,
      showNewSessionProjectQueueButton,
      showTopicShiftButton,
      canToggleSteerNow,
    },
  }: ToolbarMembership,
  isPriorityCollapsible: (key: SessionToolbarVisibilityKey) => boolean,
): boolean {
  return !!(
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
}

/** Changes exactly when the row's measured layout has to be recomputed. */
export function getToolbarMembershipLayoutKey(
  {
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
    delivery: {
      showSendButton,
      showStopButton,
      showCurrentSessionProjectQueueButton,
      showNewSessionProjectQueueButton,
      showTopicShiftButton,
      canToggleSteerNow,
    },
    speechControl,
    speechWaveformActive,
    hidePrimaryDeliveryActions,
    pendingApproval,
    fileViewerActive,
  }: ToolbarMembership & {
    speechControl?: ToolbarSpeechControl | null;
    speechWaveformActive: boolean;
    hidePrimaryDeliveryActions: boolean;
    pendingApproval?: ToolbarPendingApprovalControl;
    fileViewerActive: boolean;
  },
  effectivePriority: EffectiveToolbarPriority,
): string {
  const selectedSpeechMethod = speechControl?.selectedMethod ?? null;
  const queueControl = actionsControl.send?.queue;
  return `${getComposerToolbarOverflowLayoutSignature({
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
  })}|fileViewer:${fileViewerActive ? "on" : "off"}|questions:${hasAsyncQuestions}`;
}
