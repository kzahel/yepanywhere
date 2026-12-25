import type { KeyboardEvent } from "react";
import type { SpeechPendingKind } from "../components/VoiceInputButton";
import type { useComposerDelivery } from "../hooks/useComposerDelivery";
import type { useComposerDraftEdits } from "../hooks/useComposerDraftEdits";
import type { DraftControls } from "../hooks/useDraftPersistence";
import { escapeInterruptDisabledSetting } from "../hooks/useEscapeInterruptDisabled";
import type { ComposerActionKind } from "./composerDelivery";
import { handleSpeechEscapeKey, isComposerEnterSend } from "./composerKeys";
import { isFullPaneComposerShortcut } from "./composerTextarea";

/** Offers a key to one owner; true when it claimed the key. */
type KeyHandler = (e: KeyboardEvent) => boolean;

/** The message box's state and actions at the time of the key. */
export interface MessageInputKeyContext
  extends Pick<
    ReturnType<typeof useComposerDelivery>,
    "deliver" | "primaryRoute" | "handleQuestionAsideSubmission"
  > {
  text: string;
  textarea: HTMLTextAreaElement | null;
  controls: Pick<DraftControls, "getDraft" | "clearInput">;
  setText: (value: string) => void;
  noteComposerEdit: (nextText: string) => void;
  noteDraftTextChange: ReturnType<
    typeof useComposerDraftEdits
  >["noteDraftTextChange"];
  resetCompositionMetadata: () => void;
  setInterimTranscript: (transcript: string) => void;
  clearComposer: () => void;
  composerIsEmpty: boolean;
  attachmentCount: number;

  handleFileCompletionKeyDown: KeyHandler;
  handleFileViewCompletionKeyDown: KeyHandler;
  handleBangHistoryKeyDown: KeyHandler;
  handleRecallDrawerKeyDown: KeyHandler;
  handleBangMenuKeyDown: KeyHandler;
  handleSlashMenuKeyDown: KeyHandler;

  fullPane: boolean;
  toggleFullPane: () => void;
  questionAside: { onSave?: () => void; onDismiss?: () => void } | undefined;
  canSaveQuestionAside: boolean;

  speechPending: SpeechPendingKind | null;
  voice: {
    isListening: boolean;
    toggle: () => void;
    stopAndFinalize: () => string;
  } | null;
  cancelTranscription: () => void;

  untouchedRecallRef: { current: string | null };
  recallLastSubmission: (allowExistingText?: boolean) => boolean;
  correctionActive: boolean;
  onCancelCorrection: (() => void) | undefined;
  /** Set only while a turn is running and producing. */
  onInterrupt: ((source: "esc") => void) | undefined;
  onCancelLatestDeferred: (() => boolean) | undefined;
  handleBtwClick: () => void;
  onForkSummaryShortcut:
    | ((instructions: string) => boolean | undefined)
    | undefined;
  promptSuggestion: string | undefined;
  onDismissPromptSuggestion: (() => void) | undefined;

  forkSummaryMode: { onSubmitWithoutSummary?: unknown } | undefined;
  projectQueueShortcutAvailable: boolean;
  canQueue: boolean;
  hasActiveDualActions: boolean;
  effectivePrimaryActionKind: ComposerActionKind;
}

type KeyStep = (e: KeyboardEvent, context: MessageInputKeyContext) => boolean;

const hasNoModifier = (e: KeyboardEvent) =>
  !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
const hasOnlyCtrl = (e: KeyboardEvent) =>
  e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;
const isCtrlLetter = (e: KeyboardEvent, letter: string) =>
  e.key.toLowerCase() === letter && hasOnlyCtrl(e);

/** Keys that may follow a recall without counting as touching its text. */
const RECALL_NEUTRAL_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "Control",
  "Shift",
  "Alt",
  "Meta",
]);

