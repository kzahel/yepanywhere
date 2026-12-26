import type { FileContentResponse } from "@yep-anywhere/shared";
import type { MouseEventHandler, ReactNode, RefObject } from "react";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import type { useFileViewerReload } from "../hooks/useFileViewerReload";
import type { ViewerFind } from "../hooks/useViewerFind";
import { useI18n } from "../i18n";
import type { FileViewerSource } from "../lib/fileViewerTypes";
import viewerStyles from "./FileViewer.module.css";
import {
  RefreshIcon,
  RawSourceIcon,
  CopyIcon,
  CheckIcon,
  PlusCircleIcon,
  CommentIcon,
  DownloadIcon,
  FullscreenIcon,
  ExitFullscreenIcon,
} from "./FileViewerActions";
import {
  FileViewerDensityControls,
  type useFileViewerDensity,
} from "./MarkdownPreview";
import { DEFAULT_FILE_VIEWER_SOURCE } from "./projectFileViewerSource";
import { PublicFileShareButton } from "./PublicFileShareButton";
import { SourceEditAction } from "./SourceEditor";
import { IconButton } from "./ui/Button";
import { ViewerFindField } from "./ViewerFindField";
import { ViewerModeToggle } from "./ViewerModeToggle";
import { ViewerSelectAllButton } from "./ViewerSelectAllButton";
import { ViewerWindowActions } from "./ViewerWindowActions";

