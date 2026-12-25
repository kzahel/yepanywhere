import { type RefObject, useCallback, useRef, useState } from "react";
import type { UserTurnNavMotionCue } from "../components/UserTurnNavigator";
import { programmaticFocus } from "../lib/programmaticFocus";
import { findRenderRow } from "../lib/scrollAnchors";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { TranscriptRenderWindow } from "./useTranscriptRenderWindow";

const NAV_MOTION_CUE_CLEAR_MS = 760;

export type ScrollToRenderId = ReturnType<
  typeof useTranscriptRenderTargets
>["scrollToRenderId"];

/**
 * Scrolls to a render row by id. A row outside the render window is revealed
 * first, then aligned once it has a real height.
 */
export function useTranscriptRenderTargets({
  containerRef,
  follow,
  transcriptRenderWindow,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  transcriptRenderWindow: Pick<
    TranscriptRenderWindow<unknown>,
    "discardPendingAnchor" | "getRenderIdTop" | "revealRenderId"
  >;
}) {
  const {
    clearProgrammaticScrollRelease,
    isInitialLoadRef,
    isProgrammaticScrollRef,
    pendingInitialScrollRestoreRef,
    programmaticScrollReleaseFrameRef,
    setIsScrolledToBottom,
    shouldAutoScrollRef,
  } = follow;
  const navMotionCueTokenRef = useRef(0);
  const navMotionCueClearTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const revealRenderTargetFrameRef = useRef<number | null>(null);
  const [navMotionCue, setNavMotionCue] = useState<UserTurnNavMotionCue | null>(
    null,
  );

  const showNavMotionCue = useCallback((direction: "up" | "down") => {
    if (navMotionCueClearTimerRef.current !== null) {
      clearTimeout(navMotionCueClearTimerRef.current);
    }
    navMotionCueTokenRef.current += 1;
    setNavMotionCue({
      direction,
      token: navMotionCueTokenRef.current,
    });
    navMotionCueClearTimerRef.current = setTimeout(() => {
      setNavMotionCue(null);
      navMotionCueClearTimerRef.current = null;
    }, NAV_MOTION_CUE_CLEAR_MS);
  }, []);

  const scrollToRenderId = useCallback(
    (
      id: string,
      behavior: ScrollBehavior,
      align: "start" | "center" = "start",
      showMotionCue = false,
      questionId?: string,
      onResolved?: (found: boolean) => void,
    ) => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!scrollContainer) {
        onResolved?.(false);
        return;
      }
      pendingInitialScrollRestoreRef.current = null;
      // Explicit navigation supersedes even a first-load restore arriving later.
      isInitialLoadRef.current = false;
      shouldAutoScrollRef.current = false;
      setIsScrolledToBottom(false);
      const scrollMountedRow = (withMotionCue: boolean): boolean => {
        const currentList = containerRef.current;
        const currentContainer = currentList?.parentElement;
        const row = questionId
          ? currentList?.querySelector<HTMLElement>(
              `[data-async-question-reply="${CSS.escape(questionId)}"]`,
            )
          : findRenderRow(currentList, id);
        if (!currentContainer || !row?.isConnected) return false;
        const scrollRect = currentContainer.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        if (rowRect.width === 0 && rowRect.height === 0) return false;
        const offset =
          align === "center"
            ? Math.max(0, (currentContainer.clientHeight - rowRect.height) / 2)
            : 12;
        const nextTop = Math.max(
          0,
          currentContainer.scrollTop + rowRect.top - scrollRect.top - offset,
        );
        // Keep the explicit target anchored while cold renderers settle their
        // heights. The existing resize owner restores it; user scroll releases it.
        if (!questionId) {
          pendingInitialScrollRestoreRef.current = {
            atBottom: false,
            following: false,
            scrollTop: nextTop,
            scrollHeight: currentContainer.scrollHeight,
            clientHeight: currentContainer.clientHeight,
            anchor: { id, topOffset: offset },
            updatedAtMs: Date.now(),
          };
        }
        // Question jumps run from frames and layout retries, not a key or
        // click, so they leave an embedded app's focus alone.
        if (Math.abs(nextTop - currentContainer.scrollTop) < 1) {
          if (questionId)
            programmaticFocus(row.querySelector("textarea"), {
              preventScroll: true,
            });
          return true;
        }
        if (withMotionCue) {
          showNavMotionCue(
            nextTop < currentContainer.scrollTop ? "up" : "down",
          );
        }
        clearProgrammaticScrollRelease();
        isProgrammaticScrollRef.current = true;
        programmaticScrollReleaseFrameRef.current = requestAnimationFrame(
          () => {
            programmaticScrollReleaseFrameRef.current = null;
            isProgrammaticScrollRef.current = false;
          },
        );
        if (typeof currentContainer.scrollTo === "function") {
          currentContainer.scrollTo({ top: nextTop, behavior });
        } else {
          currentContainer.scrollTop = nextTop;
        }
        if (questionId)
          programmaticFocus(row.querySelector("textarea"), {
            preventScroll: true,
          });
        return true;
      };

      // An anchor captured before this jump would restore the old position on
      // the window's next commit, undoing the jump.
      transcriptRenderWindow.discardPendingAnchor();
      if (scrollMountedRow(showMotionCue)) {
        onResolved?.(true);
        return;
      }
      const estimatedTop = transcriptRenderWindow.getRenderIdTop(id);
      if (estimatedTop === null || !transcriptRenderWindow.revealRenderId(id)) {
        onResolved?.(false);
        return;
      }
      const estimatedOffset =
        align === "center" ? scrollContainer.clientHeight / 2 : 12;
      const nextTop = Math.max(0, estimatedTop - estimatedOffset);
      if (showMotionCue) {
        showNavMotionCue(nextTop < scrollContainer.scrollTop ? "up" : "down");
      }
      if (typeof scrollContainer.scrollTo === "function") {
        scrollContainer.scrollTo({ top: nextTop, behavior });
      } else {
        scrollContainer.scrollTop = nextTop;
      }
      if (revealRenderTargetFrameRef.current !== null) {
        cancelAnimationFrame(revealRenderTargetFrameRef.current);
      }
      let attemptsRemaining = 2;
      const settleRevealedRow = () => {
        revealRenderTargetFrameRef.current = requestAnimationFrame(() => {
          revealRenderTargetFrameRef.current = null;
          const found = scrollMountedRow(false);
          if (!found && attemptsRemaining > 0) {
            attemptsRemaining -= 1;
            settleRevealedRow();
          } else {
            onResolved?.(found);
          }
        });
      };
      settleRevealedRow();
    },
    [
      clearProgrammaticScrollRelease,
      showNavMotionCue,
      transcriptRenderWindow.discardPendingAnchor,
      transcriptRenderWindow.getRenderIdTop,
      transcriptRenderWindow.revealRenderId,
      shouldAutoScrollRef,
      programmaticScrollReleaseFrameRef,
      isInitialLoadRef,
      setIsScrolledToBottom,
      pendingInitialScrollRestoreRef,
      isProgrammaticScrollRef,
      containerRef,
    ],
  );

  return {
    navMotionCue,
    navMotionCueClearTimerRef,
    revealRenderTargetFrameRef,
    scrollToRenderId,
  };
}
