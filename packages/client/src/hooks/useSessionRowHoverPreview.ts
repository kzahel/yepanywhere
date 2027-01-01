import { useCallback, useEffect, useRef } from "react";
import type { SessionStatus } from "../types";
import { useHoverCardSettings } from "./useHoverCardAppearance";
import { useSessionHoverCardController } from "./useSessionHoverCardController";
import {
  useTooltipMode,
  useVisibilityAwareTextTooltip,
} from "./useTooltipAppearance";

export type SessionRowTitleTooltip = ReturnType<
  typeof useVisibilityAwareTextTooltip<HTMLElement>
>;

/**
 * Hover card for every list surface (sidebar compact + all-sessions / search
 * cards): a rich hover panel (full first user turn, status line, and the most
 * recent agent turn). The panel (SessionHoverCard) self-positions from this
 * row geometry, preferring open space beyond the row before it falls back to
 * a cursor-relative viewport clamp.
 */
export function useSessionRowHoverPreview({
  supportsHoverCard,
  requiresLinkTarget,
  titleTooltip,
  omittedTitle,
  projectId,
  sessionId,
  lastAgentText,
  owner,
}: {
  supportsHoverCard: boolean;
  /** Only the session link previews, as in rows that also hold results. */
  requiresLinkTarget: boolean;
  titleTooltip: string;
  /** The full title when the row is known to show something else. */
  omittedTitle: string | null;
  projectId: string;
  sessionId: string;
  lastAgentText: string | undefined;
  owner: SessionStatus["owner"] | undefined;
}) {
  const { showDelayMs, warmShowDelayMs, maxHeightPx } = useHoverCardSettings();
  const tooltipMode = useTooltipMode();
  const rowRef = useRef<HTMLLIElement>(null);
  // True while this row's ... menu is open; suppresses new card shows.
  const menuOpenRef = useRef(false);

  // Themed mode may enrich every provider-backed list row with a rich preview.
  // Native mode stays browser-owned and falls back to the title only when the
  // rendered row actually clips it.
  const showHoverCard = supportsHoverCard && tooltipMode === "themed";
  const titleTooltipAttributes = useVisibilityAwareTextTooltip<HTMLElement>(
    showHoverCard ? null : titleTooltip,
    showHoverCard ? null : omittedTitle,
  );

  const {
    anchor,
    hoverCardId,
    clear: clearPreview,
    onPointerEnter: enterPreview,
    onPointerMove: movePreview,
    onPointerLeave: leavePreview,
  } = useSessionHoverCardController({
    targetRef: rowRef,
    showDelayMs,
    warmShowDelayMs,
    enabled: showHoverCard,
    refreshPreview: { projectId, sessionId, lastAgentText, owner },
  });

  const handlePreviewPointer = (
    e: React.PointerEvent<HTMLLIElement>,
    handle: typeof enterPreview,
  ) => {
    if (
      menuOpenRef.current ||
      // A row's children and their arrow have tooltips of their own. The event
      // still has to reach the document, where TooltipLayer listens.
      (e.target instanceof Element &&
        e.target.closest("[data-session-row-children]")) ||
      (requiresLinkTarget &&
        (!(e.target instanceof Element) ||
          !e.target.closest("[data-session-list-item__link]")))
    ) {
      clearPreview();
      return;
    }
    handle(e);
  };

  // A fixed card would drift if the sidebar scrolls under it; clear only when
  // the row's own scroll ancestors move. Transcript autoscroll elsewhere should
  // not dismiss a sidebar preview.
  useEffect(() => {
    if (!anchor) return;
    const handleScroll = (event: Event) => {
      const row = rowRef.current;
      const target = event.target;
      if (!row || target === window || !(target instanceof Node)) {
        clearPreview();
        return;
      }
      if (target.contains(row)) {
        clearPreview();
      }
    };
    const handleResize = () => clearPreview();
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [anchor, clearPreview]);

  // The ... menu opening dismisses the card and, while open, suppresses new
  // shows so cursor moves over the row/menu do not pop cards. Hovering the
  // trigger itself no longer cancels — the card sits under the menu anyway.
  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (open) clearPreview();
    },
    [clearPreview],
  );

  return {
    rowRef,
    /** Where to show the card; null while there is none to show. */
    hoverCard:
      showHoverCard && anchor ? { hoverCardId, anchor, maxHeightPx } : null,
    clearPreview,
    handleMenuOpenChange,
    titleTooltipAttributes,
    rowPointerHandlers: showHoverCard
      ? {
          onPointerEnter: (e: React.PointerEvent<HTMLLIElement>) =>
            handlePreviewPointer(e, enterPreview),
          onPointerMove: (e: React.PointerEvent<HTMLLIElement>) =>
            handlePreviewPointer(e, movePreview),
          onPointerLeave: leavePreview,
          onWheel: clearPreview,
        }
      : undefined,
  };
}