/** A file viewer's action row, from the find field to the window actions. */
export function FileViewerHeaderActions({
  projectId,
  filePath,
  source,
  fileData,
  error,
  find,
  diffViewLinks,
  diffActive,
  hasFilePreview,
  hasHtmlPreview,
  showPreview,
  toggleRawSource,
  commentModeSupported,
  commentMode,
  handleCommentModeToggle,
  effectiveLineNumber,
  setModeControlsHost,
  reload: { freshness, reloadTooltip, checkFreshness, reloadFromDisk },
  viewerDensity,
  isImage,
  fileViewerBodyRef,
  copied,
  handleCopy,
  handlePathContextMenu,
  setFileShareAnchor,
  publicSharePlayHref,
  startNewSession,
  canDownload,
  handleDownload,
  fullscreen,
  setFullscreen,
  absoluteViewerLink,
  newTabUrl,
  windowActions,
}: {
  projectId: string;
  filePath: string;
  source: FileViewerSource;
  fileData: FileContentResponse | null;
  error: string | null;
  find: ViewerFind;
  /** The links to this file's diffs, where it has any. */
  diffViewLinks: ReactNode;
  diffActive: boolean;
  hasFilePreview: boolean;
  hasHtmlPreview: boolean;
  showPreview: boolean;
  toggleRawSource: () => void;
  commentModeSupported: boolean;
  commentMode: boolean;
  handleCommentModeToggle: () => void;
  effectiveLineNumber: number | undefined;
  /** Hosts the controls an interactive preview adds to this row. */
  setModeControlsHost: (element: HTMLSpanElement | null) => void;
  reload: ReturnType<typeof useFileViewerReload>;
  viewerDensity: ReturnType<typeof useFileViewerDensity>;
  isImage: boolean;
  fileViewerBodyRef: RefObject<HTMLDivElement | null>;
  copied: boolean;
  handleCopy: () => Promise<void>;
  handlePathContextMenu: MouseEventHandler;
  setFileShareAnchor: (anchor: DOMRect) => void;
  publicSharePlayHref: string | null;
  startNewSession: () => void;
  canDownload: boolean;
  handleDownload: () => void;
  fullscreen: boolean;
  setFullscreen: (fullscreen: boolean) => void;
  absoluteViewerLink: string;
  newTabUrl: string;
  /** The window actions, unless the header shows them on its first row. */
  windowActions: ReactNode;
}) {
  const { t } = useI18n();
  const publicShareContext = usePublicShareContext();
  const metadata = fileData?.metadata;
  const content = fileData?.content;
  return (
    <div className={viewerStyles.actions} data-file-viewer-actions="">
      <ViewerFindField find={find} />
      {diffViewLinks}
      {(diffActive || hasFilePreview) && (
        <IconButton
          label={t("fileViewerRawSource" as never)}
          aria-pressed={!diffActive && !showPreview}
          onClick={toggleRawSource}
        >
          <RawSourceIcon />
        </IconButton>
      )}
      {commentModeSupported && (
        <IconButton
          label={t("fileViewerCommentMode" as never)}
          aria-pressed={commentMode}
          onClick={handleCommentModeToggle}
        >
          <CommentIcon />
        </IconButton>
      )}
      {publicShareContext === null &&
        source === DEFAULT_FILE_VIEWER_SOURCE &&
        !diffActive &&
        metadata?.isText &&
        content !== undefined && (
          <SourceEditAction
            source={{ path: filePath, projectId }}
            line={effectiveLineNumber}
            artifact={hasHtmlPreview}
            onSaved={hasHtmlPreview ? undefined : reloadFromDisk}
          />
        )}
      <span ref={setModeControlsHost} />
      {!diffActive && (fileData || error) && (
        <IconButton
          label={t("fileViewerReload" as never)}
          tooltip={reloadTooltip}
          variant={freshness?.state === "stale" ? "attention-outline" : "ghost"}
          onMouseEnter={checkFreshness}
          onFocus={checkFreshness}
          onClick={reloadFromDisk}
        >
          <RefreshIcon />
        </IconButton>
      )}
      {!diffActive &&
        !(showPreview && hasHtmlPreview) &&
        metadata?.isText &&
        content !== undefined && (
          <FileViewerDensityControls
            canZoomIn={viewerDensity.canZoomIn}
            canZoomOut={viewerDensity.canZoomOut}
            onZoomIn={viewerDensity.zoomIn}
            onZoomOut={viewerDensity.zoomOut}
          />
        )}
      {(diffActive ||
        (!isImage &&
          content !== undefined &&
          !(showPreview && hasHtmlPreview))) && (
        <ViewerSelectAllButton contentRef={fileViewerBodyRef} />
      )}
      {!diffActive && content !== undefined && (
        <IconButton
          onClick={handleCopy}
          onContextMenu={handlePathContextMenu}
          label={copied ? t("fileViewerCopied") : t("fileViewerCopyContent")}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </IconButton>
      )}
      {publicShareContext === null &&
        source === DEFAULT_FILE_VIEWER_SOURCE &&
        !diffActive && (
          <PublicFileShareButton
            projectId={projectId}
            filePath={filePath}
            onOpen={setFileShareAnchor}
          />
        )}
      {publicShareContext !== null &&
        publicShareContext.projectId !== null &&
        !diffActive &&
        hasHtmlPreview &&
        content !== undefined && (
          <ViewerModeToggle
            mode="interactive"
            source={{}}
            artifact
            href={publicSharePlayHref!}
            active={false}
            label={t("publicSharePlay" as never)}
            onToggle={() =>
              window.open(publicSharePlayHref!, "_blank", "noopener")
            }
          />
        )}
      {publicShareContext === null && (
        <IconButton
          onClick={startNewSession}
          label={t("fileViewerNewSession" as never)}
        >
          <PlusCircleIcon />
        </IconButton>
      )}
      {!diffActive && canDownload && (
        <IconButton
          onClick={handleDownload}
          label={t("fileViewerDownload" as never)}
        >
          <DownloadIcon />
        </IconButton>
      )}
      <IconButton
        className={viewerStyles.fullscreenButton}
        onClick={() => setFullscreen(!fullscreen)}
        label={
          fullscreen
            ? t("fileViewerExitFullscreen" as never)
            : t("fileViewerFullscreen" as never)
        }
      >
        {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
      </IconButton>
      <ViewerWindowActions
        url={newTabUrl}
        copyUrl={absoluteViewerLink}
        onCopyLinkContextMenu={handlePathContextMenu}
        moveOut={false}
      />
      {windowActions}
    </div>
  );
}
