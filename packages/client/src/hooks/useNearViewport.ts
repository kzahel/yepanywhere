import { type RefObject, useEffect, useState } from "react";
import { whenNearViewport } from "../lib/inlineThumbLoader";

/** Latches true once the element comes within a screen of the viewport. */
export function useNearViewport(
  ref: RefObject<HTMLElement | null> | undefined,
  enabled: boolean,
): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref?.current;
    if (!enabled || near || !element) return;
    return whenNearViewport(element, () => setNear(true));
  }, [enabled, near, ref]);
  return near;
}
