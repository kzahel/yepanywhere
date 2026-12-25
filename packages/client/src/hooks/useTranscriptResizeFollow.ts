import { type RefObject, useEffect } from "react";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import type { TranscriptFollow } from "./useTranscriptFollow";

/**
 * Keeps the viewport's place when the transcript or its viewport changes size:
 * at the tail while following, otherwise where the reader was.
 */
export function useTranscriptResizeFollow({
  containerRef,
  follow,
  navMotionCueClearTimerRef,
  restoreRetainedScrollPosition,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  navMotionCueClearTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
  restoreRetainedScrollPosition: (
    snapshot: SessionRouteScrollSnapshot,
  ) => boolean;
}) {
  const {
    clearFollowUpScrollTimer,
    clearForcedCurrentScrollTimers,
    clearProgrammaticScrollRelease,
    disclosureHeightChangeRestoreRef,
    isProgrammaticScrollRef,
    lastHeightRef,
    pendingInitialScrollRestoreRef,
    reportFollowingBottom,
    scrollToBottom,
    setIsScrolledToBottom,
    shouldAutoScrollRef,
  } = follow;
  // Follow both content changes and space reserved by composer-adjacent panels.
  useEffect(() => {
    const container = containerRef.current?.parentElement;
    if (!container) return;

    const scrollContainer = container;
    lastHeightRef.current = scrollContainer.scrollHeight;
    let lastViewportHeight = scrollContainer.clientHeight;

    const resizeObserver = new ResizeObserver(() => {
      const newHeight = scrollContainer.scrollHeight;
      const heightChanged = newHeight !== lastHeightRef.current;
      const viewportHeight = scrollContainer.clientHeight;
      const viewportChanged = viewportHeight !== lastViewportHeight;
      lastViewportHeight = viewportHeight;
      const sizeChanged = heightChanged || viewportChanged;

      if (sizeChanged && disclosureHeightChangeRestoreRef.current) {
        disclosureHeightChangeRestoreRef.current();
        return;
      }

      const pendingInitialRestore = pendingInitialScrollRestoreRef.current;
      if (sizeChanged && pendingInitialRestore) {
        isProgrammaticScrollRef.current = true;
        restoreRetainedScrollPosition(pendingInitialRestore);
        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
        return;
      }

      // Continue an already-active follow through any height change. Growth is
      // the streaming case; a *shrink* is turn completion collapsing the
      // bounded thinking preview and recent-activity rows out of the flow,
      // which used to strand a following reader slightly above the new bottom.
      if (sizeChanged && shouldAutoScrollRef.current) {
        scrollToBottom(scrollContainer);
      } else {
        // A size change must never *start* following — only continue it (the
        // branch above requires shouldAutoScroll already set). Re-arming here
        // from proximity is what trapped the reading area near the bottom.
        lastHeightRef.current = newHeight;
      }
    });

    resizeObserver.observe(scrollContainer);
    // Content can grow without changing the scroll viewport's dimensions.
    if (containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    return () => {
      resizeObserver.disconnect();
      // Clean up any pending scroll on unmount
      clearFollowUpScrollTimer();
      clearProgrammaticScrollRelease();
      clearForcedCurrentScrollTimers();
      if (navMotionCueClearTimerRef.current !== null) {
        clearTimeout(navMotionCueClearTimerRef.current);
      }
    };
  }, [
    clearProgrammaticScrollRelease,
    clearFollowUpScrollTimer,
    clearForcedCurrentScrollTimers,
    restoreRetainedScrollPosition,
    scrollToBottom,
    lastHeightRef,
    isProgrammaticScrollRef,
    shouldAutoScrollRef,
    pendingInitialScrollRestoreRef,
    containerRef,
    navMotionCueClearTimerRef,
    disclosureHeightChangeRestoreRef,
  ]);

  // Preserve relative scroll position when the viewport is resized.
  useEffect(() => {
    let pendingFrame = 0;
    let anchorFromBottom = 0;
    let preserveAutoScroll = true;

    const handleResize = () => {
      const container = containerRef.current?.parentElement;
      if (!container || isProgrammaticScrollRef.current) return;

      preserveAutoScroll = shouldAutoScrollRef.current;
      anchorFromBottom = preserveAutoScroll
        ? 0
        : Math.max(
            0,
            container.scrollHeight -
              container.scrollTop -
              container.clientHeight,
          );

      if (pendingFrame !== 0) {
        cancelAnimationFrame(pendingFrame);
      }

      pendingFrame = requestAnimationFrame(() => {
        const resizeContainer = containerRef.current?.parentElement;
        if (!resizeContainer) return;

        if (preserveAutoScroll) {
          scrollToBottom(resizeContainer);
          return;
        }

        const targetScrollTop = Math.max(
          0,
          resizeContainer.scrollHeight -
            resizeContainer.clientHeight -
            anchorFromBottom,
        );

        isProgrammaticScrollRef.current = true;
        resizeContainer.scrollTop = targetScrollTop;
        lastHeightRef.current = resizeContainer.scrollHeight;
        shouldAutoScrollRef.current = false;
        setIsScrolledToBottom(false);
        reportFollowingBottom(false);

        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      });
    };

    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      if (pendingFrame !== 0) {
        cancelAnimationFrame(pendingFrame);
      }
    };
  }, [
    reportFollowingBottom,
    scrollToBottom,
    lastHeightRef,
    shouldAutoScrollRef,
    containerRef,
    isProgrammaticScrollRef,
    setIsScrolledToBottom,
  ]);
}
