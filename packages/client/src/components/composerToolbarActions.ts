import type { ProviderName } from "@yep-anywhere/shared";
import type { BtwToolbarMode } from "../lib/btwAsideRouting";
import type { ContextUsage } from "../types";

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
