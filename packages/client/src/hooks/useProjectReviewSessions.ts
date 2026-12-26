import { useEffect, useState } from "react";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import { sessionFilesProjectId } from "../contexts/SessionMetadataContext";
import { useSourceTree } from "../contexts/SourceTreeContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { loadProjectSessions } from "../lib/reviewSessions";

export interface ProjectReviewSessions {
  /** Most-recently-active first; null until the first list arrives. */
  sessions: GlobalSessionItem[] | null;
  /** The complete list failed; retained rows, if any, remain shown. */
  error: string | null;
}

/**
 * The project sessions a source-review comment can be sent to. The complete
 * walk can take seconds on a busy host, which left "New review session" as
 * the only destination meanwhile; the server's retained catalog
 * rows answer first so the most recent session is offered immediately,
 * and the complete rows replace them (adding titles and models) on arrival.
 *
 * A worktree's sessions are usually listed under the main project, beside those
 * of its other trees. Only the ones running in the reviewed tree are
 * offered: the review names files by relative path, and a stopped session
 * would be resumed in the reviewed folder.
 */
export function useProjectReviewSessions(
  projectId: string,
): ProjectReviewSessions {
  const { sourceKey } = useCurrentSourceRuntime();
  const { sessionProjectId } = useSourceTree(projectId);
  const [state, setState] = useState<ProjectReviewSessions>({
    sessions: null,
    error: null,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Both reads go to the current source, so a source change restarts them.
  useEffect(() => {
    let cancelled = false;
    let completeArrived = false;
    setState({ sessions: null, error: null });

    const load = async (summaryMode?: "retained") =>
      (await loadProjectSessions(sessionProjectId, summaryMode)).filter(
        ({ worktreePath }) =>
          sessionFilesProjectId(sessionProjectId, worktreePath) === projectId,
      );

    load()
      .then((sessions) => {
        completeArrived = true;
        if (!cancelled) setState({ sessions, error: null });
      })
      .catch((cause) => {
        if (cancelled) return;
        setState((current) => ({
          sessions: current.sessions,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      });

    load("retained")
      .then((sessions) => {
        if (cancelled || completeArrived) return;
        setState((current) =>
          current.sessions === null ? { ...current, sessions } : current,
        );
      })
      .catch(() => {
        // The retained read only speeds up the first offer; the complete
        // walk stays authoritative and reports its own failure.
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, sessionProjectId, sourceKey]);

  return state;
}
