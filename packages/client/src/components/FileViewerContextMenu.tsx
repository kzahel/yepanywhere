import { usePublicShareContext } from "../contexts/PublicShareContext";
import type { useFileVersionControl } from "../hooks/useFileVersionControl";
import { writeClipboardText } from "../lib/clipboard";
import {
  ResourceContextMenu,
  localSourceTarget,
  supportsSourceAndPreview,
} from "./FileResourceActions";

/** The menu a file viewer opens on its own path and copy buttons. */
export function FileViewerContextMenu({
  position,
  onClose,
  onOpen,
  showSource,
  showInteractivePreview,
  hasFilePreview,
  startNewSession,
  projectId,
  filePath,
  projectRelativeCopyPath,
  absoluteCopyPath,
  fileVersionControl,
  absoluteViewerLink,
  onCopyContents,
  onCopyRenderedContents,
}: {
  position: { x: number; y: number };
  onClose: () => void;
  onOpen: () => void;
  showSource: () => void;
  showInteractivePreview: () => void;
  hasFilePreview: boolean;
  startNewSession: () => void;
  projectId: string;
  filePath: string;
  projectRelativeCopyPath: string | null;
  absoluteCopyPath: string | null;
  fileVersionControl: ReturnType<typeof useFileVersionControl>;
  absoluteViewerLink: string;
  onCopyContents: () => void;
  onCopyRenderedContents?: () => void;
}) {
  const publicShareContext = usePublicShareContext();
  const localSource = localSourceTarget(
    projectId,
    absoluteCopyPath,
    projectRelativeCopyPath,
    publicShareContext !== null,
  );
  return (
    <ResourceContextMenu
      x={position.x}
      y={position.y}
      canStartNewSession={publicShareContext === null}
      onClose={onClose}
      onOpen={onOpen}
      onOpenSource={supportsSourceAndPreview(filePath) ? showSource : undefined}
      onOpenPreview={
        supportsSourceAndPreview(filePath) && hasFilePreview
          ? showInteractivePreview
          : undefined
      }
      onStartNewSession={startNewSession}
      localSource={localSource}
      fileTarget={
        publicShareContext === null
          ? {
              projectId,
              path: projectRelativeCopyPath ?? filePath,
              origPath: fileVersionControl.worktreeFile?.origPath,
            }
          : undefined
      }
      onCopyProjectRelativePath={
        projectRelativeCopyPath
          ? () => void writeClipboardText(projectRelativeCopyPath)
          : undefined
      }
      onCopyAbsolutePath={
        publicShareContext === null && absoluteCopyPath
          ? () => void writeClipboardText(absoluteCopyPath)
          : undefined
      }
      onCopyFilePath={
        !projectRelativeCopyPath && !absoluteCopyPath
          ? () => void writeClipboardText(filePath)
          : undefined
      }
      onCopyViewerLink={() => void writeClipboardText(absoluteViewerLink)}
      onCopyContents={onCopyContents}
      onCopyRenderedContents={onCopyRenderedContents}
    />
  );
}
