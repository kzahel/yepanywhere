import { useEffect, useState } from "react";
import type { useSessionClientTail } from "./useSessionClientTail";

const SESSION_LOADING_PROGRESS_DETAILS_DELAY_MS = 1500;

/** True once one session load has run long enough to explain its progress. */
export function useSessionLoadingDetails({
  clientTailParams,
  projectId,
  sessionId,
  sessionLoadingProgressEnabled,
}: {
  clientTailParams: ReturnType<typeof useSessionClientTail>["clientTailParams"];
  projectId: string;
  sessionId: string;
  sessionLoadingProgressEnabled: boolean;
}): boolean {
  const [
    sessionLoadingProgressDetailsVisible,
    setSessionLoadingProgressDetailsVisible,
  ] = useState(false);
  useEffect(() => {
    void clientTailParams;
    void projectId;
    void sessionId;
    setSessionLoadingProgressDetailsVisible(false);
    if (!sessionLoadingProgressEnabled) {
      return;
    }

    const timer = window.setTimeout(() => {
      setSessionLoadingProgressDetailsVisible(true);
    }, SESSION_LOADING_PROGRESS_DETAILS_DELAY_MS);

    return () => window.clearTimeout(timer);
  }, [clientTailParams, projectId, sessionId, sessionLoadingProgressEnabled]);
  return sessionLoadingProgressDetailsVisible;
}
