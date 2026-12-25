import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import type { ClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { draftStorage } from "../lib/draftSyncStorage";
import {
  consumeNewSessionPrefill,
  consumeNewSessionPrefillToken,
} from "../lib/newSessionPrefill";
import type { NewSessionLaunch } from "../lib/newSessionStart";
import { takePrebootComposer } from "../lib/prebootComposer";
import type { ComposerSpeechState } from "./useComposerSpeechState";

type PendingTextareaSelectionRef =
  ComposerSpeechState["pendingTextareaSelectionRef"];

/** Seeds the composer with a launch's own text, once, when it arrives. */
export function useNewSessionLaunchSeed({
  launch,
  message,
  setMessage,
  pendingTextareaSelectionRef,
}: {
  launch: NewSessionLaunch | undefined;
  message: string;
  setMessage: (value: string) => void;
  pendingTextareaSelectionRef: PendingTextareaSelectionRef;
}) {
  const hasSeededMessageRef = useRef(false);
  const seedBaselineRef = useRef<string | null>(null);

  // What the composer held on the first render: a restored draft arrives
  // synchronously from storage, so anything beyond this was typed here.
  if (seedBaselineRef.current === null) seedBaselineRef.current = message;

  // A launch may resolve its seed asynchronously — the handoff draft is
  // fetched — so wait for content rather than seeding an empty composer once
  // and never again. A restored draft is the user's own earlier edit of this
  // same launch, so it wins over re-seeding.
  useLayoutEffect(() => {
    if (!launch || hasSeededMessageRef.current) return;
    if (!launch.initialMessage) return;
    hasSeededMessageRef.current = true;
    const baseline = seedBaselineRef.current ?? "";
    if (!message) {
      setMessage(launch.initialMessage);
      return;
    }
    if (baseline) return;
    // The composer is focused and typeable while the seed is still being
    // fetched, so keys can land before it arrives. They belong after the
    // seeded text rather than instead of it — dropping the seed because
    // someone typed one character lost the whole handoff. They were written
    // without seeing the seed, so they start their own paragraph.
    const separator =
      /\s$/.test(launch.initialMessage) || /^\s/.test(message) ? "" : "\n\n";
    const combined = `${launch.initialMessage}${separator}${message}`;
    pendingTextareaSelectionRef.current = {
      value: combined,
      restore: (textarea) => {
        textarea.focus();
        textarea.setSelectionRange(combined.length, combined.length);
      },
    };
    setMessage(combined);
  }, [launch, message, pendingTextareaSelectionRef, setMessage]);
}

/**
 * The composer textarea's ref callback, which focuses it and takes over the
 * pre-boot composer.
 */
export function useNewSessionTextareaAdoption({
  autoFocus,
  launch,
  newSessionDraftKey,
  setMessage,
  textareaRef,
}: {
  autoFocus: boolean;
  launch: NewSessionLaunch | undefined;
  newSessionDraftKey: string;
  setMessage: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const autoFocusRef = useRef(autoFocus);
  // Only the page's own form stands in for the pre-boot composer; a launch
  // (fork, handoff) composer is a different field.
  const adoptsPrebootRef = useRef(!launch);

  // Focus in the commit that creates the textarea rather than a passive
  // effect after paint: this form is reached by a navigation whose point is
  // that the user can type, so a key struck in that gap must not fall through
  // to the page behind it. The caret goes after any seeded text.
  //
  // A tab opened on this page was already typeable before the app loaded
  // (lib/prebootComposer), so the page's form takes over that text and caret
  // in this same commit: nothing can be struck between the two fields. The
  // saved draft was visible on the local path, so its edited value replaces
  // that draft. Text typed before remote identity was known follows it.
  return useCallback(
    (textarea: HTMLTextAreaElement | null) => {
      textareaRef.current = textarea;
      if (!textarea) return;
      const preboot = adoptsPrebootRef.current ? takePrebootComposer() : null;
      adoptsPrebootRef.current = false;
      if (!autoFocusRef.current && !preboot) return;
      autoFocusRef.current = false;
      let selectionStart = textarea.value.length;
      let selectionEnd = selectionStart;
      if (preboot?.draftKey) {
        if (
          preboot.edited &&
          preboot.draftKey === draftStorage.physicalKey(newSessionDraftKey)
        ) {
          textarea.value = preboot.text;
          setMessage(preboot.text);
          selectionStart = preboot.selectionStart;
          selectionEnd = preboot.selectionEnd;
        }
      } else if (preboot?.text) {
        const draft = textarea.value;
        const separator =
          !draft || /\s$/.test(draft) || /^\s/.test(preboot.text) ? "" : "\n\n";
        const offset = draft.length + separator.length;
        const combined = `${draft}${separator}${preboot.text}`;
        textarea.value = combined;
        setMessage(combined);
        selectionStart = offset + preboot.selectionStart;
        selectionEnd = offset + preboot.selectionEnd;
      }
      textarea.focus();
      textarea.setSelectionRange(selectionStart, selectionEnd);
    },
    [newSessionDraftKey, setMessage, textareaRef],
  );
}

/** Fills the composer from an opt-in new-session prefill. */
export function useNewSessionPrefill({
  clientSummarySourceKey,
  setMessage,
  routedPrefillToken,
  pendingTextareaSelectionRef,
}: {
  clientSummarySourceKey: ClientSummarySourceKey;
  setMessage: (value: string) => void;
  routedPrefillToken: string | null | undefined;
  pendingTextareaSelectionRef: PendingTextareaSelectionRef;
}) {
  // Check for opt-in new-session prefill on mount, and again when an in-app
  // navigation brings a new token to an already-mounted form.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the routed token is the trigger; the effect reads window.location.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("prefillToken");
    const record = token
      ? consumeNewSessionPrefillToken(token, clientSummarySourceKey)
      : consumeNewSessionPrefill(clientSummarySourceKey);
    if (!record) return;
    if (token) {
      params.delete("prefillToken");
      const search = params.toString();
      const next = `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
      window.history.replaceState(window.history.state, "", next);
    }
    pendingTextareaSelectionRef.current = {
      value: record.text,
      restore: (textarea) => {
        const position = record.caret === "start" ? 0 : record.text.length;
        textarea.focus();
        textarea.setSelectionRange(position, position);
      },
    };
    setMessage(record.text);
  }, [clientSummarySourceKey, setMessage, routedPrefillToken]);
}
