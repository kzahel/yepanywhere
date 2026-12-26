import type {
  ReviewBatch,
  ReviewComment,
  ReviewSiteStateSummary,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { subscribeReviewComments } from "../lib/reviewCommentsBus";

/**
 * The project's server-owned review comments, kept fresh across the diff
 * viewer and the review tray/modal (topic: source-review-to-session). Refetches
 * on mount and whenever any component signals a change through the bus. Only
 * the current project's answers are ever returned, so changing the project
 * starts empty.
 */
export interface ProjectReviewComments {
  pending: ReviewComment[];
  archived: ReviewComment[];
  batches: ReviewBatch[];
  /** Target of the most recent submitted batch — the default follow-up. */
  recentReviewSessionId: string | null;
  siteStates: ReviewSiteStateSummary[];
  refresh: () => Promise<void>;
}

interface LoadedReviews {
  projectId: string | undefined;
  comments: ReviewComment[];
  batches: ReviewBatch[];
  siteStates: ReviewSiteStateSummary[];
}

const NOTHING_LOADED: LoadedReviews = {
  projectId: undefined,
  comments: [],
  batches: [],
  siteStates: [],
};

export function useProjectReviewComments(
  projectId: string | undefined,
  includeSiteStates = false,
): ProjectReviewComments {
  const [loaded, setLoaded] = useState(NOTHING_LOADED);
  const { comments, batches, siteStates } =
    loaded.projectId === projectId ? loaded : NOTHING_LOADED;
  const latestRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latestRequestRef.current;
    if (!projectId) return;
    const apply = (answer: Partial<LoadedReviews>) => {
      // A newer read, or another project, has taken over.
      if (request !== latestRequestRef.current) return;
      setLoaded((previous) => ({
        ...(previous.projectId === projectId ? previous : NOTHING_LOADED),
        ...answer,
        projectId,
      }));
    };
    try {
      const result = await api.listReviewComments(projectId);
      apply({ comments: result.comments, batches: result.batches });
    } catch {
      // Non-fatal: the tray just shows a stale/empty count.
    }
    if (!includeSiteStates) {
      apply({ siteStates: NOTHING_LOADED.siteStates });
    } else if (request === latestRequestRef.current) {
      try {
        apply({ siteStates: await api.listReviewSiteStates(projectId) });
      } catch {
        // Capability-gated callers can keep rendering without annotations.
      }
    }
  }, [includeSiteStates, projectId]);

  useEffect(() => {
    void refresh();
    const unsubscribe = projectId
      ? subscribeReviewComments(projectId, () => {
          void refresh();
        })
      : undefined;
    return () => {
      latestRequestRef.current += 1;
      unsubscribe?.();
    };
  }, [projectId, refresh]);

  return {
    pending: comments.filter((comment) => comment.status === "pending"),
    archived: comments.filter((comment) => comment.status === "archived"),
    batches,
    recentReviewSessionId:
      batches.length > 0
        ? (batches[batches.length - 1]?.targetSessionId ?? null)
        : null,
    siteStates,
    refresh,
  };
}
