import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import type { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { ScrollToRenderId } from "./useTranscriptRenderTargets";
import type { TranscriptRenderWindow } from "./useTranscriptRenderWindow";
import type { TranscriptScrollSnapshot } from "./useTranscriptScrollSnapshots";

/**
 * Lets the question list jump to a question's reply box in the transcript and
 * return to where the reader was. Its unmount cleanup also cancels a pending
 * row reveal, whichever jump started it.
 */
export function useAsyncQuestionNavigation({
  asyncQuestions,
  containerRef,
  follow,
  inert,
  progressiveRevealActive,
  revealRenderTargetFrameRef,
  scrollToRenderId,
  snapshot: scrollSnapshot,
  transcriptRenderWindow,
}: {
  asyncQuestions: ReturnType<typeof useAsyncQuestions>;
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  inert: boolean;
  progressiveRevealActive: boolean;
  revealRenderTargetFrameRef: RefObject<number | null>;
  scrollToRenderId: ScrollToRenderId;
  snapshot: TranscriptScrollSnapshot;
  transcriptRenderWindow: Pick<
    TranscriptRenderWindow<unknown>,
    "revealRenderId"
  >;
}) {
  const {
    forceScrollToCurrent,
    pendingInitialScrollRestoreRef,
    stopFollowingForUserScroll,
  } = follow;
  const { captureScrollSnapshot, restoreRetainedScrollPosition } =
    scrollSnapshot;
  const questionNavigation = asyncQuestions?.navigation;
  const questionJumpFrameRef = useRef<number | null>(null);
  const questionNavigationTarget = asyncQuestions?.navigationTarget;
  useLayoutEffect(() => {
    if (!questionNavigation || inert) return;
    const navigation = {
      capture: () => {
        const content = containerRef.current;
        const container = content?.parentElement;
        return content && container
          ? captureScrollSnapshot(container, content)
          : null;
      },
      jump: (id: string, questionId: string) => {
        stopFollowingForUserScroll(containerRef.current?.parentElement);
        if (questionJumpFrameRef.current !== null)
          cancelAnimationFrame(questionJumpFrameRef.current);
        questionJumpFrameRef.current = requestAnimationFrame(() => {
          questionJumpFrameRef.current = null;
          scrollToRenderId(id, "auto", "center", true, questionId);
        });
      },
      restore: (snapshot: SessionRouteScrollSnapshot) => {
        if (questionJumpFrameRef.current !== null)
          cancelAnimationFrame(questionJumpFrameRef.current);
        questionJumpFrameRef.current = null;
        if (snapshot.following) {
          forceScrollToCurrent(undefined, { allowThinkingDeltas: true });
          return;
        }
        stopFollowingForUserScroll(containerRef.current?.parentElement);
        pendingInitialScrollRestoreRef.current = snapshot;
        if (snapshot.anchor)
          transcriptRenderWindow.revealRenderId(snapshot.anchor.id);
        restoreRetainedScrollPosition(snapshot);
      },
    };
    questionNavigation.current = navigation;
    return () => {
      if (questionNavigation.current === navigation)
        questionNavigation.current = null;
    };
  }, [
    questionNavigation,
    inert,
    captureScrollSnapshot,
    stopFollowingForUserScroll,
    scrollToRenderId,
    forceScrollToCurrent,
    restoreRetainedScrollPosition,
    transcriptRenderWindow.revealRenderId,
    containerRef,
    pendingInitialScrollRestoreRef,
  ]);

  useLayoutEffect(() => {
    // Initial hydration hides transcript rows. Wait for their reveal before
    // consuming navigation, so scrolling and textarea focus can take effect.
    if (!inert && !progressiveRevealActive && questionNavigationTarget) {
      questionNavigation?.current?.jump(
        questionNavigationTarget.renderId,
        questionNavigationTarget.questionId,
      );
    }
  }, [
    inert,
    progressiveRevealActive,
    questionNavigation,
    questionNavigationTarget,
  ]);

  useEffect(
    () => () => {
      if (questionJumpFrameRef.current !== null)
        cancelAnimationFrame(questionJumpFrameRef.current);
      if (revealRenderTargetFrameRef.current !== null) {
        cancelAnimationFrame(revealRenderTargetFrameRef.current);
        revealRenderTargetFrameRef.current = null;
      }
    },
    [revealRenderTargetFrameRef],
  );
}
