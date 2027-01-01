import { useEffect, useRef } from "react";

/** Where the arrow keys already mean something: a menu, options, a form control. */
const ARROW_KEY_OWNERS =
  '[role="menu"], [role="radiogroup"], [role="radio"], input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** Steps a media viewer's slides with Left and Right while `enabled`. */
export function useSlideArrowKeys(
  enabled: boolean,
  onStep: (direction: -1 | 1) => void,
): void {
  const onStepRef = useRef(onStep);
  onStepRef.current = onStep;
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const direction =
        event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null;
      if (!direction) return;
      if ((event.target as Element | null)?.closest?.(ARROW_KEY_OWNERS)) return;
      event.preventDefault();
      event.stopPropagation();
      onStepRef.current(direction);
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [enabled]);
}
