import type { CollapsedComposerButtonPreference } from "@yep-anywhere/shared";
import type { useComposerDelivery } from "../hooks/useComposerDelivery";
import type { useI18n } from "../i18n";
import { resolveComposerBangDraft } from "./bangCommands";
import type { ComposerActionKind } from "./composerDelivery";
import { countDraftLines } from "./composerTextarea";
import { hasComposerDraftContent } from "./sessionComposerSubmission";

type Translate = ReturnType<typeof useI18n>["t"];

/** How the message box shows its actions while entering fork instructions. */
export interface ComposerForkActions {
  submitLabel: string;
  icon: string;
  noSummarySubmitLabel?: string;
  noSummaryIcon?: string;
  onSubmitWithoutSummary?: (text: string) => void;
}

type PointerDeliveries = Pick<
  ReturnType<typeof useComposerDelivery>,
  | "handlePrimaryPointerDelivery"
  | "handleQueuePointerDelivery"
  | "handleSteerPointerDelivery"
  | "handleForkWithoutSummaryPointerDelivery"
>;

/** What the main action does right now, as the user would name it. */
interface ActionState {
  t: Translate;
  forkSummaryMode: ComposerForkActions | undefined;
  /** Set when the main action asks or saves a question aside instead. */
  questionActionLabel: string | undefined;
  hasActiveDualActions: boolean;
  effectivePrimaryActionKind: ComposerActionKind;
}

/** Whether the main action has something to deliver. */
export function canSubmitComposer({
  text,
  forkSummaryMode,
  canSaveQuestionAside,
  attachmentCount,
  hasNonTextComposerContent,
  hasSpeech,
}: {
  text: string;
  forkSummaryMode: { submitting?: boolean } | undefined;
  canSaveQuestionAside: boolean;
  attachmentCount: number;
  hasNonTextComposerContent: boolean;
  hasSpeech: boolean;
}): boolean {
  return forkSummaryMode
    ? !forkSummaryMode.submitting && !hasNonTextComposerContent
    : canSaveQuestionAside ||
        hasComposerDraftContent(text, attachmentCount) ||
        hasSpeech;
}

function getActionIcon(kind: ComposerActionKind): string {
  return kind === "steer" ? "↗" : kind === "queue" ? "→" : "↑";
}

/** The main button of the compact row shown over a touch keyboard. */
export function describeKeyboardPrimaryAction({
  t,
  forkSummaryMode,
  questionActionLabel,
  hasActiveDualActions,
  effectivePrimaryActionKind: kind,
}: ActionState) {
  const label =
    questionActionLabel ??
    (forkSummaryMode
      ? forkSummaryMode.submitLabel
      : kind === "steer"
        ? t("toolbarShortcutSteerCurrentTurn")
        : kind === "queue"
          ? t("toolbarQueueLabel")
          : t("toolbarSend"));
  const displayLabel =
    hasActiveDualActions && !forkSummaryMode && !questionActionLabel
      ? kind === "queue"
        ? t("toolbarQueueShortLabel")
        : t("toolbarSteerShortLabel")
      : label;
  return {
    kind,
    label,
    displayLabel,
    icon: forkSummaryMode ? forkSummaryMode.icon : getActionIcon(kind),
  };
}

export interface KeyboardAlternateAction {
  kind: ComposerActionKind;
  label: string;
  displayLabel: string;
  icon: string;
  onClick: () => void;
}

/** The compact row's second delivery: the fork's other route, or steer/queue. */
export function describeKeyboardAlternateAction(
  {
    t,
    forkSummaryMode,
    hasActiveDualActions,
    effectivePrimaryActionKind,
  }: ActionState,
  deliveries: PointerDeliveries,
): KeyboardAlternateAction | null {
  if (forkSummaryMode?.onSubmitWithoutSummary) {
    const label =
      forkSummaryMode.noSummarySubmitLabel ?? t("forkSummaryNoSummarySubmit");
    return {
      kind: "send",
      label,
      displayLabel: label,
      icon: forkSummaryMode.noSummaryIcon ?? "↱",
      onClick: deliveries.handleForkWithoutSummaryPointerDelivery,
    };
  }
  if (!hasActiveDualActions) return null;
  return effectivePrimaryActionKind === "queue"
    ? {
        kind: "steer",
        label: t("toolbarShortcutSteerCurrentTurn"),
        displayLabel: t("toolbarSteerShortLabel"),
        icon: getActionIcon("steer"),
        onClick: deliveries.handleSteerPointerDelivery,
      }
    : {
        kind: "queue",
        label: t("toolbarQueueLabel"),
        displayLabel: t("toolbarQueueShortLabel"),
        icon: getActionIcon("queue"),
        onClick: deliveries.handleQueuePointerDelivery,
      };
}

