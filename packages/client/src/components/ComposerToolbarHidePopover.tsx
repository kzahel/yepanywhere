import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionToolbarVisibilityKey } from "../hooks/useSessionToolbarPresence";
import { beginTooltipSuppression } from "../hooks/useTooltipAppearance";
import type { useI18n } from "../i18n";
import toolbarModuleStyles from "./MessageInputToolbar.module.css";
import { SessionPathLinkOptions } from "./SessionPathLinkOptions";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

const TOOLBAR_HIDE_VIEWPORT_MARGIN_PX = 8;
const TOOLBAR_HIDE_TARGET_GAP_PX = 6;

export interface ToolbarHidePopoverState {
  key: SessionToolbarVisibilityKey;
  target: HTMLElement;
  tooltip: string;
  touch: boolean;
}

export function getToolbarControlTooltip(
  eventTarget: Element,
  controlTarget: HTMLElement,
): string {
  let candidate: Element | null = eventTarget;
  while (candidate && controlTarget.contains(candidate)) {
    const tooltip = candidate.getAttribute("data-tooltip")?.trim();
    if (tooltip) return tooltip;
    const title = candidate.getAttribute("title")?.trim();
    if (title) return title;
    if (candidate === controlTarget) break;
    candidate = candidate.parentElement;
  }

  for (const descendant of controlTarget.querySelectorAll(
    "[data-tooltip], [title]",
  )) {
    const tooltip = descendant.getAttribute("data-tooltip")?.trim();
    if (tooltip) return tooltip;
    const title = descendant.getAttribute("title")?.trim();
    if (title) return title;
  }

  return (
    controlTarget.getAttribute("aria-label")?.trim() ||
    controlTarget
      .querySelector<HTMLElement>("[aria-label]")
      ?.getAttribute("aria-label")
      ?.trim() ||
    controlTarget.textContent?.trim() ||
    ""
  );
}

export function ToolbarHidePopover({
  state,
  t,
  onClose,
  onHide,
}: {
  state: ToolbarHidePopoverState;
  t: ToolbarTranslate;
  onClose: () => void;
  onHide: (key: SessionToolbarVisibilityKey) => void;
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hideButtonRef = useRef<HTMLButtonElement | null>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);

  useEffect(() => beginTooltipSuppression(), []);

  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!popover || !state.target.isConnected) {
      onClose();
      return;
    }
    const targetRect = state.target.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const maxLeft = Math.max(
      TOOLBAR_HIDE_VIEWPORT_MARGIN_PX,
      window.innerWidth - TOOLBAR_HIDE_VIEWPORT_MARGIN_PX - popoverRect.width,
    );
    const centeredLeft =
      targetRect.left + targetRect.width / 2 - popoverRect.width / 2;
    const aboveTop =
      targetRect.top - TOOLBAR_HIDE_TARGET_GAP_PX - popoverRect.height;
    const belowTop = targetRect.bottom + TOOLBAR_HIDE_TARGET_GAP_PX;
    setPosition({
      left: Math.min(
        maxLeft,
        Math.max(TOOLBAR_HIDE_VIEWPORT_MARGIN_PX, centeredLeft),
      ),
      top:
        aboveTop >= TOOLBAR_HIDE_VIEWPORT_MARGIN_PX
          ? aboveTop
          : Math.min(
              belowTop,
              window.innerHeight -
                TOOLBAR_HIDE_VIEWPORT_MARGIN_PX -
                popoverRect.height,
            ),
    });
    if (!state.touch) {
      hideButtonRef.current?.focus({ preventScroll: true });
    }
  }, [onClose, state]);

  useEffect(() => {
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (
        event.target instanceof Node &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      state.target.focus({ preventScroll: true });
    };
    const handleScroll = (event: Event) => {
      // Transcript reflow can scroll a sibling while these options are edited.
      // Only scrolling an ancestor can move this menu's toolbar anchor.
      if (
        event.target === document ||
        event.target === window ||
        (event.target instanceof Element && event.target.contains(state.target))
      ) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose, state.target]);

  return createPortal(
    <div
      ref={popoverRef}
      className={`${toolbarModuleStyles.hidePopover}${state.key === "renderMode" ? ` ${toolbarModuleStyles.renderOptionsPopover}` : ""}`}
      role="dialog"
      aria-label={t("toolbarHideControlMenuAria")}
      style={
        position
          ? { left: position.left, top: position.top }
          : { visibility: "hidden" }
      }
    >
      <span className={toolbarModuleStyles.hidePopoverTooltip}>
        {state.tooltip}
      </span>
      {state.key === "renderMode" && <SessionPathLinkOptions />}
      <button
        ref={hideButtonRef}
        type="button"
        className={toolbarModuleStyles.hidePopoverAction}
        onClick={() => {
          onClose();
          onHide(state.key);
        }}
      >
        {t("appearanceToolbarHide")}
      </button>
    </div>,
    document.body,
  );
}
