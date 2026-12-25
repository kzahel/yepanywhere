import { useCallback, useEffect, useRef } from "react";
import { isNearScrollEnd } from "../lib/predictiveScroll";
import type { SidebarSessionFeeds } from "./useSidebarSessionFeeds";

/**
 * Loads the next page of each session feed when the sidebar's list nears its
 * end: on scroll, and again whenever `sidebarLoadMoreKey` says the list's
 * contents or open sections changed.
 */
export function useSidebarSessionPaging(
  {
    hasMoreGlobalSessions,
    loadMoreGlobalSessions,
    hasMoreStarredSessions,
    loadMoreStarredSessions,
    hasMoreCategorizedSessions,
    loadMoreCategorizedSessions,
  }: Pick<
    SidebarSessionFeeds,
    | "hasMoreGlobalSessions"
    | "loadMoreGlobalSessions"
    | "hasMoreStarredSessions"
    | "loadMoreStarredSessions"
    | "hasMoreCategorizedSessions"
    | "loadMoreCategorizedSessions"
  >,
  sidebarLoadMoreKey: string,
) {
  const sidebarSessionsRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreGlobalSessionsRef = useRef(false);
  const loadingMoreStarredSessionsRef = useRef(false);
  const loadingMoreCategorizedSessionsRef = useRef(false);

  const maybeLoadMoreGlobalSessions = useCallback(async () => {
    if (!hasMoreGlobalSessions || loadingMoreGlobalSessionsRef.current) {
      return;
    }
    loadingMoreGlobalSessionsRef.current = true;
    try {
      await loadMoreGlobalSessions();
    } finally {
      loadingMoreGlobalSessionsRef.current = false;
    }
  }, [hasMoreGlobalSessions, loadMoreGlobalSessions]);

  const maybeLoadMoreStarredSessions = useCallback(async () => {
    if (!hasMoreStarredSessions || loadingMoreStarredSessionsRef.current) {
      return;
    }
    loadingMoreStarredSessionsRef.current = true;
    try {
      await loadMoreStarredSessions();
    } finally {
      loadingMoreStarredSessionsRef.current = false;
    }
  }, [hasMoreStarredSessions, loadMoreStarredSessions]);

  const maybeLoadMoreCategorizedSessions = useCallback(async () => {
    if (
      !hasMoreCategorizedSessions ||
      loadingMoreCategorizedSessionsRef.current
    ) {
      return;
    }
    loadingMoreCategorizedSessionsRef.current = true;
    try {
      await loadMoreCategorizedSessions();
    } finally {
      loadingMoreCategorizedSessionsRef.current = false;
    }
  }, [hasMoreCategorizedSessions, loadMoreCategorizedSessions]);

  const maybeLoadMoreSidebarSessions = useCallback(() => {
    const element = sidebarSessionsRef.current;
    if (!element || !isNearScrollEnd(element)) {
      return;
    }
    void maybeLoadMoreGlobalSessions();
    void maybeLoadMoreStarredSessions();
    void maybeLoadMoreCategorizedSessions();
  }, [
    maybeLoadMoreGlobalSessions,
    maybeLoadMoreStarredSessions,
    maybeLoadMoreCategorizedSessions,
  ]);

  useEffect(() => {
    void sidebarLoadMoreKey;
    maybeLoadMoreSidebarSessions();
  }, [maybeLoadMoreSidebarSessions, sidebarLoadMoreKey]);

  return { sidebarSessionsRef, maybeLoadMoreSidebarSessions };
}
