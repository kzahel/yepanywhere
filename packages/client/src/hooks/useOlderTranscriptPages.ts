import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isNearScrollBottom } from "../lib/messageListScrollGeometry";
import {
  findRenderRow,
  getFirstVisibleRenderAnchor,
  restoreScrollToAnchorRow,
} from "../lib/scrollAnchors";
import type { ConversationViewState } from "./useConversationViewState";
import type { HistorySearchWindow } from "./useHistorySearchWindow";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { PreserveTranscriptScroll } from "./useTranscriptHeightPreservation";

/** Where the reader was when an older page was requested. */
export interface PendingOlderPageScroll {
  wasAtBottom: boolean;
  scrollTop: number;
  scrollHeight: number;
  anchor: ReturnType<typeof getFirstVisibleRenderAnchor>;
}

/**
 * Reveals or fetches older turns, from the button, the keyboard or reaching
 * the top, and keeps the visible row in place as the page is inserted.
 */
export function useOlderTranscriptPages({
  chunkedTimelinePrepend,
  containerRef,
  conversationView,
  conversationViewStateKey,
  conversationWindow,
  effectiveConversationViewEnabled,
  follow,
  hasOlderMessages,
  historySearchWindow,
  inert,
  loadingOlder,
  loadOlderOnDemandRef,
  olderMessagesCursor,
  onLoadOlderMessages,
  pendingOlderPageScrollRef,
  preserveScrollAfterTranscriptHeightChange,
  searchActive,
}: {
  chunkedTimelinePrepend: { active: boolean; revision: number };
  containerRef: RefObject<HTMLDivElement | null>;
  conversationView: ConversationViewState;
  conversationViewStateKey?: string;
  conversationWindow: { hiddenTurnCount: number };
  effectiveConversationViewEnabled: boolean;
  follow: TranscriptFollow;
  hasOlderMessages: boolean;
  historySearchWindow: HistorySearchWindow | null;
  inert: boolean;
  loadingOlder: boolean;
  loadOlderOnDemandRef: RefObject<() => void>;
  olderMessagesCursor: string | null;
  onLoadOlderMessages?: () => void | Promise<void>;
  pendingOlderPageScrollRef: RefObject<PendingOlderPageScroll | null>;
  preserveScrollAfterTranscriptHeightChange: PreserveTranscriptScroll;
  searchActive: boolean;
}) {
  const { isProgrammaticScrollRef, lastHeightRef, scrollToBottom } = follow;
  const { conversationViewTurnLimit, setConversationWindowExpansion } =
    conversationView;
  const loadOlderBoundaryRef = useRef<HTMLDivElement>(null);
  const automaticOlderLoadAttemptRef = useRef<string | null>(null);
  const automaticOlderLoadRequiresExitRef = useRef(false);
  const searchActiveRef = useRef(false);
  searchActiveRef.current = searchActive;
  const historySearchWindowRef = useRef(historySearchWindow);
  historySearchWindowRef.current = historySearchWindow;
  const [olderPageLoadCompletionRevision, setOlderPageLoadCompletionRevision] =
    useState(0);

  // Load older messages with scroll position preservation
  const handleLoadOlder = useCallback(() => {
    if (searchActiveRef.current || historySearchWindowRef.current) {
      return;
    }
    const revealsLoadedTurns =
      effectiveConversationViewEnabled &&
      conversationWindow.hiddenTurnCount > 0;
    const fetchesOlderMessages =
      !!onLoadOlderMessages &&
      hasOlderMessages &&
      !loadingOlder &&
      (!revealsLoadedTurns ||
        conversationWindow.hiddenTurnCount < conversationViewTurnLimit);
    if (!revealsLoadedTurns && !fetchesOlderMessages) {
      return;
    }

    if (fetchesOlderMessages) {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      pendingOlderPageScrollRef.current =
        messageList && scrollContainer
          ? {
              wasAtBottom: isNearScrollBottom(scrollContainer),
              scrollTop: scrollContainer.scrollTop,
              scrollHeight: scrollContainer.scrollHeight,
              anchor: getFirstVisibleRenderAnchor(messageList, scrollContainer),
            }
          : null;
    }

    preserveScrollAfterTranscriptHeightChange(() => {
      if (revealsLoadedTurns) {
        setConversationWindowExpansion((previous) => ({
          stateKey: conversationViewStateKey,
          bounded: true,
          additionalTurns:
            (previous.stateKey === conversationViewStateKey
              ? previous.additionalTurns
              : 0) + conversationViewTurnLimit,
        }));
      }
      if (fetchesOlderMessages) {
        try {
          const completion = onLoadOlderMessages();
          if (completion instanceof Promise) {
            const finishOlderPageLoad = () => {
              setOlderPageLoadCompletionRevision((previous) => previous + 1);
            };
            void completion.then(finishOlderPageLoad, finishOlderPageLoad);
          } else {
            pendingOlderPageScrollRef.current = null;
          }
        } catch (error) {
          pendingOlderPageScrollRef.current = null;
          throw error;
        }
      }
    });
  }, [
    conversationViewTurnLimit,
    conversationViewStateKey,
    conversationWindow.hiddenTurnCount,
    effectiveConversationViewEnabled,
    hasOlderMessages,
    loadingOlder,
    onLoadOlderMessages,
    preserveScrollAfterTranscriptHeightChange,
    pendingOlderPageScrollRef,
    setConversationWindowExpansion,
    containerRef,
  ]);
  loadOlderOnDemandRef.current = () => {
    if (!pendingOlderPageScrollRef.current) {
      handleLoadOlder();
    }
  };

  const restorePendingOlderPageScroll = useCallback(
    (pending: NonNullable<typeof pendingOlderPageScrollRef.current>): void => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!messageList || !scrollContainer) return;
      isProgrammaticScrollRef.current = true;

      if (pending.wasAtBottom) {
        scrollToBottom(scrollContainer);
      } else {
        const anchorRow = pending.anchor
          ? findRenderRow(messageList, pending.anchor.id)
          : null;
        if (anchorRow && pending.anchor) {
          restoreScrollToAnchorRow(
            scrollContainer,
            anchorRow,
            pending.anchor.topOffset,
          );
        } else {
          scrollContainer.scrollTop = Math.max(
            0,
            pending.scrollTop +
              scrollContainer.scrollHeight -
              pending.scrollHeight,
          );
        }
      }
      lastHeightRef.current = scrollContainer.scrollHeight;
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    },
    [scrollToBottom, isProgrammaticScrollRef, lastHeightRef, containerRef],
  );

  useLayoutEffect(() => {
    void chunkedTimelinePrepend.revision;
    const pending = pendingOlderPageScrollRef.current;
    if (!pending || !chunkedTimelinePrepend.active) return;
    restorePendingOlderPageScroll(pending);
  }, [
    chunkedTimelinePrepend.active,
    chunkedTimelinePrepend.revision,
    restorePendingOlderPageScroll,
    pendingOlderPageScrollRef,
  ]);

  useLayoutEffect(() => {
    if (
      olderPageLoadCompletionRevision === 0 ||
      chunkedTimelinePrepend.active
    ) {
      return;
    }
    const pending = pendingOlderPageScrollRef.current;
    pendingOlderPageScrollRef.current = null;
    if (!pending) return;
    restorePendingOlderPageScroll(pending);
  }, [
    chunkedTimelinePrepend.active,
    olderPageLoadCompletionRevision,
    restorePendingOlderPageScroll,
    pendingOlderPageScrollRef,
  ]);

  const automaticOlderLoadKey = useMemo(() => {
    const keys: string[] = [];
    if (
      effectiveConversationViewEnabled &&
      conversationWindow.hiddenTurnCount > 0
    ) {
      keys.push(
        `conversation:${conversationViewStateKey ?? "default"}:${conversationWindow.hiddenTurnCount}`,
      );
    }
    if (hasOlderMessages) {
      keys.push(`page:${olderMessagesCursor ?? "unkeyed"}`);
    }
    return keys.length > 0 ? keys.join("|") : null;
  }, [
    conversationViewStateKey,
    conversationWindow.hiddenTurnCount,
    effectiveConversationViewEnabled,
    hasOlderMessages,
    olderMessagesCursor,
  ]);

  useEffect(() => {
    if (
      inert ||
      loadingOlder ||
      searchActive ||
      historySearchWindow ||
      !automaticOlderLoadKey
    ) {
      return;
    }
    const boundary = loadOlderBoundaryRef.current;
    const scrollContainer = containerRef.current?.parentElement;
    const Observer = window.IntersectionObserver;
    if (!boundary || !scrollContainer || !Observer) return;

    const observer = new Observer(
      (entries) => {
        const entry = entries.find(
          (candidate) => candidate.target === boundary,
        );
        if (!entry) return;
        if (pendingOlderPageScrollRef.current) return;
        if (!entry.isIntersecting) {
          automaticOlderLoadRequiresExitRef.current = false;
          if (automaticOlderLoadAttemptRef.current === automaticOlderLoadKey) {
            automaticOlderLoadAttemptRef.current = null;
          }
          return;
        }
        if (automaticOlderLoadRequiresExitRef.current) return;
        if (automaticOlderLoadAttemptRef.current === automaticOlderLoadKey) {
          return;
        }
        automaticOlderLoadAttemptRef.current = automaticOlderLoadKey;
        automaticOlderLoadRequiresExitRef.current = true;
        handleLoadOlder();
      },
      { root: scrollContainer },
    );
    observer.observe(boundary);
    return () => observer.disconnect();
  }, [
    automaticOlderLoadKey,
    handleLoadOlder,
    historySearchWindow,
    inert,
    loadingOlder,
    searchActive,
    containerRef,
    pendingOlderPageScrollRef,
  ]);

  return { handleLoadOlder, loadOlderBoundaryRef };
}
