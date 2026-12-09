import { useCallback, useEffect, useMemo } from "react";
import { writeClipboardText } from "../lib/clipboard";
import {
  formatSessionCopyId,
  rememberDistinctNativeViewer,
  sessionViewerHref,
} from "../lib/sessionViewerUrl";

export function useSessionRowIdentity({
  basePath,
  projectId,
  sessionId,
  nativeSessionId,
  nativeSessionFamily,
  showToast,
  t,
}: {
  basePath: string;
  projectId: string;
  sessionId: string;
  nativeSessionId?: string;
  nativeSessionFamily?: string;
  showToast?: (message: string, type?: "error" | "success" | "info") => void;
  t: (
    key: "sessionMenuCopiedSessionId" | "sessionMenuCopySessionIdFailed",
  ) => string;
}) {
  const nativeViewer = useMemo(
    () => ({ nativeSessionId, nativeSessionFamily }),
    [nativeSessionId, nativeSessionFamily],
  );

  useEffect(() => {
    rememberDistinctNativeViewer(projectId, sessionId, nativeViewer);
  }, [projectId, sessionId, nativeViewer]);

  const plainSessionHref = sessionViewerHref(
    basePath,
    projectId,
    sessionId,
    nativeViewer,
  );

  const rememberNativeViewer = useCallback(() => {
    rememberDistinctNativeViewer(projectId, sessionId, nativeViewer);
  }, [projectId, sessionId, nativeViewer]);

  const handleSessionContextMenu = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      const copyText = formatSessionCopyId(sessionId, nativeViewer);
      void writeClipboardText(copyText).then((copied) => {
        showToast?.(
          copied
            ? `${t("sessionMenuCopiedSessionId")}: ${copyText}`
            : t("sessionMenuCopySessionIdFailed"),
          copied ? "success" : "error",
        );
      });
    },
    [nativeViewer, sessionId, showToast, t],
  );

  return {
    plainSessionHref,
    rememberNativeViewer,
    handleSessionContextMenu,
  };
}
