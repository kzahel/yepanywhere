import { useLayoutEffect } from "react";
import { markBootMounted } from "../lib/bootRecovery";

/**
 * Transfers boot ownership from the inline HTML watchdog to React once the
 * first tree has actually committed to the DOM.
 */
export function BootCommitNotifier() {
  useLayoutEffect(() => {
    markBootMounted();
  }, []);

  return null;
}
