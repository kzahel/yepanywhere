import { useMemo } from "react";
import {
  buildProjectFileViewUrl,
  type FileViewSelection,
} from "../components/FileDiffViewLinks";
import {
  buildPublicShareFileHref,
  type PublicShareContextValue,
} from "../contexts/PublicShareContext";
import { toBrowserAppHref } from "../lib/appHref";
import type { FileViewerMode } from "../lib/fileViewerTypes";

/** The address that shows a file viewer's current view on a page of its own. */
export function useStandaloneFileViewerUrl({
  activeView,
  basePath,
  filePath,
  gitRelativePath,
  lineEnd,
  lineNumber,
  openInNewTabUrl,
  projectId,
  publicShareContext,
  viewMode,
}: {
  activeView: FileViewSelection;
  basePath: string;
  filePath: string;
  /** The path as Git names it, for the diff views. */
  gitRelativePath: string | null;
  lineEnd: number | undefined;
  lineNumber: number | undefined;
  openInNewTabUrl: string | null | undefined;
  projectId: string;
  publicShareContext: PublicShareContextValue | null;
  viewMode: FileViewerMode;
}): string {
  /**
   * A share viewer's own link, for callers that did not supply one.
   *
   * The authenticated `/projects/:id/file` URL is unusable to a share reader,
   * so a viewer opened from a share transcript anchor — which passes no
   * `openInNewTabUrl` — must name the share's route instead.
   */
  const shareViewerUrl = useMemo(() => {
    if (!publicShareContext) return null;
    return buildPublicShareFileHref(publicShareContext, {
      filePath,
      lineEnd,
      lineNumber,
      viewMode,
    });
  }, [filePath, lineEnd, lineNumber, publicShareContext, viewMode]);
  const sourceViewerUrl = useMemo(() => {
    if (openInNewTabUrl) return openInNewTabUrl;
    if (shareViewerUrl) return shareViewerUrl;
    return toBrowserAppHref(
      buildProjectFileViewUrl({
        basePath,
        filePath,
        lineEnd,
        lineNumber,
        projectId,
        viewMode,
      }),
    );
  }, [
    basePath,
    filePath,
    lineEnd,
    lineNumber,
    openInNewTabUrl,
    projectId,
    shareViewerUrl,
    viewMode,
  ]);
  return useMemo(() => {
    if (activeView === "source" || shareViewerUrl) return sourceViewerUrl;
    return toBrowserAppHref(
      buildProjectFileViewUrl({
        basePath,
        diffMode: activeView,
        filePath: gitRelativePath ?? filePath,
        projectId,
      }),
    );
  }, [
    activeView,
    basePath,
    filePath,
    gitRelativePath,
    projectId,
    shareViewerUrl,
    sourceViewerUrl,
  ]);
}
