import { useCallback } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import {
  getClientSummarySnapshotForSource,
  reportSessionCollectionTitleSnapshot,
  useClientSummarySourceKey,
} from "../lib/clientSummaryStore";

const sessionTitleRequests = new Map<string, Promise<boolean>>();

function hasSessionTitleObservation(
  session:
    | {
        title?: string | null;
        fullTitle?: string | null;
        customTitle?: string | null;
      }
    | undefined,
): boolean {
  return (
    session?.title !== undefined ||
    session?.fullTitle !== undefined ||
    // A cleared custom title says nothing about the native one.
    Boolean(session?.customTitle)
  );
}

/**
 * Loads the title of a session the client catalog does not name into it.
 * Resolves whether it did; null when the catalog already has one.
 */
export function useLoadSessionTitle(projectId: string) {
  const clientSummarySourceKey = useClientSummarySourceKey();
  const { api, transport } = useCurrentSourceRuntime();
  return useCallback(
    (sessionId: string): Promise<boolean> | null => {
      const session = getClientSummarySnapshotForSource(
        clientSummarySourceKey,
      ).sessions.entities.get(sessionId);
      if (hasSessionTitleObservation(session)) return null;

      const requestKey = `${clientSummarySourceKey}\0${projectId}\0${sessionId}`;
      let request = sessionTitleRequests.get(requestKey);
      if (!request) {
        const requestStartedAt = Date.now();
        request = api
          .getSessionMetadata({ projectId, sessionId, transport })
          .then(
            (response) => {
              reportSessionCollectionTitleSnapshot(
                clientSummarySourceKey,
                response.session,
                requestStartedAt,
              );
              return true;
            },
            () => false,
          );
        sessionTitleRequests.set(requestKey, request);
        void request.finally(() => {
          if (sessionTitleRequests.get(requestKey) === request) {
            sessionTitleRequests.delete(requestKey);
          }
        });
      }
      return request;
    },
    [api, clientSummarySourceKey, projectId, transport],
  );
}
