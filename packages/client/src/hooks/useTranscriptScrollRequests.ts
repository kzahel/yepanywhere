import { useEffect, useLayoutEffect, useRef } from "react";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { ScrollToRenderId } from "./useTranscriptRenderTargets";

const SEND_CATCH_UP_DELAYS_MS = [80, 240, 640];

export interface ScrollToTurnRequest {
  id: string;
  token: number;
  onResolved?: (found: boolean) => void;
}

/**
 * Scrolls the page asks for: to the tail after a send or on becoming live
 * again, and to one turn on request.
 */
export function useTranscriptScrollRequests({
  follow,
  inert,
  progressiveRevealActive,
  scrollToRenderId,
  scrollToTurnRequest,
  scrollTrigger,
}: {
  follow: TranscriptFollow;
  inert: boolean;
  progressiveRevealActive: boolean;
  scrollToRenderId: ScrollToRenderId;
  scrollToTurnRequest: ScrollToTurnRequest | null;
  scrollTrigger: number;
}) {
  const { forceScrollToCurrent, shouldAutoScrollRef } = follow;
  const previousInertRef = useRef(inert);

  // Pin before paint so inserting an optimistic user row cannot expose the
  // prior bottom for one frame before the send catch-up begins.
  useLayoutEffect(() => {
    if (scrollTrigger > 0) {
      forceScrollToCurrent(SEND_CATCH_UP_DELAYS_MS, {
        allowThinkingDeltas: true,
      });
    }
  }, [forceScrollToCurrent, scrollTrigger]);

  // Scroll to a specific turn on request (composer recall drawer go-to-turn),
  // mirroring the isearch Enter jump (rAF → scrollToRenderId). The token guard
  // makes each distinct request scroll exactly once; the initial null request
  // and re-renders that don't bump the token are ignored.
  const lastScrollToTurnTokenRef = useRef<number | null>(null);
  useEffect(() => {
    const request = scrollToTurnRequest;
    if (!request?.id || inert || progressiveRevealActive) {
      return;
    }
    if (lastScrollToTurnTokenRef.current === request.token) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      lastScrollToTurnTokenRef.current = request.token;
      scrollToRenderId(
        request.id,
        "auto",
        "center",
        true,
        undefined,
        request.onResolved,
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollToTurnRequest, scrollToRenderId, inert, progressiveRevealActive]);

  useLayoutEffect(() => {
    const wasInert = previousInertRef.current;
    previousInertRef.current = inert;
    if (wasInert && !inert && shouldAutoScrollRef.current) {
      forceScrollToCurrent(SEND_CATCH_UP_DELAYS_MS);
    }
  }, [forceScrollToCurrent, inert, shouldAutoScrollRef]);
}
