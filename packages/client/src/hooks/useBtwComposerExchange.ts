import { type RefObject, useCallback, useEffect, useRef } from "react";
import { useToastContext } from "../contexts/ToastContext";
import type { createSessionComposerSend } from "../lib/sessionComposerSend";
import { appendComposerTransferDraft } from "../lib/sessionComposerSubmission";
import { resolveComposerSessionOperation } from "../lib/slashCommands";
import type { useBtwAsides } from "./useBtwAsides";
import type { DraftControls } from "./useDraftPersistence";

/**
 * Text passing between the session's composer and its `/btw` asides:
 * sending to the focused aside, and moving an aside's turn into the main
 * composer, held back while that composer writes to an aside.
 */
export function useBtwComposerExchange({
  btwAsides: {
    focusedBtwAside,
    mainComposerForAside,
    runBtwAsideTurn,
    setAsideDraft,
    setFocusedBtwAsideId,
  },
  closeFocusedBtwAside,
  draftControlsRef,
  handleSendRef,
  syntheticDoneEnabled,
}: {
  btwAsides: ReturnType<typeof useBtwAsides>;
  closeFocusedBtwAside: () => boolean;
  draftControlsRef: RefObject<DraftControls | null>;
  handleSendRef: RefObject<
    ReturnType<typeof createSessionComposerSend>["handleSend"]
  >;
  syntheticDoneEnabled: boolean;
}) {
  const { showToast } = useToastContext();
  const pendingMotherComposerTransferRef = useRef<string | null>(null);

  const handleFocusedBtwSend = useCallback(
    (text: string, source: "main" | "pane" = "main") => {
      if (!focusedBtwAside) {
        void handleSendRef.current(text);
        return;
      }
      const sessionOperation = resolveComposerSessionOperation({
        text,
        routesToFocusedAside: true,
        syntheticDoneEnabled,
        hasAttachments: false,
      });
      if (sessionOperation.kind === "focused-aside" && closeFocusedBtwAside()) {
        return;
      }
      if (sessionOperation.kind === "blocked") {
        if (source === "pane") {
          setAsideDraft(text);
        } else {
          draftControlsRef.current?.setDraft(text);
        }
        showToast(sessionOperation.message, "error");
        return;
      }
      void runBtwAsideTurn(
        focusedBtwAside,
        text,
        focusedBtwAside.status === "draft" && !focusedBtwAside.sessionId,
      );
    },
    [
      closeFocusedBtwAside,
      focusedBtwAside,
      runBtwAsideTurn,
      setAsideDraft,
      showToast,
      syntheticDoneEnabled,
      draftControlsRef,
      handleSendRef,
    ],
  );

  const applyMotherComposerTransfer = useCallback(
    (controls: DraftControls, text: string) => {
      const nextDraft = appendComposerTransferDraft(controls.getDraft(), text);
      controls.setDraft(nextDraft);
      showToast("Inserted /btw turn into Mother composer.", "info");
    },
    [showToast],
  );

  const flushPendingMotherComposerTransfer = useCallback(
    (controls = draftControlsRef.current) => {
      if (mainComposerForAside || !controls) {
        return;
      }
      const pendingText = pendingMotherComposerTransferRef.current;
      if (!pendingText) {
        return;
      }
      pendingMotherComposerTransferRef.current = null;
      applyMotherComposerTransfer(controls, pendingText);
    },
    [applyMotherComposerTransfer, mainComposerForAside, draftControlsRef],
  );

  useEffect(() => {
    flushPendingMotherComposerTransfer();
  }, [flushPendingMotherComposerTransfer]);

  const transferBtwTurnToMotherComposer = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }

      if (mainComposerForAside) {
        pendingMotherComposerTransferRef.current = trimmed;
        setFocusedBtwAsideId(null);
        return;
      }

      const controls = draftControlsRef.current;
      if (!controls) {
        pendingMotherComposerTransferRef.current = trimmed;
        return;
      }
      applyMotherComposerTransfer(controls, trimmed);
    },
    [
      applyMotherComposerTransfer,
      mainComposerForAside,
      setFocusedBtwAsideId,
      draftControlsRef,
    ],
  );

  return {
    handleFocusedBtwSend,
    flushPendingMotherComposerTransfer,
    transferBtwTurnToMotherComposer,
  };
}
