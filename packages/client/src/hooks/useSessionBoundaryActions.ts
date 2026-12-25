import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
} from "react";
import { api } from "../api/client";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import { activityBus } from "../lib/activityBus";
import { resolveComposerDoneTarget } from "../lib/slashCommands";
import type { useBtwAsides } from "./useBtwAsides";
import type { DraftControls } from "./useDraftPersistence";
import type { useSession } from "./useSession";

/**
 * Ending work from the session page: `/done`, `/archive` and `/terminate`
 * for the session, and `/done` for the focused aside.
 */
export function useSessionBoundaryActions({
  live: { actualSessionId, setDeferredMessages, fetchNewMessages },
  btwAsides: { focusedBtwAside, hideBtwAside, mainComposerForAside },
  draftControlsRef,
  setLocalIsArchived,
  setScrollTrigger,
  syntheticDoneEnabled,
}: {
  live: Pick<
    ReturnType<typeof useSession>,
    "actualSessionId" | "setDeferredMessages" | "fetchNewMessages"
  >;
  btwAsides: ReturnType<typeof useBtwAsides>;
  draftControlsRef: RefObject<DraftControls | null>;
  setLocalIsArchived: Dispatch<SetStateAction<boolean | undefined>>;
  setScrollTrigger: Dispatch<SetStateAction<number>>;
  syntheticDoneEnabled: boolean;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const handleSyntheticSessionBoundary = useCallback(
    async (command: "done" | "archive" | "terminate") => {
      try {
        const result =
          command === "terminate"
            ? await api.terminateSession(actualSessionId)
            : command === "archive"
              ? await api.archiveSession(actualSessionId)
              : await api.markSessionDone(actualSessionId);
        // The composer cleared the command optimistically but kept the
        // localStorage recovery copy. Without this the text is restored on
        // remount and the session keeps a "Draft" badge for a command it
        // already consumed.
        draftControlsRef.current?.confirmInputClear();
        if (command !== "done") {
          setLocalIsArchived(true);
          activityBus.emitLocal("session-metadata-changed", {
            type: "session-metadata-changed",
            sessionId: actualSessionId,
            archived: true,
            timestamp: new Date().toISOString(),
          });
        }
        if (result.deferredMessages) {
          setDeferredMessages(result.deferredMessages);
        }
        if (result.queued !== true) {
          await fetchNewMessages();
        }
        setScrollTrigger((previous) => previous + 1);
      } catch {
        draftControlsRef.current?.restoreFromStorage();
        showToast(
          t(
            command === "terminate"
              ? "syntheticTerminateFailed"
              : command === "archive"
                ? "syntheticArchiveFailed"
                : "syntheticDoneFailed",
          ),
          "error",
        );
      }
    },
    [
      actualSessionId,
      fetchNewMessages,
      setDeferredMessages,
      showToast,
      t,
      draftControlsRef,
      setLocalIsArchived,
      setScrollTrigger,
    ],
  );

  const closeFocusedBtwAside = useCallback(() => {
    if (!focusedBtwAside) {
      return false;
    }
    hideBtwAside(focusedBtwAside.id);
    return true;
  }, [focusedBtwAside, hideBtwAside]);

  const handleDoneAction = useCallback(() => {
    const target = resolveComposerDoneTarget({
      text: "/done",
      routesToFocusedAside: mainComposerForAside,
      syntheticDoneEnabled,
      hasAttachments: false,
    });
    if (target === "focused-aside") {
      if (closeFocusedBtwAside()) {
        draftControlsRef.current?.confirmInputClear();
      }
      return;
    }
    if (target === "synthetic-session") {
      void handleSyntheticSessionBoundary("done");
    }
  }, [
    closeFocusedBtwAside,
    handleSyntheticSessionBoundary,
    mainComposerForAside,
    syntheticDoneEnabled,
    draftControlsRef,
  ]);
  return {
    handleSyntheticSessionBoundary,
    closeFocusedBtwAside,
    handleDoneAction,
  };
}
