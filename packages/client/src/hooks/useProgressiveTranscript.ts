import {
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { measureDisplayedUserPromptActions } from "../components/blocks/useUserPromptActionPacking";
import {
  getNextProgressiveEntryCount,
  getProgressiveTimelineVisibility,
  getTailEntryCountForRenderItemTarget,
} from "../lib/sessionDetail/timeline";
import { isSessionViewerTranscriptFrozen } from "../lib/sessionViewerController";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { TranscriptTimelineEntry } from "./useTranscriptTimelineRows";

const PROGRESSIVE_INITIAL_RENDER_ITEM_TARGET = 120;
const PROGRESSIVE_RENDER_ITEM_BATCH_TARGET = 90;
const PROGRESSIVE_RETAINED_RENDER_ITEM_BATCH_TARGET = 12;
const PROGRESSIVE_RENDER_BATCH_DELAY_MS = 32;
const PROGRESSIVE_RETAINED_RESUME_DELAY_MS = 1_500;
const PROGRESSIVE_RENDER_REVEAL_DELAY_MS = 180;

export interface ProgressiveRenderPauseSignal {
  readonly current: boolean;
  supportsCompaction?: boolean;
}

export type ProgressiveTranscript = ReturnType<typeof useProgressiveTranscript>;

/**
 * Shows the recent tail first and counts how many older entries are mounted.
 * A retained session layer that is paused at the tail compacts back to it.
 */
export function useProgressiveTranscript({
  inert,
  isScrolledToBottom,
  progressiveRenderEnabled,
  progressiveRenderKey,
  progressiveRenderPauseSignal,
  searchActive,
  sessionViewerSessionId,
  visibleTimelineEntries,
}: {
  inert: boolean;
  isScrolledToBottom: boolean;
  progressiveRenderEnabled: boolean;
  progressiveRenderKey?: string;
  progressiveRenderPauseSignal?: ProgressiveRenderPauseSignal;
  searchActive: boolean;
  sessionViewerSessionId: Parameters<typeof isSessionViewerTranscriptFrozen>[0];
  visibleTimelineEntries: readonly TranscriptTimelineEntry[];
}) {
  const progressiveActiveRenderKeyRef = useRef<string | null>(null);
  const progressiveCompletedRenderKeyRef = useRef<string | null>(null);
  const progressiveRenderAllowed =
    progressiveRenderEnabled &&
    !searchActive &&
    visibleTimelineEntries.length > 0;
  const progressiveRenderCycleKey = progressiveRenderKey ?? "default";
  const progressiveInitialEntryCount = useMemo(
    () =>
      progressiveRenderAllowed
        ? getTailEntryCountForRenderItemTarget(
            visibleTimelineEntries,
            PROGRESSIVE_INITIAL_RENDER_ITEM_TARGET,
          )
        : visibleTimelineEntries.length,
    [progressiveRenderAllowed, visibleTimelineEntries],
  );
  const [progressiveEntryCount, setProgressiveEntryCount] = useState<
    number | null
  >(null);
  const [progressiveRenderStateKey, setProgressiveRenderStateKey] = useState<
    string | null
  >(null);
  const [progressiveRenderRevealed, setProgressiveRenderRevealed] =
    useState(false);
  const [retainedProgressiveWindowKey, setRetainedProgressiveWindowKey] =
    useState<string | null>(null);
  const retainedProgressiveHydrationStartedKeyRef = useRef<string | null>(null);
  const progressiveRenderPaused =
    inert ||
    progressiveRenderPauseSignal?.current === true ||
    isSessionViewerTranscriptFrozen(sessionViewerSessionId);
  const progressiveRenderCompactionActive =
    progressiveRenderPaused &&
    progressiveRenderPauseSignal?.supportsCompaction === true;
  const retainedProgressiveWindowActive =
    retainedProgressiveWindowKey === progressiveRenderCycleKey;
  useLayoutEffect(() => {
    if (progressiveRenderPauseSignal) {
      progressiveRenderPauseSignal.supportsCompaction =
        progressiveRenderEnabled && isScrolledToBottom;
    }
    return () => {
      if (progressiveRenderPauseSignal) {
        progressiveRenderPauseSignal.supportsCompaction = false;
      }
    };
  }, [
    isScrolledToBottom,
    progressiveRenderEnabled,
    progressiveRenderPauseSignal,
  ]);
  useLayoutEffect(() => {
    if (!progressiveRenderAllowed || !progressiveRenderCompactionActive) {
      return;
    }
    if (retainedProgressiveWindowKey !== progressiveRenderCycleKey) {
      setRetainedProgressiveWindowKey(progressiveRenderCycleKey);
    }
    retainedProgressiveHydrationStartedKeyRef.current = null;
    if (progressiveRenderStateKey !== progressiveRenderCycleKey) {
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
    }
    if (progressiveEntryCount !== progressiveInitialEntryCount) {
      setProgressiveEntryCount(progressiveInitialEntryCount);
    }
  }, [
    progressiveEntryCount,
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCompactionActive,
    progressiveRenderCycleKey,
    progressiveRenderStateKey,
    retainedProgressiveWindowKey,
  ]);
  const progressiveEntryCountForCycle =
    progressiveRenderStateKey === progressiveRenderCycleKey
      ? progressiveRenderCompactionActive
        ? progressiveInitialEntryCount
        : progressiveEntryCount
      : null;
  const progressiveRenderRevealedForCycle =
    progressiveRenderStateKey === progressiveRenderCycleKey
      ? progressiveRenderRevealed
      : false;
  const progressiveRenderAlreadyCompleted =
    progressiveRenderAllowed &&
    progressiveCompletedRenderKeyRef.current === progressiveRenderCycleKey;
  const progressiveRevealActive =
    progressiveRenderAllowed &&
    !progressiveRenderAlreadyCompleted &&
    !progressiveRenderRevealedForCycle;
  const progressiveHydrationActive =
    progressiveRevealActive || retainedProgressiveWindowActive;
  const progressiveWindowActive =
    progressiveHydrationActive || progressiveRenderCompactionActive;
  const {
    effectiveEntryCount: effectiveProgressiveEntryCount,
    entries: progressiveTimelineEntries,
    percent: progressiveRenderPercent,
  } = useMemo(() => {
    return getProgressiveTimelineVisibility({
      entries: visibleTimelineEntries,
      entryCount: progressiveEntryCountForCycle,
      initialEntryCount: progressiveInitialEntryCount,
      revealActive: progressiveWindowActive,
    });
  }, [
    progressiveEntryCountForCycle,
    progressiveInitialEntryCount,
    progressiveWindowActive,
    visibleTimelineEntries,
  ]);

  return {
    effectiveProgressiveEntryCount,
    progressiveActiveRenderKeyRef,
    progressiveCompletedRenderKeyRef,
    progressiveHydrationActive,
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCycleKey,
    progressiveRenderPaused,
    progressiveRenderPercent,
    progressiveRevealActive,
    progressiveTimelineEntries,
    retainedProgressiveHydrationStartedKeyRef,
    retainedProgressiveWindowActive,
    setProgressiveEntryCount,
    setProgressiveRenderRevealed,
    setProgressiveRenderStateKey,
    setRetainedProgressiveWindowKey,
  };
}

/** Mounts older entries batch by batch, then reveals the finished transcript. */
export function useProgressiveTranscriptHydration({
  containerRef,
  follow,
  progressive,
  progressiveRenderPauseSignal,
  searchActive,
  sessionViewerSessionId,
  visibleTimelineEntries,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  progressive: ProgressiveTranscript;
  progressiveRenderPauseSignal?: ProgressiveRenderPauseSignal;
  searchActive: boolean;
  sessionViewerSessionId: Parameters<typeof isSessionViewerTranscriptFrozen>[0];
  visibleTimelineEntries: readonly TranscriptTimelineEntry[];
}) {
  const { scrollToBottom, shouldAutoScrollRef } = follow;
  const {
    effectiveProgressiveEntryCount,
    progressiveActiveRenderKeyRef,
    progressiveCompletedRenderKeyRef,
    progressiveHydrationActive,
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCycleKey,
    progressiveRenderPaused,
    progressiveRevealActive,
    retainedProgressiveHydrationStartedKeyRef,
    retainedProgressiveWindowActive,
    setProgressiveEntryCount,
    setProgressiveRenderRevealed,
    setProgressiveRenderStateKey,
    setRetainedProgressiveWindowKey,
  } = progressive;
  const previousProgressiveRevealActiveRef = useRef(false);
  useEffect(() => {
    if (!progressiveRenderAllowed) {
      // Isearch temporarily shows its filtered rows. Do not reset the
      // progressive cycle here: closing search used to restart from the tail,
      // unmounting the selected match before Enter could jump to it.
      if (searchActive) {
        return;
      }
      progressiveActiveRenderKeyRef.current = null;
      setRetainedProgressiveWindowKey(null);
      setProgressiveRenderStateKey(null);
      setProgressiveEntryCount(null);
      setProgressiveRenderRevealed(true);
      return;
    }

    if (
      !retainedProgressiveWindowActive &&
      progressiveCompletedRenderKeyRef.current === progressiveRenderCycleKey
    ) {
      progressiveActiveRenderKeyRef.current = null;
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
      setProgressiveEntryCount(visibleTimelineEntries.length);
      setProgressiveRenderRevealed(true);
      return;
    }

    if (progressiveActiveRenderKeyRef.current === progressiveRenderCycleKey) {
      return;
    }

    progressiveActiveRenderKeyRef.current = progressiveRenderCycleKey;
    setProgressiveRenderStateKey(progressiveRenderCycleKey);
    setProgressiveEntryCount(progressiveInitialEntryCount);
    setProgressiveRenderRevealed(false);
  }, [
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCycleKey,
    retainedProgressiveWindowActive,
    searchActive,
    visibleTimelineEntries.length,
    progressiveCompletedRenderKeyRef,
    setProgressiveRenderStateKey,
    setProgressiveEntryCount,
    setRetainedProgressiveWindowKey,
    progressiveActiveRenderKeyRef,
    setProgressiveRenderRevealed,
  ]);
  useEffect(() => {
    if (
      progressiveRenderPaused ||
      !progressiveHydrationActive ||
      effectiveProgressiveEntryCount >= visibleTimelineEntries.length
    ) {
      return;
    }

    const resumeDelayMs =
      retainedProgressiveWindowActive &&
      retainedProgressiveHydrationStartedKeyRef.current !==
        progressiveRenderCycleKey
        ? PROGRESSIVE_RETAINED_RESUME_DELAY_MS
        : PROGRESSIVE_RENDER_BATCH_DELAY_MS;
    const timer = setTimeout(() => {
      if (
        progressiveRenderPauseSignal?.current ||
        isSessionViewerTranscriptFrozen(sessionViewerSessionId)
      ) {
        return;
      }
      if (retainedProgressiveWindowActive) {
        retainedProgressiveHydrationStartedKeyRef.current =
          progressiveRenderCycleKey;
      }
      startTransition(() => {
        setProgressiveEntryCount((current) => {
          if (
            progressiveRenderPauseSignal?.current ||
            isSessionViewerTranscriptFrozen(sessionViewerSessionId)
          ) {
            return current;
          }
          return getNextProgressiveEntryCount(
            visibleTimelineEntries,
            current ?? progressiveInitialEntryCount,
            retainedProgressiveWindowActive
              ? PROGRESSIVE_RETAINED_RENDER_ITEM_BATCH_TARGET
              : PROGRESSIVE_RENDER_ITEM_BATCH_TARGET,
          );
        });
      });
    }, resumeDelayMs);

    return () => clearTimeout(timer);
  }, [
    effectiveProgressiveEntryCount,
    progressiveInitialEntryCount,
    progressiveHydrationActive,
    progressiveRenderPaused,
    progressiveRenderPauseSignal,
    progressiveRenderCycleKey,
    retainedProgressiveWindowActive,
    sessionViewerSessionId,
    visibleTimelineEntries,
    retainedProgressiveHydrationStartedKeyRef,
    setProgressiveEntryCount,
  ]);
  useEffect(() => {
    if (
      progressiveRenderPaused ||
      !progressiveHydrationActive ||
      effectiveProgressiveEntryCount < visibleTimelineEntries.length
    ) {
      return;
    }

    const timer = setTimeout(() => {
      if (
        progressiveRenderPauseSignal?.current ||
        isSessionViewerTranscriptFrozen(sessionViewerSessionId)
      ) {
        return;
      }
      if (retainedProgressiveWindowActive) {
        setRetainedProgressiveWindowKey(null);
      } else {
        progressiveCompletedRenderKeyRef.current = progressiveRenderCycleKey;
        progressiveActiveRenderKeyRef.current = null;
      }
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
      setProgressiveEntryCount(visibleTimelineEntries.length);
      setProgressiveRenderRevealed(true);
    }, PROGRESSIVE_RENDER_REVEAL_DELAY_MS);

    return () => clearTimeout(timer);
  }, [
    effectiveProgressiveEntryCount,
    progressiveHydrationActive,
    progressiveRenderCycleKey,
    progressiveRenderPaused,
    progressiveRenderPauseSignal,
    retainedProgressiveWindowActive,
    sessionViewerSessionId,
    visibleTimelineEntries.length,
    setProgressiveRenderRevealed,
    progressiveCompletedRenderKeyRef,
    setRetainedProgressiveWindowKey,
    setProgressiveRenderStateKey,
    setProgressiveEntryCount,
    progressiveActiveRenderKeyRef,
  ]);
  useLayoutEffect(() => {
    const wasProgressiveRevealActive =
      previousProgressiveRevealActiveRef.current;
    previousProgressiveRevealActiveRef.current = progressiveHydrationActive;

    if (
      !wasProgressiveRevealActive ||
      progressiveHydrationActive ||
      !shouldAutoScrollRef.current
    ) {
      return;
    }

    const container = containerRef.current?.parentElement;
    if (container) {
      scrollToBottom(container);
    }
  }, [
    progressiveHydrationActive,
    scrollToBottom,
    shouldAutoScrollRef,
    containerRef,
  ]);
  // Rows mounted behind the reveal have no size until this commit shows them.
  useLayoutEffect(() => {
    if (!progressiveRevealActive) measureDisplayedUserPromptActions();
  }, [progressiveRevealActive]);
}

/** Ends hydration at once, for a search match that needs every row mounted. */
export function useCompleteProgressiveReveal({
  progressiveActiveRenderKeyRef,
  progressiveCompletedRenderKeyRef,
  progressiveRenderCycleKey,
  setRetainedProgressiveWindowKey,
}: ProgressiveTranscript) {
  return useCallback(() => {
    progressiveCompletedRenderKeyRef.current = progressiveRenderCycleKey;
    progressiveActiveRenderKeyRef.current = null;
    setRetainedProgressiveWindowKey(null);
  }, [
    progressiveRenderCycleKey,
    setRetainedProgressiveWindowKey,
    progressiveCompletedRenderKeyRef,
    progressiveActiveRenderKeyRef,
  ]);
}
