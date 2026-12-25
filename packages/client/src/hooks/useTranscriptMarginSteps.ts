import { type RefObject, useCallback } from "react";
import type { TranscriptFollow } from "./useTranscriptFollow";
import { useTranscriptMarginNavigation } from "./useTranscriptMarginNavigation";

/**
 * Opt-in margin navigation (topics/turn-rail-marker-layout.md): a plain
 * click on a row's margin, not on its content or controls, scrolls so the
 * next row at the same outline level lands under the pointer; right-click
 * goes to the previous one. Repeated clicks without moving the mouse
 * therefore step through the outline. Outline levels are the top level and
 * each rewound group. Modified clicks and clicks that end a text selection
 * keep their browser meaning.
 */
export function useTranscriptMarginSteps({
  containerRef,
  follow,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
}) {
  const { isProgrammaticScrollRef, stopFollowingForUserScroll } = follow;
  const { transcriptMarginNavigationEnabled } = useTranscriptMarginNavigation();
  const navigateFromMargin = useCallback(
    (event: React.MouseEvent<HTMLElement>, direction: 1 | -1): boolean => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return false;
      }
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return false;
      const target = event.target as HTMLElement;
      const row = target.closest<HTMLElement>("[data-message-render-row]");
      if (!row || target !== row) return false;
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!messageList || !scrollContainer) return false;
      const level = row.dataset.rewoundGroup ?? "";
      const rows = Array.from(
        messageList.querySelectorAll<HTMLElement>("[data-message-render-row]"),
      ).filter((candidate) => (candidate.dataset.rewoundGroup ?? "") === level);
      const next = rows[rows.indexOf(row) + direction];
      if (!next) return false;
      stopFollowingForUserScroll(scrollContainer);
      isProgrammaticScrollRef.current = true;
      // Land the next row's top just above the pointer so its margin is the
      // click target for the following step.
      scrollContainer.scrollTop +=
        next.getBoundingClientRect().top - (event.clientY - 12);
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
      return true;
    },
    [stopFollowingForUserScroll, isProgrammaticScrollRef, containerRef],
  );
  const handleMarginClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (navigateFromMargin(event, 1)) event.preventDefault();
    },
    [navigateFromMargin],
  );
  const handleMarginContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (navigateFromMargin(event, -1)) event.preventDefault();
    },
    [navigateFromMargin],
  );

  return {
    handleMarginClick,
    handleMarginContextMenu,
    transcriptMarginNavigationEnabled,
  };
}
