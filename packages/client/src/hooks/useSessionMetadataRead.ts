import { useCallback } from "react";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import type { GetSessionMetadataResult } from "../lib/sourceRuntimeTypes";

/**
 * Reads a session's metadata from the source its view shows, whichever source
 * is selected by the time the request is sent.
 */
export function useSessionMetadataRead(
  projectId: string,
  sessionId: string,
): () => Promise<GetSessionMetadataResult> {
  const { api, transport } = useCurrentSourceRuntime();
  return useCallback(
    () => api.getSessionMetadata({ projectId, sessionId, transport }),
    [api, projectId, sessionId, transport],
  );
}
