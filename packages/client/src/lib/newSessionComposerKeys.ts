import type { KeyboardEvent, RefObject } from "react";
import type { VoiceInputButtonRef } from "../components/VoiceInputButton";
import { handleSpeechEscapeKey, isComposerEnterSend } from "./composerKeys";
import { isFullPaneComposerShortcut } from "./composerTextarea";
import type { NewSessionStartHandler } from "./newSessionStart";

/** What the New Session composer's keys act on. */
export interface NewSessionComposerKeyDeps {
  canCreateInBackground: boolean;
  /** Project Queue's Ctrl+Enter is enabled, shown and able to queue. */
  canQueueWithShortcut: boolean;
  completeFileOnKeyDown: (e: KeyboardEvent) => boolean;
  fullPane: boolean;
  handleCancelTranscription: () => void;
  handleQueueProjectSession: () => Promise<unknown>;
  handleStartSession: NewSessionStartHandler;
  speechPending: Parameters<typeof handleSpeechEscapeKey>[1]["speechPending"];
  toggleFullPane: () => void;
  voiceButtonRef: RefObject<VoiceInputButtonRef | null>;
}

/** The New Session composer's key handling, in precedence order. */
export function handleNewSessionComposerKeyDown(
  e: KeyboardEvent,
  {
    canCreateInBackground,
    canQueueWithShortcut,
    completeFileOnKeyDown,
    fullPane,
    handleCancelTranscription,
    handleQueueProjectSession,
    handleStartSession,
    speechPending,
    toggleFullPane,
    voiceButtonRef,
  }: NewSessionComposerKeyDeps,
): void {
  // A held dismissal key must never fall through to cancelling a
  // transcription, as in the session composer.
  if (e.key === "Escape" && e.repeat) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (
    e.key === "Enter" &&
    // Alt works everywhere; off a Mac, the system may take Meta first.
    e.altKey !== e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.nativeEvent.isComposing &&
    canCreateInBackground
  ) {
    e.preventDefault();
    void handleStartSession(undefined, false, false, true);
    return;
  }
  if (completeFileOnKeyDown(e)) return;
  if (isFullPaneComposerShortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
    toggleFullPane();
    return;
  }

  if (fullPane && e.key === "Enter") {
    if (e.nativeEvent.isComposing) return;
    if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      void handleStartSession();
    }
    return;
  }

  if (
    handleSpeechEscapeKey(e, {
      speechPending,
      voice: voiceButtonRef.current,
      cancelTranscription: handleCancelTranscription,
    })
  ) {
    return;
  }

  if (e.key === "Enter") {
    // Skip Enter during IME composition (e.g. Chinese/Japanese/Korean input)
    if (e.nativeEvent.isComposing) return;

    // The Ctrl+Enter shortcut runs before "listening, so start", as the
    // session composer orders its Ctrl+Enter actions.
    if (
      canQueueWithShortcut &&
      e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.altKey
    ) {
      e.preventDefault();
      void handleQueueProjectSession();
      return;
    }

    // If voice recording is active, Enter submits (on any device)
    if (voiceButtonRef.current?.isListening) {
      e.preventDefault();
      void handleStartSession();
      return;
    }

    if (isComposerEnterSend(e)) {
      e.preventDefault();
      void handleStartSession();
    }
  }
}
