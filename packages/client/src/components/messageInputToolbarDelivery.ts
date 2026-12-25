import type { useComposerDelivery } from "../hooks/useComposerDelivery";
import type { useI18n } from "../i18n";
import type { ComposerForkActions } from "../lib/composerActionPresentation";
import type { ComposerActionKind } from "../lib/composerDelivery";
import type { MessageInputToolbarProps } from "./MessageInputToolbar";

/**
 * The toolbar's delivery buttons for the message box: which ones it offers
 * now, and the labels that replace Send's for a fork or question aside.
 */
export function buildToolbarDeliveryProps({
  t,
  forkSummaryMode,
  questionActionLabel,
  newSessionOptionsOpen,
  hasActiveDualActions,
  effectivePrimaryActionKind,
  topicShiftSupported,
  canQueue,
  canProjectQueue,
  canProjectQueueNewSession,
  hasNewSessionTarget,
  openNewSessionOptions,
  openImmediateNewSessionOptions,
  delivery,
}: {
  t: ReturnType<typeof useI18n>["t"];
  forkSummaryMode:
    | (ComposerForkActions & { tooltip: string; noSummaryTooltip?: string })
    | undefined;
  questionActionLabel: string | undefined;
  newSessionOptionsOpen: boolean;
  hasActiveDualActions: boolean;
  effectivePrimaryActionKind: ComposerActionKind;
  topicShiftSupported: boolean;
  canQueue: boolean;
  canProjectQueue: boolean;
  canProjectQueueNewSession: boolean;
  hasNewSessionTarget: boolean;
  openNewSessionOptions: () => void;
  openImmediateNewSessionOptions: () => void;
  delivery: ReturnType<typeof useComposerDelivery>;
}): Pick<
  MessageInputToolbarProps,
  | "enterActionKind"
  | "canSwapEnterAction"
  | "onSend"
  | "onSendOptions"
  | "hidePrimaryDeliveryActions"
  | "onQueue"
  | "onTopicShift"
  | "onProjectQueue"
  | "onProjectQueueNewSession"
  | "onProjectQueueNewSessionOptions"
  | "onSteer"
  | "primaryActionKind"
  | "sendOverride"
  | "sendAlternate"
> {
  const offered = !forkSummaryMode;
  const offeredOutsideOptions = offered && !newSessionOptionsOpen;
  const canChooseNewSessionTarget =
    offered && canProjectQueueNewSession && hasNewSessionTarget;
  return {
    enterActionKind:
      effectivePrimaryActionKind === "steer" ||
      effectivePrimaryActionKind === "queue"
        ? effectivePrimaryActionKind
        : undefined,
    canSwapEnterAction: hasActiveDualActions,
    onSend: delivery.handlePrimaryPointerDelivery,
    onSendOptions: canChooseNewSessionTarget
      ? openImmediateNewSessionOptions
      : undefined,
    hidePrimaryDeliveryActions: newSessionOptionsOpen,
    onQueue:
      canQueue && offered ? delivery.handleQueuePointerDelivery : undefined,
    onTopicShift:
      canQueue && topicShiftSupported && offeredOutsideOptions
        ? delivery.handleTopicShiftPointerDelivery
        : undefined,
    onProjectQueue:
      canProjectQueue && offeredOutsideOptions
        ? delivery.handleProjectQueuePointerDelivery
        : undefined,
    onProjectQueueNewSession:
      canProjectQueueNewSession && offeredOutsideOptions
        ? delivery.handleProjectQueueNewSessionPointerDelivery
        : undefined,
    onProjectQueueNewSessionOptions: canChooseNewSessionTarget
      ? openNewSessionOptions
      : undefined,
    onSteer:
      hasActiveDualActions && offered
        ? delivery.handleSteerPointerDelivery
        : undefined,
    primaryActionKind: effectivePrimaryActionKind,
    sendOverride: questionActionLabel
      ? { label: questionActionLabel, tooltip: questionActionLabel, icon: "↑" }
      : forkSummaryMode
        ? {
            label: forkSummaryMode.submitLabel,
            tooltip: forkSummaryMode.tooltip,
            icon: forkSummaryMode.icon,
          }
        : undefined,
    sendAlternate: forkSummaryMode?.onSubmitWithoutSummary
      ? {
          label:
            forkSummaryMode.noSummarySubmitLabel ??
            t("forkSummaryNoSummarySubmit"),
          tooltip:
            forkSummaryMode.noSummaryTooltip ??
            t("forkSummaryNoSummaryTooltip"),
          icon: forkSummaryMode.noSummaryIcon ?? "↱",
          onClick: delivery.handleForkWithoutSummaryPointerDelivery,
        }
      : undefined,
  };
}
