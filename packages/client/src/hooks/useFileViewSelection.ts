import type { GitFileDiffMode } from "@yep-anywhere/shared";
import { useCallback, useRef, useState } from "react";
import type { FileViewSelection } from "../components/FileDiffViewLinks";
import type { FileViewerMode } from "../lib/fileViewerTypes";
import { useFileVersionControl } from "./useFileVersionControl";

/** Which view of its file a viewer shows: a diff, the source or a preview. */
export function useFileViewSelection({
  projectId,
  filePath,
  diffMode,
  lineNumber,
  lineEnd,
  viewMode,
  publicShare,
}: {
  projectId: string;
  filePath: string;
  diffMode: GitFileDiffMode | undefined;
  lineNumber: number | undefined;
  lineEnd: number | undefined;
  viewMode: FileViewerMode;
  /** A public share has no version control to compare with. */
  publicShare: boolean;
}) {
  const requestedView: FileViewSelection = diffMode ?? "source";
  const viewIdentity = `${projectId}\0${filePath}\0${requestedView}`;
  const [showPreview, setShowPreview] = useState(false);
  const [interactivePreviewIdentity, setInteractivePreviewIdentity] = useState<
    string | null
  >(null);
  const explicitSourceIdentityRef = useRef<string | null>(null);
  const [storedView, setStoredView] = useState<{
    identity: string;
    view: FileViewSelection;
  }>(() => ({ identity: viewIdentity, view: requestedView }));
  const activeView =
    storedView.identity === viewIdentity ? storedView.view : requestedView;
  const selectView = useCallback(
    (view: FileViewSelection) => {
      if (view === "source") {
        explicitSourceIdentityRef.current = viewIdentity;
        setShowPreview(false);
        setInteractivePreviewIdentity(null);
      }
      setStoredView({ identity: viewIdentity, view });
    },
    [viewIdentity],
  );
  const fileVersionControl = useFileVersionControl(
    publicShare ? undefined : projectId,
    filePath,
  );
  const diffFiles = {
    source: null,
    worktree: fileVersionControl.worktreeFile,
    cumulative: fileVersionControl.cumulativeFile,
  };
  const diffActive = activeView !== "source";
  return {
    viewIdentity,
    showPreview,
    setShowPreview,
    interactivePreviewIdentity,
    setInteractivePreviewIdentity,
    explicitSourceIdentityRef,
    activeView,
    selectView,
    diffActive,
    // A diff has no line target and always shows the whole file.
    effectiveLineNumber: diffActive ? undefined : lineNumber,
    effectiveLineEnd: diffActive ? undefined : lineEnd,
    effectiveViewMode: diffActive ? "full" : viewMode,
    fileVersionControl,
    activeDiffFile: diffFiles[activeView],
  };
}
