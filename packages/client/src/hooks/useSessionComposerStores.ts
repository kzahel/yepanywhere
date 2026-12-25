import { useCallback, useEffect, useMemo } from "react";
import type { DraftTextChangeMetadata } from "../lib/commentAnchors";
import {
  createComposerDraftSignal,
  createComposerEditAvailabilityStore,
} from "../lib/composerDraftSignal";
import { createTranscriptPositionStore } from "../lib/transcriptPositionStore";

/**
 * The stores that let the composer and transcript follow each other without
 * rendering the page: draft text, whether the composer can take an edit, and
 * the transcript position.
 */
export function useSessionComposerStores({
  sessionId,
  actualSessionId,
}: {
  sessionId: string;
  actualSessionId: string;
}) {
  const composerDraftSignal = useMemo(() => {
    void sessionId;
    return createComposerDraftSignal();
  }, [sessionId]);
  const composerEditAvailabilityStore = useMemo(() => {
    void sessionId;
    return createComposerEditAvailabilityStore();
  }, [sessionId]);
  const transcriptPositionStore = useMemo(() => {
    void actualSessionId;
    return createTranscriptPositionStore();
  }, [actualSessionId]);
  useEffect(
    () => () => transcriptPositionStore.dispose(),
    [transcriptPositionStore],
  );

  const handleComposerDraftTextChange = useCallback(
    (draft: string, metadata: DraftTextChangeMetadata) => {
      composerDraftSignal.publishDraftChange(draft, metadata);
      composerEditAvailabilityStore.setDraftText(draft);
    },
    [composerDraftSignal, composerEditAvailabilityStore],
  );

  return {
    composerDraftSignal,
    composerEditAvailabilityStore,
    transcriptPositionStore,
    handleComposerDraftTextChange,
  };
}
