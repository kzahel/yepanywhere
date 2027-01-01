import type {
  FileContentResponse,
  FolderListingResponse,
  GitFileDiffMode,
} from "@yep-anywhere/shared";
import type { useQuoteReply } from "../contexts/QuoteReplyContext";
import type {
  LocalMediaSource,
  MediaProgressListener,
} from "./localMediaSource";

export type FileViewerMode = "full" | "range";

export type FileViewPresentation = "preview" | "source";

export interface FileViewerSource {
  loadFile: (
    projectId: string,
    filePath: string,
    highlight: boolean,
    lineNumber?: number,
    lineEnd?: number,
    viewMode?: FileViewerMode,
  ) => Promise<FileContentResponse>;
  getRawFileUrl?: (
    projectId: string,
    filePath: string,
    download: boolean,
  ) => string | null;
  /** Current metadata without content, for the reload button's hover check. */
  statFile?: (
    projectId: string,
    filePath: string,
  ) => Promise<FileContentResponse>;
  fetchRawFileBlob?: (
    fileData: FileContentResponse,
    filePath: string,
    download: boolean,
    options?: { signal?: AbortSignal; onProgress?: MediaProgressListener },
  ) => Promise<Blob>;
  /**
   * API path of the same raw bytes, for a player the service worker can
   * stream. Absent when this source's bytes cannot be read by path.
   */
  getRawFileStreamPath?: (fileData: FileContentResponse) => string | null;
  createMediaSource?: (
    fileData: FileContentResponse | null,
  ) => LocalMediaSource | undefined;
  transformRenderedMarkdownHtml?: (
    html: string,
    fileData: FileContentResponse,
  ) => string;
  /**
   * One folder's entries, for clickable path segments. A public share's
   * source never has this: its grant names files, not folders.
   */
  listFolder?: (
    projectId: string,
    folderPath: string,
  ) => Promise<FolderListingResponse>;
}

/**
 * Modal wrapper for FileViewer.
 */
export type FileViewerModalProps = {
  nestedViewer?: boolean;
  quoteReply?: ReturnType<typeof useQuoteReply>;
  projectId: string;
  filePath: string;
  lineNumber?: number;
  lineEnd?: number;
  viewMode?: FileViewerMode;
  diffMode?: GitFileDiffMode;
  initialPresentation?: FileViewPresentation;
  source?: FileViewerSource;
  openInNewTabUrl?: string | null;
  /** The publishing modal's navigation, for the copy a session host renders. */
  onNavigateFile?: (filePath: string) => void;
} & (
  | {
      managedViewerId: string;
      inactive?: boolean;
      rightPane?: boolean;
      onClose?: never;
    }
  | {
      managedViewerId?: never;
      inactive?: never;
      rightPane?: never;
      onClose: () => void;
    }
);
