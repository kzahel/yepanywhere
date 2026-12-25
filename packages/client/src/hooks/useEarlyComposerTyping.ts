import { type RefObject, useCallback, useRef } from "react";
import { applyEarlyComposerTyping } from "../lib/earlyComposerTyping";
import type { EarlyTypingHandoff } from "../lib/earlyTypingHandoff";
import type { DraftControls } from "./useDraftPersistence";

/**
 * Keys struck before the composer loads, and the prefill waiting with them;
 * the flush applies both once the composer's draft controls exist.
 */
export function useEarlyComposerTyping(
  draftControlsRef: RefObject<DraftControls | null>,
) {
  const earlyComposerTypingRef = useRef<EarlyTypingHandoff | null>(null);
  const earlyComposerTypingKeyRef = useRef<string | null>(null);
  // undefined: nothing waiting. null: focus only. string: prefill to apply.
  const pendingEarlyComposerPrefillRef = useRef<string | null | undefined>(
    undefined,
  );
  const flushEarlyComposerTyping = useCallback(
    (controls = draftControlsRef.current) => {
      if (!controls || pendingEarlyComposerPrefillRef.current === undefined) {
        return;
      }
      const prefill = pendingEarlyComposerPrefillRef.current;
      pendingEarlyComposerPrefillRef.current = undefined;
      const handoff = earlyComposerTypingRef.current;
      earlyComposerTypingRef.current = null;
      applyEarlyComposerTyping({ controls, handoff, prefill });
    },
    [draftControlsRef],
  );
  return {
    earlyComposerTypingRef,
    earlyComposerTypingKeyRef,
    pendingEarlyComposerPrefillRef,
    flushEarlyComposerTyping,
  };
}
