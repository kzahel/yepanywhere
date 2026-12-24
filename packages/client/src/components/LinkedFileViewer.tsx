import { FileViewerModal } from "./FilePathLink";
import { FileViewer, type FileViewerProps } from "./FileViewer";

/** A FileViewer outside the file modal, whose linked files open in one. */
export function LinkedFileViewer(props: Omit<FileViewerProps, "FileModal">) {
  return <FileViewer {...props} FileModal={FileViewerModal} />;
}
