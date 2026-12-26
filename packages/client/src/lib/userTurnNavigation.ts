import type { UserTurnNavAnchor } from "../components/userTurnRailLayout";
import { findRenderRow } from "./scrollAnchors";

const USER_TURN_NAV_SCROLL_OFFSET_PX = 12;
const USER_TURN_NAV_VISIBILITY_TOLERANCE_PX = 1;
const EDITABLE_KEYBOARD_TARGET_SELECTOR =
  "input, textarea, select, [contenteditable='true']";

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(EDITABLE_KEYBOARD_TARGET_SELECTOR) !== null
  );
}

export function getAdjacentHiddenUserTurnTarget(
  anchors: readonly UserTurnNavAnchor[],
  messageList: HTMLDivElement,
  scrollContainer: HTMLElement,
  direction: "previous" | "next",
  getRenderIdTop?: (id: string) => number | null,
): string | null {
  const viewport = scrollContainer.getBoundingClientRect();
  const viewportTop = scrollContainer.scrollTop;
  const viewportBottom = viewportTop + scrollContainer.clientHeight;
  const alignmentTop = viewportTop + USER_TURN_NAV_SCROLL_OFFSET_PX;
  let candidate: { id: string; top: number } | null = null;

  for (const anchor of anchors) {
    const targetId = anchor.targetId ?? anchor.id;
    const row = findRenderRow(messageList, targetId);
    const rect = row?.getBoundingClientRect();
    const top = rect
      ? scrollContainer.scrollTop + rect.top - viewport.top
      : getRenderIdTop?.(targetId);
    if (top === null || top === undefined) continue;
    const bottom = rect ? top + rect.height : top + 1;
    const fullyVisible =
      top >= viewportTop - USER_TURN_NAV_VISIBILITY_TOLERANCE_PX &&
      bottom <= viewportBottom + USER_TURN_NAV_VISIBILITY_TOLERANCE_PX;
    if (fullyVisible) continue;

    if (
      direction === "previous" &&
      top < alignmentTop - USER_TURN_NAV_VISIBILITY_TOLERANCE_PX &&
      (!candidate || top > candidate.top)
    ) {
      candidate = { id: targetId, top };
    }
    if (
      direction === "next" &&
      top > alignmentTop + USER_TURN_NAV_VISIBILITY_TOLERANCE_PX &&
      (!candidate || top < candidate.top)
    ) {
      candidate = { id: targetId, top };
    }
  }

  return candidate?.id ?? null;
}

export function getUserTurnNavigationDirection(
  event: KeyboardEvent,
): "previous" | "next" | null {
  const plainTurnKey =
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !isEditableKeyboardTarget(event.target);
  if (plainTurnKey && (event.key === "Home" || event.code === "Home")) {
    return "previous";
  }
  if (plainTurnKey && (event.key === "End" || event.code === "End")) {
    return "next";
  }
  if (
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.getModifierState("AltGraph")
  ) {
    if (event.key === "ArrowUp" || event.code === "ArrowUp") {
      return "previous";
    }
    if (event.key === "ArrowDown" || event.code === "ArrowDown") {
      return "next";
    }
  }
  return null;
}
