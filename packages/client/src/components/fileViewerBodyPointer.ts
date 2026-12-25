import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

function onInteractiveElement(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest(
      "button, input, textarea, select, a[href], [contenteditable='true']",
    ) !== null
  );
}

/** Give the body keyboard scrolling when its text is pressed. */
export function focusViewerBodyOnPointerDown(
  event: ReactPointerEvent<HTMLDivElement>,
): void {
  if (event.button > 0 || onInteractiveElement(event.target)) return;
  event.currentTarget.focus({ preventScroll: true });
}

/** Drop a selection in this viewer before a press starts another. */
export function clearViewerSelectionOnMouseDown(
  event: ReactMouseEvent<HTMLDivElement>,
): void {
  if (event.button !== 0 || onInteractiveElement(event.target)) return;
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return;
  }
  const selectionBelongsToViewer =
    (selection.anchorNode !== null &&
      event.currentTarget.contains(selection.anchorNode)) ||
    (selection.focusNode !== null &&
      event.currentTarget.contains(selection.focusNode));
  if (selectionBelongsToViewer) selection.removeAllRanges();
}
