import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isNearScrollBottom } from "../lib/messageListScrollGeometry";
import {
  type FollowScrollPosition,
  readFollowScrollPosition,
} from "../lib/sessionScrollBehavior";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import type { TranscriptPosition } from "./useTranscriptPosition";

export const FOLLOW_CATCH_UP_DELAYS_MS = [50, 120, 240, 480, 960, 1600, 2400];

export type TranscriptFollow = ReturnType<typeof useTranscriptFollow>;

/**
 * Whether the transcript follows its live tail, and the writes that keep it
 * there. This owns the refs every other scroll hook reads or releases: follow
 * intent, the programmatic-scroll mute, and the catch-up timers behind them
 * (topics/scrollback-view-stability.md).
 */
export function useTranscriptFollow({
  containerRef,
  isProcessing,
  isStreaming,
  position,
  reportFollowingBottom,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  isProcessing: boolean;
  isStreaming: boolean;
  position: TranscriptPosition;
  reportFollowingBottom: (followingBottom: boolean) => void;
}) {
  const { publishTranscriptPosition, scrollPositionTimestampMsRef } = position;
  const shouldAutoScrollRef = useRef(true);
  const isInitialLoadRef = useRef(true);
  const pendingInitialScrollRestoreRef =
    useRef<SessionRouteScrollSnapshot | null>(null);
  const isProgrammaticScrollRef = useRef(false);
  const lastHeightRef = useRef(0);
  const disclosureHeightChangeRestoreRef = useRef<(() => void) | null>(null);
  const followPositionRef = useRef<FollowScrollPosition | null>(null);
  // Lowest scrollTop since the reader released follow, or null when follow was
  // last engaged. Bottom geometry re-acquires follow only after the reader moves
  // back down from it, so a slow upward scroll that is still inside the bottom
  // slack accumulates instead of being re-pinned one step at a time.
  const readerReleaseLowScrollTopRef = useRef<number | null>(null);
  const followUpScrollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const forcedCurrentScrollTimersRef = useRef<ReturnType<typeof setTimeout>[]>(
    [],
  );
  const programmaticScrollReleaseRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const programmaticScrollReleaseFrameRef = useRef<number | null>(null);
  const thinkingDeltaFollowAllowedRef = useRef(false);
  const wasTurnActiveRef = useRef(false);
  const [isScrolledToBottom, setIsScrolledToBottom] = useState(true);
  const [newOutputBelowVisible, setNewOutputBelowVisible] = useState(false);

  const clearProgrammaticScrollRelease = useCallback(() => {
    if (programmaticScrollReleaseRef.current !== null) {
      clearTimeout(programmaticScrollReleaseRef.current);
      programmaticScrollReleaseRef.current = null;
    }
    if (programmaticScrollReleaseFrameRef.current !== null) {
      cancelAnimationFrame(programmaticScrollReleaseFrameRef.current);
      programmaticScrollReleaseFrameRef.current = null;
    }
  }, []);

  // Scroll to bottom, marking it as programmatic so scroll handler ignores it
  const scrollToBottom = useCallback(
    (container: HTMLElement, behavior: ScrollBehavior = "auto") => {
      disclosureHeightChangeRestoreRef.current = null;
      isProgrammaticScrollRef.current = true;
      clearProgrammaticScrollRelease();
      const top = Math.max(0, container.scrollHeight - container.clientHeight);
      if (behavior === "auto") {
        container.scrollTop = top;
      } else {
        container.scrollTo({ top, behavior });
      }
      lastHeightRef.current = container.scrollHeight;
      followPositionRef.current = readFollowScrollPosition(container, top);
      readerReleaseLowScrollTopRef.current = null;
      setIsScrolledToBottom(true);
      reportFollowingBottom(true);
      scrollPositionTimestampMsRef.current = null;
      publishTranscriptPosition();
      setNewOutputBelowVisible(false);

      // Clear programmatic flag after scroll events have fired
      const releaseProgrammaticScroll = () => {
        isProgrammaticScrollRef.current = false;
        programmaticScrollReleaseRef.current = null;
        programmaticScrollReleaseFrameRef.current = null;
        if (isNearScrollBottom(container)) {
          shouldAutoScrollRef.current = true;
          setIsScrolledToBottom(true);
        }
      };
      if (behavior === "smooth") {
        programmaticScrollReleaseRef.current = setTimeout(
          releaseProgrammaticScroll,
          520,
        );
      } else {
        programmaticScrollReleaseFrameRef.current = requestAnimationFrame(
          releaseProgrammaticScroll,
        );
      }

      // Schedule a follow-up scroll to catch any async rendering (markdown, syntax highlighting)
      if (followUpScrollRef.current !== null) {
        clearTimeout(followUpScrollRef.current);
      }
      followUpScrollRef.current = setTimeout(() => {
        followUpScrollRef.current = null;
        if (shouldAutoScrollRef.current) {
          isProgrammaticScrollRef.current = true;
          const followUpTop = Math.max(
            0,
            container.scrollHeight - container.clientHeight,
          );
          if (behavior === "auto") {
            container.scrollTop = followUpTop;
          } else {
            container.scrollTo({ top: followUpTop, behavior });
          }
          lastHeightRef.current = container.scrollHeight;
          setIsScrolledToBottom(true);
          if (
            programmaticScrollReleaseRef.current === null &&
            programmaticScrollReleaseFrameRef.current === null
          ) {
            programmaticScrollReleaseFrameRef.current = requestAnimationFrame(
              () => {
                programmaticScrollReleaseFrameRef.current = null;
                isProgrammaticScrollRef.current = false;
              },
            );
          }
        }
      }, 50);
    },
    [
      clearProgrammaticScrollRelease,
      publishTranscriptPosition,
      reportFollowingBottom,
      scrollPositionTimestampMsRef,
    ],
  );

  const clearForcedCurrentScrollTimers = useCallback(() => {
    for (const timer of forcedCurrentScrollTimersRef.current) {
      clearTimeout(timer);
    }
    forcedCurrentScrollTimersRef.current = [];
  }, []);

  const clearFollowUpScrollTimer = useCallback(() => {
    if (followUpScrollRef.current !== null) {
      clearTimeout(followUpScrollRef.current);
      followUpScrollRef.current = null;
    }
  }, []);

  const stopFollowingForUserScroll = useCallback(
    (container: HTMLElement | null | undefined) => {
      disclosureHeightChangeRestoreRef.current = null;
      pendingInitialScrollRestoreRef.current = null;
      shouldAutoScrollRef.current = false;
      thinkingDeltaFollowAllowedRef.current = false;
      isProgrammaticScrollRef.current = false;
      clearProgrammaticScrollRelease();
      clearFollowUpScrollTimer();
      clearForcedCurrentScrollTimers();
      readerReleaseLowScrollTopRef.current = null;
      if (container) {
        lastHeightRef.current = container.scrollHeight;
      }
      setIsScrolledToBottom(false);
      reportFollowingBottom(false);
    },
    [
      clearProgrammaticScrollRelease,
      clearFollowUpScrollTimer,
      clearForcedCurrentScrollTimers,
      reportFollowingBottom,
    ],
  );

  // Navigation and selection stops leave bottom geometry free to re-acquire
  // follow; an upward scroll gesture must first be undone by moving back down.
  const stopFollowingForUpwardScroll = useCallback(
    (container: HTMLElement) => {
      stopFollowingForUserScroll(container);
      readerReleaseLowScrollTopRef.current = container.scrollTop;
    },
    [stopFollowingForUserScroll],
  );

  const forceScrollToCurrent = useCallback(
    (
      delays: readonly number[] = FOLLOW_CATCH_UP_DELAYS_MS,
      options: { allowThinkingDeltas?: boolean } = {},
    ) => {
      pendingInitialScrollRestoreRef.current = null;
      shouldAutoScrollRef.current = true;
      if (options.allowThinkingDeltas) {
        thinkingDeltaFollowAllowedRef.current = true;
      }
      const container = containerRef.current?.parentElement;
      if (container) {
        scrollToBottom(container);
      }

      clearForcedCurrentScrollTimers();
      forcedCurrentScrollTimersRef.current = delays.map((delay) =>
        setTimeout(() => {
          if (!shouldAutoScrollRef.current) {
            return;
          }
          const currentContainer = containerRef.current?.parentElement;
          if (currentContainer) {
            scrollToBottom(currentContainer);
          }
        }, delay),
      );
    },
    [clearForcedCurrentScrollTimers, scrollToBottom, containerRef],
  );

  // On a turn ending, re-assert follow before the browser reacts to the
  // finalization height change. A completing turn collapses its bounded
  // thinking preview and recent-activity rows out of the flow (a shrink), and
  // the browser's clamp-fired scroll event would otherwise run the scroll
  // handler, read the shrink as a user scroll-away, and drop follow. Reading
  // shouldAutoScroll in a layout effect captures the pre-finalization intent
  // (scroll events dispatch after layout effects run), so a reader on the live
  // tail rides down to the new bottom instead of being stranded above it.
  useLayoutEffect(() => {
    const turnActive = isProcessing || isStreaming;
    const wasActive = wasTurnActiveRef.current;
    wasTurnActiveRef.current = turnActive;
    if (wasActive && !turnActive && shouldAutoScrollRef.current) {
      forceScrollToCurrent();
    }
  }, [isProcessing, isStreaming, forceScrollToCurrent]);

  return {
    clearFollowUpScrollTimer,
    clearForcedCurrentScrollTimers,
    clearProgrammaticScrollRelease,
    disclosureHeightChangeRestoreRef,
    followPositionRef,
    forceScrollToCurrent,
    isInitialLoadRef,
    isProgrammaticScrollRef,
    isScrolledToBottom,
    lastHeightRef,
    newOutputBelowVisible,
    pendingInitialScrollRestoreRef,
    programmaticScrollReleaseFrameRef,
    readerReleaseLowScrollTopRef,
    reportFollowingBottom,
    scrollToBottom,
    setIsScrolledToBottom,
    setNewOutputBelowVisible,
    shouldAutoScrollRef,
    stopFollowingForUpwardScroll,
    stopFollowingForUserScroll,
    thinkingDeltaFollowAllowedRef,
  };
}
