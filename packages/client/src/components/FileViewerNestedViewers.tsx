import type { ComponentType } from "react";
import type { useFileViewerLocalLinks } from "../hooks/useFileViewerLocalLinks";
import type { FileViewerModalProps } from "../lib/fileViewerTypes";
import type { LocalMediaSource } from "../lib/localMediaSource";
import { LocalFileModal, LocalMediaModal } from "./LocalMediaModal";

/** What a file viewer opens over itself: linked files, media and folder picks. */
export function FileViewerNestedViewers({
  FileModal,
  links: {
    localMediaModal,
    localFileModal,
    projectFileModal,
    closeLocalMediaModal,
    closeLocalFileModal,
    closeProjectFileModal,
  },
  mediaSource,
  parentViewerId,
  projectId,
  breadcrumbFile,
  setBreadcrumbFile,
}: {
  FileModal: ComponentType<FileViewerModalProps>;
  links: ReturnType<typeof useFileViewerLocalLinks>;
  mediaSource: LocalMediaSource | undefined;
  parentViewerId?: string;
  projectId: string;
  breadcrumbFile: string | null;
  setBreadcrumbFile: (filePath: string | null) => void;
}) {
  return (
    <>
      {localMediaModal ? (
        <LocalMediaModal
          path={localMediaModal.path}
          mediaType={localMediaModal.mediaType}
          mediaSource={mediaSource}
          dismissOnBack
          parentViewerId={
            localMediaModal.mediaType === "image" ? parentViewerId : undefined
          }
          onClose={closeLocalMediaModal}
        />
      ) : null}
      {localFileModal ? (
        <LocalFileModal
          resource={localFileModal.resource}
          initialPresentation={localFileModal.initialPresentation}
          dismissOnBack
          onClose={closeLocalFileModal}
        />
      ) : null}
      {projectFileModal ? (
        <FileModal
          nestedViewer
          projectId={projectFileModal.projectId}
          filePath={projectFileModal.filePath}
          lineNumber={projectFileModal.lineNumber}
          lineEnd={projectFileModal.lineEnd}
          initialPresentation={projectFileModal.initialPresentation}
          onClose={closeProjectFileModal}
        />
      ) : null}
      {breadcrumbFile ? (
        <FileModal
          projectId={projectId}
          filePath={breadcrumbFile}
          onClose={() => setBreadcrumbFile(null)}
        />
      ) : null}
    </>
  );
}
