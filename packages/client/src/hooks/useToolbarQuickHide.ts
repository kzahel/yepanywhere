import { type MouseEvent, useCallback, useRef, useState } from "react";
import {
  getToolbarControlTooltip,
  type ToolbarHidePopoverState,
} from "../components/ComposerToolbarHidePopover";
import type { SessionToolbarVisibilityKey } from "./useSessionToolbarPresence";

const TOOLBAR_HIDE_TOUCH_CONTEXT_WINDOW_MS = 1_500;

/** Right-click or long-press on a control offers to hide it. */
export function useToolbarQuickHide(
  onHideControl: ((key: SessionToolbarVisibilityKey) => void) | undefined,
) {
  const [hidePopover, setHidePopover] =
    useState<ToolbarHidePopoverState | null>(null);
  const lastTouchAtRef = useRef(0);
  const closeHidePopover = useCallback(() => setHidePopover(null), []);
  const handleToolbarTouchStartCapture = () => {
    lastTouchAtRef.current = Date.now();
  };
  const handleToolbarContextMenuCapture = (
    event: MouseEvent<HTMLDivElement>,
  ) => {
    if (!onHideControl || !(event.target instanceof Element)) return;
    if (event.target.closest('[data-attachment-menu="true"]')) return;
    const controlTarget = event.target.closest<HTMLElement>(
      "[data-session-toolbar-control]",
    );
    if (!controlTarget || !event.currentTarget.contains(controlTarget)) return;
    const nestedPopup = event.target.closest<HTMLElement>(
      '[role="dialog"], [role="menu"]',
    );
    if (nestedPopup && controlTarget.contains(nestedPopup)) return;

    const touch =
      Date.now() - lastTouchAtRef.current <=
      TOOLBAR_HIDE_TOUCH_CONTEXT_WINDOW_MS;
    const hasSpecialContextAction =
      controlTarget.dataset.sessionToolbarSpecialContext === "true";
    if (!touch && hasSpecialContextAction) return;

    if (!hasSpecialContextAction) {
      event.preventDefault();
      event.stopPropagation();
    }
    const key = controlTarget.dataset
      .sessionToolbarControl as SessionToolbarVisibilityKey;
    const target =
      event.target.closest<HTMLElement>(
        "button, input, label, [role='button']",
      ) ?? controlTarget;
    setHidePopover({
      key,
      target,
      tooltip: getToolbarControlTooltip(event.target, controlTarget),
      touch,
    });
  };

  return {
    hidePopover,
    closeHidePopover,
    handleToolbarTouchStartCapture,
    handleToolbarContextMenuCapture,
  };
}
