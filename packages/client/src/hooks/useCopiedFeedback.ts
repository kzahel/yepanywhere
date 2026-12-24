import { useCallback, useEffect, useRef, useState } from "react";

/** How long a copy control shows its confirmation. */
export const COPIED_FEEDBACK_MS = 2000;

/**
 * "Copied" state that clears itself. A repeated copy restarts the period, so an
 * earlier copy's timer cannot cut the newer one's feedback short.
 */
export function useCopiedFeedback(): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const markCopied = useCallback(() => {
    window.clearTimeout(timer.current);
    setCopied(true);
    timer.current = window.setTimeout(
      () => setCopied(false),
      COPIED_FEEDBACK_MS,
    );
  }, []);
  return [copied, markCopied];
}
