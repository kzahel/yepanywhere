import { type RefObject, useCallback, useEffect, useRef } from "react";
import { draftTextIsAccountedFor } from "../lib/draftSendReconcile";
import type { DraftControls } from "./useDraftPersistence";
import type { useSession } from "./useSession";

/**
 * Discards the recovery copy of a sent draft once the session holds that
 * text. The returned ref runs the current check, for a composer that mounts
 * after the history loaded.
 */
export function useSentDraftReconciliation({
  live: { messages, deferredMessages },
  draftControlsRef,
}: {
  live: Pick<ReturnType<typeof useSession>, "messages" | "deferredMessages">;
  draftControlsRef: RefObject<DraftControls | null>;
}): RefObject<() => void> {
  // A submit clears the composer optimistically and keeps the text as a
  // recovery copy, so a sibling tab or a reload can still see a send that
  // never landed. Once this session proves the same text is durable — a real
  // user turn, or a message the server holds queued — that copy is noise, and
  // its tab may be gone before its own confirm ever runs.
  const reconcilePendingSendDraftRef = useRef<() => void>(() => {});
  const reconcilePendingSendDraft = useCallback(() => {
    draftControlsRef.current?.discardPendingSendDraft(({ text, sentAtMs }) =>
      draftTextIsAccountedFor({
        draftText: text,
        sentAtMs,
        messages,
        deferredMessages,
      }),
    );
  }, [deferredMessages, messages, draftControlsRef]);
  reconcilePendingSendDraftRef.current = reconcilePendingSendDraft;

  useEffect(() => {
    reconcilePendingSendDraft();
  }, [reconcilePendingSendDraft]);
  return reconcilePendingSendDraftRef;
}
