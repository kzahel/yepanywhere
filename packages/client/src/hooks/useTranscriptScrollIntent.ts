import { type RefObject, useCallback, useEffect, useRef } from "react";
import { selectionIntersectsElement } from "../lib/domSelection";
import { isAtScrollBottom } from "../lib/messageListScrollGeometry";
import {
  eventTargetIsInside,
  isInteractiveScrollTarget,
} from "../lib/messageListScrollTargets";
import {
  FOLLOW_BOTTOM_TOLERANCE_PX,
  movedUpFromFollowPosition,
  readFollowScrollPosition,
} from "../lib/sessionScrollBehavior";
import type { TranscriptFollow } from "./useTranscriptFollow";

const TOUCH_SCROLL_CANCEL_THRESHOLD_PX = 6;
/** A follow-pausing press that moves less than this was a click. */
const FOLLOW_PRESS_CLICK_DISTANCE_PX = 3;

/**
 * Reads what the reader wants from scroll, wheel, touch, press, selection and
 * key events: leaving the live tail, or returning to it.
 */
export function useTranscriptScrollIntent({
  containerRef,
  follow: transcriptFollow,
  inert,
  loadOlderOnDemandRef,
  scheduleSettledScrollState,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  inert: boolean;
  loadOlderOnDemandRef: RefObject<() => void>;
  scheduleSettledScrollState: () => void;
}) {
  const {
    clearForcedCurrentScrollTimers,
    disclosureHeightChangeRestoreRef,
    followPositionRef,
    isProgrammaticScrollRef,
    pendingInitialScrollRestoreRef,
    readerReleaseLowScrollTopRef,
    reportFollowingBottom,
    scrollToBottom,
    setIsScrolledToBottom,
    setNewOutputBelowVisible,
    shouldAutoScrollRef,
    stopFollowingForUpwardScroll,
    stopFollowingForUserScroll,
    thinkingDeltaFollowAllowedRef,
  } = transcriptFollow;
  const keyboardOlderLoadFrameRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  // A primary-button press on transcript content that interrupted follow,
  // with where it started, so a plain click can resume following.
  const followPressRef = useRef<{ x: number; y: number } | null>(null);

  // Track scroll position to determine if user is near bottom.
  // Ignore programmatic scrolls - only user-initiated scrolls should affect auto-scroll state.
  const handleScroll = useCallback(() => {
    // A queued scroll event from the last follow write cannot resume following
    // while a transcript press still owns the view.
    if (isProgrammaticScrollRef.current || followPressRef.current !== null)
      return;

    pendingInitialScrollRestoreRef.current = null;

    const content = containerRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;

    const atBottom = isAtScrollBottom(container, content);
    if (shouldAutoScrollRef.current) {
      if (atBottom) {
        followPositionRef.current = readFollowScrollPosition(container);
        thinkingDeltaFollowAllowedRef.current = true;
        setNewOutputBelowVisible(false);
        setIsScrolledToBottom(true);
        reportFollowingBottom(true);
      } else if (
        movedUpFromFollowPosition(container, followPositionRef.current)
      ) {
        stopFollowingForUpwardScroll(container);
      } else {
        scrollToBottom(container);
      }
      scheduleSettledScrollState();
      return;
    }

    // After a reader release, bottom geometry alone is not a return: a smooth
    // wheel step's first frames, or a slow drag, can still show the last line.
    const releaseLow = readerReleaseLowScrollTopRef.current;
    let returnedDown = true;
    if (releaseLow !== null) {
      readerReleaseLowScrollTopRef.current = Math.min(
        releaseLow,
        container.scrollTop,
      );
      returnedDown =
        container.scrollTop > releaseLow + FOLLOW_BOTTOM_TOLERANCE_PX;
    }
    const follow = atBottom && returnedDown;
    shouldAutoScrollRef.current = follow;
    thinkingDeltaFollowAllowedRef.current = follow;
    if (follow) {
      readerReleaseLowScrollTopRef.current = null;
      followPositionRef.current = readFollowScrollPosition(container);
      setNewOutputBelowVisible(false);
    } else {
      clearForcedCurrentScrollTimers();
    }
    setIsScrolledToBottom(follow);
    reportFollowingBottom(follow);
    scheduleSettledScrollState();
  }, [
    clearForcedCurrentScrollTimers,
    reportFollowingBottom,
    scheduleSettledScrollState,
    scrollToBottom,
    stopFollowingForUpwardScroll,
    readerReleaseLowScrollTopRef,
    thinkingDeltaFollowAllowedRef,
    shouldAutoScrollRef,
    setNewOutputBelowVisible,
    pendingInitialScrollRestoreRef,
    followPositionRef,
    setIsScrolledToBottom,
    isProgrammaticScrollRef,
    containerRef,
  ]);

  // Attach scroll listener to parent container
  useEffect(() => {
    if (inert) {
      return;
    }
    const container = containerRef.current?.parentElement;
    if (!container) return;

    container.addEventListener("scroll", handleScroll);

    return () => {
      container.removeEventListener("scroll", handleScroll);
    };
  }, [handleScroll, inert, containerRef]);

  // Cancel follow before browser scroll events when the user clearly tries to
  // move away from the live tail. Programmatic scroll bursts can otherwise keep
  // the scroll handler muted long enough to rubber-band the viewport back down.
  useEffect(() => {
    if (inert) {
      return;
    }
    const content = containerRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;

    const handleWheel = (event: WheelEvent) => {
      if (!isInteractiveScrollTarget(event.target)) {
        disclosureHeightChangeRestoreRef.current = null;
      }
      if (event.deltaY < 0 && !isInteractiveScrollTarget(event.target)) {
        stopFollowingForUpwardScroll(container);
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      disclosureHeightChangeRestoreRef.current = null;
      touchStartYRef.current = event.touches[0]?.clientY ?? null;
    };

    const handleTouchMove = (event: TouchEvent) => {
      const startY = touchStartYRef.current;
      const currentY = event.touches[0]?.clientY;
      if (
        startY !== null &&
        currentY !== undefined &&
        currentY - startY > TOUCH_SCROLL_CANCEL_THRESHOLD_PX &&
        !isInteractiveScrollTarget(event.target)
      ) {
        stopFollowingForUpwardScroll(container);
      }
    };

    const handleTouchEnd = () => {
      touchStartYRef.current = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      disclosureHeightChangeRestoreRef.current = null;
      followPressRef.current = null;
      if (event.button !== 0 || isInteractiveScrollTarget(event.target)) {
        return;
      }
      if (
        event.pointerType === "mouse" &&
        shouldAutoScrollRef.current &&
        event.target instanceof Node &&
        content.contains(event.target)
      ) {
        // Hold the view still while the button is down: following new output
        // would slide the text out from under a drag selection in progress.
        stopFollowingForUserScroll(container);
        followPressRef.current = { x: event.clientX, y: event.clientY };
      }
      const scrollbarWidth = container.offsetWidth - container.clientWidth;
      if (scrollbarWidth <= 0) {
        return;
      }
      const rect = container.getBoundingClientRect();
      if (event.clientX >= rect.right - scrollbarWidth) {
        stopFollowingForUpwardScroll(container);
        // Native scrollbar focus differs across browser/platform pairs. Make
        // the explicit transcript gesture own subsequent native page keys
        // instead of leaving them attached to the composer or document body.
        container.focus({ preventScroll: true });
      }
    };

    const handlePointerRelease = (event: PointerEvent) => {
      const press = followPressRef.current;
      followPressRef.current = null;
      if (!press) return;
      // A click resumes following; a drag leaves the view where the reader
      // made their selection, as any selection in the transcript does.
      if (
        Math.hypot(event.clientX - press.x, event.clientY - press.y) <
        FOLLOW_PRESS_CLICK_DISTANCE_PX
      ) {
        scrollToBottom(container);
      }
    };

    const handleSelectionChange = () => {
      if (shouldAutoScrollRef.current && selectionIntersectsElement(content)) {
        stopFollowingForUserScroll(container);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isInteractiveScrollTarget(event.target)
      ) {
        return;
      }
      const target = event.target;
      const scrollTargetActive =
        target === document.body ||
        target === document ||
        eventTargetIsInside(target, container);
      if (!scrollTargetActive) {
        return;
      }
      if (
        [
          "ArrowUp",
          "ArrowDown",
          "PageUp",
          "PageDown",
          "Home",
          "End",
          " ",
        ].includes(event.key)
      ) {
        disclosureHeightChangeRestoreRef.current = null;
      }
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      ) {
        stopFollowingForUpwardScroll(container);
      }
      if (
        !event.repeat &&
        (event.key === "PageUp" || event.code === "PageUp") &&
        keyboardOlderLoadFrameRef.current === null
      ) {
        keyboardOlderLoadFrameRef.current = requestAnimationFrame(() => {
          keyboardOlderLoadFrameRef.current = null;
          if (container.scrollTop <= 1) {
            loadOlderOnDemandRef.current();
          }
        });
      }
    };

    container.addEventListener("wheel", handleWheel, { passive: true });
    container.addEventListener("touchstart", handleTouchStart, {
      passive: true,
    });
    container.addEventListener("touchmove", handleTouchMove, {
      passive: true,
    });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, {
      passive: true,
    });
    container.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("pointerup", handlePointerRelease, true);
    document.addEventListener("pointercancel", handlePointerRelease, true);
    document.addEventListener("selectionchange", handleSelectionChange);
    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      container.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("pointerup", handlePointerRelease, true);
      document.removeEventListener("pointercancel", handlePointerRelease, true);
      followPressRef.current = null;
      document.removeEventListener("selectionchange", handleSelectionChange);
      document.removeEventListener("keydown", handleKeyDown, true);
      if (keyboardOlderLoadFrameRef.current !== null) {
        cancelAnimationFrame(keyboardOlderLoadFrameRef.current);
        keyboardOlderLoadFrameRef.current = null;
      }
    };
  }, [
    inert,
    scrollToBottom,
    stopFollowingForUpwardScroll,
    stopFollowingForUserScroll,
    containerRef,
    loadOlderOnDemandRef,
    shouldAutoScrollRef,
    disclosureHeightChangeRestoreRef,
  ]);
}
