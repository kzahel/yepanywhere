import type { ProviderName } from "@yep-anywhere/shared";
import type { BtwToolbarMode } from "../lib/btwAsideRouting";
import type { ContextUsage } from "../types";
import type { useI18n } from "../i18n";
import { getBtwTitle, isBtwPressed } from "./composerToolbarStatus";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

interface ToolbarBtwControl {
  onClick: () => void;
  pressed: boolean;
  mode: BtwToolbarMode;
  title: string;
}

interface ToolbarQueueControl {
  onQueue?: () => void;
  onSteer?: () => void;
  hasDualActions: boolean;
  queueTooltip: string;
}

interface ToolbarSendControl {
  onSend?: () => void;
  onSendOptions?: () => void;
  onSteer?: () => void;
  canSend?: boolean;
  primaryActionKind: "send" | "steer" | "queue";
  primaryActionLabel: string;
  tooltip: string;
  icon: string;
  speechMessagePrefix?: string | null;
  primarySpeechMessagePrefix?: string | null;
  showSteerNowMode?: boolean;
  steerNowEnabled?: boolean;
  onToggleSteerNow?: () => void;
  queue?: ToolbarQueueControl;
  alternate?: {
    label: string;
    tooltip: string;
    icon: string;
    onClick: () => void;
  };
}

interface ToolbarProjectQueueControl {
  onProjectQueue?: () => void;
  onProjectQueueNewSession?: () => void;
  onProjectQueueNewSessionOptions?: () => void;
  canSend?: boolean;
  tooltip?: string;
  newSessionTooltip?: string;
}

interface ToolbarTopicShiftControl {
  onTopicShift: () => void;
  canSend?: boolean;
}

interface ToolbarStopControl {
  onStop: () => void;
}

export interface ToolbarActionsControl {
  disabled?: boolean;
  voiceDisabled?: boolean;
  contextUsage?: ContextUsage;
  /** Session model id, for the long-press compact-threshold quick-edit. */
  contextModel?: string;
  /** Provider account whose subscription windows apply to the context model. */
  contextProvider?: ProviderName;
  /** Model context window, for the quick-edit token preview. */
  contextWindow?: number;
  /** Session whose live context breakdown the usage popover may show. */
  contextSessionId?: string;
  btw?: ToolbarBtwControl | null;
  stop?: ToolbarStopControl | null;
  projectQueue?: ToolbarProjectQueueControl | null;
  topicShift?: ToolbarTopicShiftControl | null;
  send?: ToolbarSendControl | null;
}

/** What the primary action does, and how its button reads. */
export function describeToolbarPrimaryAction({
  t,
  onSend,
  onQueue,
  onSteer,
  primaryActionKind,
  sendOverride,
}: {
  t: ToolbarTranslate;
  onSend: (() => void) | undefined;
  onQueue: (() => void) | undefined;
  onSteer: (() => void) | undefined;
  primaryActionKind: "send" | "steer" | "queue" | undefined;
  sendOverride: { label: string; tooltip: string; icon: string } | undefined;
}) {
  const hasPotentialDualActions = !!(onSend && onQueue && onSteer);
  const effectivePrimaryActionKind =
    primaryActionKind ?? (hasPotentialDualActions ? "steer" : "send");
  const hasDualActions =
    hasPotentialDualActions &&
    (effectivePrimaryActionKind === "steer" ||
      effectivePrimaryActionKind === "queue");
  const queueActionTooltip = t("toolbarQueueTooltip");
  const sendTooltip = sendOverride
    ? sendOverride.tooltip
    : effectivePrimaryActionKind === "steer"
      ? t("toolbarSteerTooltip")
      : effectivePrimaryActionKind === "queue"
        ? queueActionTooltip
        : t("toolbarSendTooltip");
  const queueTooltip = queueActionTooltip;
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

  return {
    effectivePrimaryActionKind,
    hasDualActions,
    sendTooltip,
    queueTooltip,
    primaryActionIcon,
    primaryActionLabel,
  };
}

export function createToolbarBtwControl({
  t,
  onBtwClick,
  btwToolbarMode,
  btwActive,
  btwHasAsides,
}: {
  t: ToolbarTranslate;
  onBtwClick: (() => void) | undefined;
  btwToolbarMode: BtwToolbarMode | undefined;
  btwActive: boolean;
  btwHasAsides: boolean;
}): ToolbarBtwControl | null {
  const effectiveBtwToolbarMode =
    btwToolbarMode ??
    (btwActive ? "focused-footer" : btwHasAsides ? "focus-existing" : "start");
  const btwTitle = getBtwTitle(effectiveBtwToolbarMode, t);
  const btwPressed = isBtwPressed(effectiveBtwToolbarMode);

  return onBtwClick
    ? {
        onClick: onBtwClick,
        pressed: btwPressed,
        mode: effectiveBtwToolbarMode,
        title: btwTitle,
      }
    : null;
}

export function createToolbarProjectQueueControl({
  t,
  onProjectQueue,
  onProjectQueueNewSession,
  onProjectQueueNewSessionOptions,
  canSend,
  showProjectQueueShortcut,
}: Pick<
  ToolbarProjectQueueControl,
  | "onProjectQueue"
  | "onProjectQueueNewSession"
  | "onProjectQueueNewSessionOptions"
  | "canSend"
> & {
  t: ToolbarTranslate;
  showProjectQueueShortcut: boolean;
}): ToolbarProjectQueueControl | null {
  return onProjectQueue || onProjectQueueNewSession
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
    : null;
}