const guardHeldKeys: KeyStep = (e, { untouchedRecallRef, questionAside }) => {
  // A held dismissal key must never fall through to stopping agent work.
  if (e.key === "Escape" && e.repeat) {
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  if (!RECALL_NEUTRAL_KEYS.has(e.key)) {
    untouchedRecallRef.current = null;
  }
  if (e.key === "Enter" && e.repeat && questionAside?.onSave) {
    e.preventDefault();
    return true;
  }
  return false;
};

const saveQuestionAside: KeyStep = (e, context) => {
  if (
    e.key !== "Enter" ||
    e.nativeEvent.isComposing ||
    !hasNoModifier(e) ||
    !context.canSaveQuestionAside
  ) {
    return false;
  }
  e.preventDefault();
  context.handleQuestionAsideSubmission(context.controls.getDraft());
  return true;
};

const handleFullPaneKeys: KeyStep = (e, context) => {
  if (isFullPaneComposerShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    context.toggleFullPane();
    return true;
  }

  if (!context.fullPane || e.key !== "Enter") return false;
  if (!e.nativeEvent.isComposing && hasOnlyCtrl(e)) {
    e.preventDefault();
    context.deliver(
      context.forkSummaryMode
        ? { kind: "fork-summary" }
        : { kind: "send", action: "send" },
    );
  }
  return true;
};

const handleEscapeKeys: KeyStep = (e, context) => {
  if (
    handleSpeechEscapeKey(e, {
      speechPending: context.speechPending,
      voice: context.voice,
      cancelTranscription: context.cancelTranscription,
    })
  ) {
    return true;
  }
  if (e.key !== "Escape" || !hasNoModifier(e)) return false;

  if (context.correctionActive && context.onCancelCorrection) {
    e.preventDefault();
    e.stopPropagation();
    context.onCancelCorrection();
    return true;
  }
  if (context.questionAside?.onDismiss) {
    e.preventDefault();
    e.stopPropagation();
    context.questionAside.onDismiss();
    return true;
  }
  if (
    context.onInterrupt &&
    !e.defaultPrevented &&
    !e.nativeEvent.isComposing &&
    !escapeInterruptDisabledSetting.read()
  ) {
    e.preventDefault();
    e.stopPropagation();
    context.onInterrupt("esc");
    return true;
  }
  return false;
};

/** Whether the draft is blank or still the recalled text, caret at its end. */
function isUntouchedCorrection({
  text,
  textarea,
  untouchedRecallRef,
}: MessageInputKeyContext): boolean {
  return (
    !text.trim() ||
    (untouchedRecallRef.current === text &&
      textarea?.selectionStart === text.length &&
      textarea?.selectionEnd === text.length)
  );
}

const handleLastSubmissionKeys: KeyStep = (e, context) => {
  if (e.key === "ArrowUp" && hasNoModifier(e)) {
    if (
      !e.repeat &&
      !e.nativeEvent.isComposing &&
      context.recallLastSubmission()
    ) {
      e.preventDefault();
    }
    return true;
  }

  // Down undoes untouched recall; selection/navigation retain normal editing.
  if (
    e.key === "ArrowDown" &&
    hasNoModifier(e) &&
    context.correctionActive &&
    context.onCancelCorrection &&
    !e.nativeEvent.isComposing &&
    isUntouchedCorrection(context) &&
    context.attachmentCount === 0
  ) {
    e.preventDefault();
    context.onCancelCorrection();
    return true;
  }

  if (isCtrlLetter(e, "p")) {
    e.preventDefault();
    if (!e.repeat && !e.nativeEvent.isComposing) {
      context.recallLastSubmission(true);
    }
    return true;
  }
  return false;
};

function forkSummaryFromDraft(
  onForkSummaryShortcut: (instructions: string) => boolean | undefined,
  {
    voice,
    controls,
    resetCompositionMetadata,
    setInterimTranscript,
  }: MessageInputKeyContext,
) {
  const pendingVoice = voice?.stopAndFinalize() ?? "";
  let finalText = controls.getDraft().trimEnd();
  if (pendingVoice) {
    finalText = finalText ? `${finalText} ${pendingVoice}` : pendingVoice;
  }
  const accepted = onForkSummaryShortcut(finalText.trim());
  if (accepted !== false && finalText.trim()) {
    controls.clearInput();
    resetCompositionMetadata();
    setInterimTranscript("");
  }
}

const handleComposerShortcuts: KeyStep = (e, context) => {
  if (isCtrlLetter(e, "k") && context.onCancelLatestDeferred?.()) {
    e.preventDefault();
    return true;
  }

  if (isCtrlLetter(e, "b")) {
    e.preventDefault();
    context.handleBtwClick();
    return true;
  }

  if (
    e.key === "Enter" &&
    e.ctrlKey &&
    e.altKey &&
    !e.metaKey &&
    !e.shiftKey &&
    context.onForkSummaryShortcut
  ) {
    e.preventDefault();
    forkSummaryFromDraft(context.onForkSummaryShortcut, context);
    return true;
  }

  if (e.key.toLowerCase() === "g" && e.ctrlKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    context.clearComposer();
    return true;
  }
  return false;
};

// Tab when composer is empty accepts the prompt suggestion into the draft
const acceptPromptSuggestion: KeyStep = (e, context) => {
  const { promptSuggestion, text } = context;
  if (
    e.key !== "Tab" ||
    !hasNoModifier(e) ||
    !promptSuggestion ||
    !context.composerIsEmpty
  ) {
    return false;
  }
  e.preventDefault();
  context.noteDraftTextChange(text, promptSuggestion, {
    start: 0,
    end: text.length,
    insertedText: promptSuggestion,
    inputType: "insertText",
  });
  context.noteComposerEdit(promptSuggestion);
  context.setText(promptSuggestion);
  context.onDismissPromptSuggestion?.();
  return true;
};

const deliverOnEnter: KeyStep = (e, context) => {
  if (e.key !== "Enter") return false;
  if (e.nativeEvent.isComposing) return true;

  const { deliver, primaryRoute, effectivePrimaryActionKind } = context;
  if (context.forkSummaryMode?.onSubmitWithoutSummary && hasOnlyCtrl(e)) {
    e.preventDefault();
    deliver({ kind: "fork-without-summary" });
    return true;
  }

  if (context.projectQueueShortcutAvailable && hasOnlyCtrl(e)) {
    e.preventDefault();
    deliver({ kind: "project-queue", newSession: false });
    return true;
  }

  // Ctrl+Enter is the alternate regular send action while busy. Patient
  // mode is controlled by the stopwatch toggle, not by this shortcut.
  if (
    (context.canQueue || effectivePrimaryActionKind === "queue") &&
    e.ctrlKey &&
    !e.shiftKey
  ) {
    e.preventDefault();
    if (
      context.hasActiveDualActions &&
      effectivePrimaryActionKind === "queue"
    ) {
      deliver({ kind: "send", action: "steer" });
    } else {
      deliver({ kind: "queue" });
    }
    return true;
  }

  if (context.voice?.isListening || isComposerEnterSend(e)) {
    e.preventDefault();
    deliver(primaryRoute);
  }
  return true;
};

/**
 * The message box's key order: the first step to claim a key ends it, so a
 * step's place here is behavior.
 */
const KEY_STEPS: readonly KeyStep[] = [
  guardHeldKeys,
  (e, context) => context.handleFileCompletionKeyDown(e),
  (e, context) => context.handleFileViewCompletionKeyDown(e),
  saveQuestionAside,
  handleFullPaneKeys,
  (e, context) => context.handleBangHistoryKeyDown(e),
  // Composer recall drawer. Runs after the bang Ctrl+↑ history step above,
  // so bang shell-recall still wins for empty / "!!" drafts when bang
  // support is enabled; otherwise Ctrl+↑ opens this drawer.
  // See topics/composer-recall-drawer.md.
  (e, context) => context.handleRecallDrawerKeyDown(e),
  (e, context) => context.handleBangMenuKeyDown(e),
  (e, context) => context.handleSlashMenuKeyDown(e),
  handleEscapeKeys,
  handleLastSubmissionKeys,
  handleComposerShortcuts,
  acceptPromptSuggestion,
  deliverOnEnter,
];

export function handleMessageInputKeyDown(
  e: KeyboardEvent,
  context: MessageInputKeyContext,
): void {
  for (const step of KEY_STEPS) {
    if (step(e, context)) return;
  }
}