/** The collapsed box's one delivery button. */
export function describeCollapsedAction(
  {
    t,
    forkSummaryMode,
    questionActionLabel,
    hasActiveDualActions,
    effectivePrimaryActionKind,
  }: ActionState,
  collapsedComposerButton: CollapsedComposerButtonPreference,
  deliveries: PointerDeliveries,
) {
  if (forkSummaryMode) {
    return {
      label: questionActionLabel ?? forkSummaryMode.submitLabel,
      icon: forkSummaryMode.icon,
      onClick: deliveries.handlePrimaryPointerDelivery,
    };
  }
  const kind =
    collapsedComposerButton === "alternate" && hasActiveDualActions
      ? effectivePrimaryActionKind === "queue"
        ? "steer"
        : "queue"
      : effectivePrimaryActionKind;
  const alternateDelivery =
    kind === "queue"
      ? deliveries.handleQueuePointerDelivery
      : deliveries.handleSteerPointerDelivery;
  return {
    label:
      kind === "steer"
        ? t("toolbarSteerTooltip")
        : kind === "queue"
          ? t("toolbarQueueLabel")
          : t("toolbarSend"),
    icon: getActionIcon(kind),
    onClick:
      kind === effectivePrimaryActionKind
        ? deliveries.handlePrimaryPointerDelivery
        : alternateDelivery,
  };
}

/** Which controls the collapsed box shows beside its one-line draft. */
export function describeCollapsedControls({
  text,
  collapsed,
  forkMode,
  collapsedComposerButton,
  hasYaServerSpeechBackend,
}: {
  text: string;
  collapsed: boolean;
  forkMode: boolean;
  collapsedComposerButton: CollapsedComposerButtonPreference;
  hasYaServerSpeechBackend: boolean;
}) {
  const lineCount = countDraftLines(text);
  const showLineCount = lineCount > 1;
  const showDesktopMicrophone =
    collapsed &&
    !forkMode &&
    collapsedComposerButton !== "microphone" &&
    hasYaServerSpeechBackend;
  return {
    lineCount,
    showLineCount,
    showDesktopMicrophone,
    showSideActions: collapsed && (showLineCount || showDesktopMicrophone),
    showMicrophone:
      collapsed && !forkMode && collapsedComposerButton === "microphone",
    showSendAction:
      collapsed &&
      (forkMode ||
        collapsedComposerButton !== "microphone" ||
        !hasYaServerSpeechBackend),
  };
}

/**
 * The speech prefix the next pressed delivery will add, for the action cues.
 * Every delivery cue follows `deliver`'s prefix rule: `!!` runs locally
 * (and a bare `!!` does nothing) on every route but the forks, and empty
 * text is never prefixed.
 */
export function resolveManualDeliverySpeechPrefix({
  speechMessagePrefix,
  visibleDraft,
  runsBangLocally,
  speechDeliveryPending,
  speechAttributionActive,
}: {
  speechMessagePrefix: string | null;
  visibleDraft: string;
  runsBangLocally: boolean;
  speechDeliveryPending: boolean;
  speechAttributionActive: boolean;
}): string | null {
  const bangKind = resolveComposerBangDraft(visibleDraft).kind;
  const handledAsBang =
    runsBangLocally && (bangKind === "bang" || bangKind === "empty");
  return speechMessagePrefix &&
    !handledAsBang &&
    (speechDeliveryPending ||
      (speechAttributionActive && visibleDraft.trim() !== ""))
    ? speechMessagePrefix
    : null;
}
