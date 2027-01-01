import type { FileContentResponse, GitFileChange } from "@yep-anywhere/shared";
import type {
  ComponentProps,
  CSSProperties,
  ReactNode,
  RefObject,
} from "react";
import type { useFileViewerLocalLinks } from "../hooks/useFileViewerLocalLinks";
import type { useSessionFileComments } from "../hooks/useSessionFileComments";
import { useI18n } from "../i18n";
import { isImageFile } from "../lib/fileViewerContent";
import { GitDiffBody } from "../pages/GitStatusDiffPreview";
import { ReviewCommentSplitLayout } from "../pages/ReviewCommentSplitLayout";
import type { MediaDownloadProgress as DownloadProgress } from "../lib/mediaDownloadProgress";
import { ArtifactPreview } from "./ArtifactPreview";
import { DuckDbCatalog } from "./DuckDbCatalog";
import type { FileViewSelection } from "./FileDiffViewLinks";
import viewerStyles from "./FileViewer.module.css";
import { FileViewerBinaryCard } from "./FileViewerBinaryCard";
import {
  FileViewerEmbeddedMedia,
  getEmbeddedMediaKind,
} from "./FileViewerEmbeddedMedia";
import { FileViewerImage } from "./FileViewerImage";
import { getLanguageFromPath } from "./fileViewerLanguage";
import { FileViewerSourceText } from "./FileViewerSourceText";
import { MediaDownloadProgress } from "./MediaDownloadProgress";
import {
  MarkdownInlineCommentHost,
  SessionFileCommentEditor,
} from "./SessionFileCommentEditor";
import { ShikiHtml } from "./ShikiHtml";

type SessionFileComments = ReturnType<typeof useSessionFileComments>;

interface FileViewerContentProps {
  projectId: string;
  filePath: string;
  viewIdentity: string;
  fileName: string;
  fileData: FileContentResponse | null;
  error: string | null;
  activeView: FileViewSelection;
  /** The change a diff view shows; null while it is still being found. */
  activeDiffFile: GitFileChange | null;
  /** Null while an image's or player's bytes are still being fetched. */
  displayUrl: string | null | undefined;
  /** How much of those bytes has arrived; null before the first. */
  downloadProgress: DownloadProgress | null;
  /** Set while a player streams: loads the whole file instead. */
  onStreamError?: () => void;
  /** Set while the viewer is parked: a player must not go on unseen. */
  paused: boolean;
  imageOpenUrl: string | null | undefined;
  onImageContextMenu: ComponentProps<typeof FileViewerImage>["onContextMenu"];
  sameOriginUrls: boolean;
  canDownload: boolean;
  onDownload: () => void;
  showPreview: boolean;
  hasHtmlPreview: boolean;
  /** The rendered Markdown, for a file that has it. */
  renderedMarkdownPreview: ReactNode | null;
  markdownPreviewRef: RefObject<HTMLDivElement | null>;
  /** Whether the HTML preview starts with its scripts running. */
  interactivePreview: boolean;
  modeControlsHost: HTMLSpanElement | null;
  frameReloadKey: number;
  onHtmlFindSource: ComponentProps<typeof ArtifactPreview>["onFindSource"];
  onLocalGrant?: ComponentProps<typeof ArtifactPreview>["onLocalGrant"];
  absoluteCopyPath: ComponentProps<typeof ArtifactPreview>["documentPath"];
  links: ReturnType<typeof useFileViewerLocalLinks>;
  contentLines: string[];
  highlightedHtml: string | undefined;
  sourceStyle: CSSProperties;
  effectiveLineNumber: number | undefined;
  effectiveLineEnd: number | undefined;
  setHighlightedLineRef: (element: HTMLElement | null) => void;
  /** The viewer's comments while comment mode is on. */
  comments: SessionFileComments | null;
  duckDbEnabled: boolean;
}

interface LoadedFileProps extends FileViewerContentProps {
  commentEditor: ReactNode | null;
  /** The source line or preview block the editor sits after, if any. */
  commentAfterLine: number | undefined;
  commentAfterBlock: number | undefined;
}

function LoadingFile({
  fileName,
  downloadProgress,
}: {
  fileName: string;
  /** Left out when what is loading is not the file's bytes. */
  downloadProgress?: DownloadProgress | null;
}) {
  const { t } = useI18n();
  const label = t("fileViewerLoading" as never, { name: fileName });
  return (
    <div className={viewerStyles.fileViewerLoading} data-file-viewer-loading>
      {downloadProgress === undefined ? (
        label
      ) : (
        <MediaDownloadProgress label={label} progress={downloadProgress} />
      )}
    </div>
  );
}

function CommentEditor({
  comments,
  draft,
}: {
  comments: SessionFileComments;
  draft: NonNullable<SessionFileComments["activeDraft"]>;
}) {
  const { t } = useI18n();
  return (
    <SessionFileCommentEditor
      key={draft.id}
      draft={draft}
      placeholder={t("fileViewerCommentPlaceholder" as never)}
      error={comments.error ? t("fileViewerCommentSendFailed" as never) : null}
      busy={comments.sendingIds.has(draft.id)}
      cancelLabel={t("cancel")}
      sendLabel={t("toolbarSend")}
      onCancel={comments.cancel}
      onChange={comments.update}
      onPersist={comments.persist}
      onSend={(id) => void comments.sendOne(id)}
    />
  );
}

/** A text file: its Markdown or HTML preview, or its source. */
function TextFile({
  projectId,
  filePath,
  viewIdentity,
  fileName,
  fileData,
  content,
  showPreview,
  hasHtmlPreview,
  renderedMarkdownPreview,
  markdownPreviewRef,
  interactivePreview,
  modeControlsHost,
  frameReloadKey,
  onHtmlFindSource,
  onLocalGrant,
  absoluteCopyPath,
  links,
  contentLines,
  highlightedHtml,
  sourceStyle,
  effectiveLineNumber,
  effectiveLineEnd,
  setHighlightedLineRef,
  commentEditor,
  commentAfterLine,
  commentAfterBlock,
}: LoadedFileProps & { fileData: FileContentResponse; content: string }) {
  if (showPreview && renderedMarkdownPreview) {
    return (
      <MarkdownInlineCommentHost
        afterBlock={commentAfterBlock}
        editor={commentEditor}
        previewRef={markdownPreviewRef}
      >
        {renderedMarkdownPreview}
      </MarkdownInlineCommentHost>
    );
  }
  if (showPreview && hasHtmlPreview) {
    return (
      <ArtifactPreview
        key={viewIdentity}
        html={content}
        path={filePath}
        projectId={projectId}
        className={viewerStyles.htmlPreviewFrame}
        title={fileName}
        autoStart={interactivePreview}
        toolbarHost={modeControlsHost}
        reloadKey={frameReloadKey}
        onFindSource={onHtmlFindSource}
        onLocalGrant={onLocalGrant}
        documentPath={absoluteCopyPath}
        onLocalResourceLink={links.handleHtmlPreviewLocalResourceLink}
      />
    );
  }
  return (
    <FileViewerSourceText
      fileData={fileData}
      contentLines={contentLines}
      highlightedHtml={highlightedHtml}
      highlightedPart={(html, source) => (
        <ShikiHtml
          html={html}
          source={source}
          onClick={links.handleLocalResourceClick}
          onContextMenu={links.handleLocalResourceContextMenu}
          onKeyDown={links.handleLocalResourceKeyDown}
        />
      )}
      language={getLanguageFromPath(filePath)}
      sourceStyle={sourceStyle}
      effectiveLineNumber={effectiveLineNumber}
      effectiveLineEnd={effectiveLineEnd}
      setHighlightedLineRef={setHighlightedLineRef}
      commentEditor={commentEditor}
      splitCommentAfterLine={commentAfterLine}
    />
  );
}

/** The loaded file in the view chosen for its type. */
function LoadedFile(props: LoadedFileProps) {
  const { t } = useI18n();
  const { projectId, viewIdentity, fileName, fileData, error } = props;
  const { activeView, activeDiffFile, displayUrl } = props;
  if (activeView !== "source") {
    return activeDiffFile ? (
      <div className={viewerStyles.diffBody}>
        <GitDiffBody
          file={activeDiffFile}
          fileKey={`file-viewer:${activeView}:${activeDiffFile.path}`}
          projectId={projectId}
          source={{ kind: "file-projection", mode: activeView }}
          captureReviewProjections
          t={t}
        />
      </div>
    ) : (
      <LoadingFile fileName={fileName} />
    );
  }
  if (error || !fileData) {
    return (
      <div className={viewerStyles.fileViewerError} data-file-viewer-error>
        {error || t("fileViewerNotFound" as never)}
      </div>
    );
  }
  const { metadata, content, duckdbTables } = fileData;
  const loadingMedia = (
    <LoadingFile
      fileName={fileName}
      downloadProgress={props.downloadProgress}
    />
  );
  if (isImageFile(metadata.mimeType)) {
    return (
      <FileViewerImage
        fileName={fileName}
        loading={loadingMedia}
        imageUrl={displayUrl}
        imageLinkUrl={props.imageOpenUrl ?? displayUrl}
        onContextMenu={props.onImageContextMenu}
      />
    );
  }
  // Binary files, or media this browser cannot decode
  const binaryCard = (
    <FileViewerBinaryCard
      metadata={metadata}
      canDownload={props.canDownload}
      onDownload={props.onDownload}
    />
  );
  const embeddedMediaKind = getEmbeddedMediaKind(metadata.mimeType);
  if (embeddedMediaKind) {
    return displayUrl ? (
      <FileViewerEmbeddedMedia
        kind={embeddedMediaKind}
        url={displayUrl}
        fileName={fileName}
        sampleText={t("fileViewerFontSample" as never)}
        unsupported={binaryCard}
        onStreamError={props.onStreamError}
        paused={props.paused}
        pdfjsAvailable={props.sameOriginUrls}
      />
    ) : (
      loadingMedia
    );
  }
  if (content !== undefined) {
    return <TextFile {...props} fileData={fileData} content={content} />;
  }
  if (props.duckDbEnabled && duckdbTables) {
    return (
      <DuckDbCatalog
        key={viewIdentity}
        projectId={projectId}
        file={fileData}
        tables={duckdbTables}
      />
    );
  }
  return binaryCard;
}

/**
 * What a file viewer's body shows: a diff, a load error or the file. An open
 * comment sits after the line or block it is about, or else below the file.
 */
export function FileViewerContent(props: FileViewerContentProps) {
  const { comments, showPreview, renderedMarkdownPreview } = props;
  const draft = comments?.activeDraft;
  const commentEditor =
    comments && draft ? (
      <CommentEditor comments={comments} draft={draft} />
    ) : null;
  const commentAfterLine = showPreview ? undefined : draft?.afterLine;
  const commentAfterBlock =
    showPreview && renderedMarkdownPreview ? draft?.afterBlock : undefined;
  const file = (
    <LoadedFile
      {...props}
      commentEditor={commentEditor}
      commentAfterLine={commentAfterLine}
      commentAfterBlock={commentAfterBlock}
    />
  );
  // Without an editor below it the file keeps its place, and so its state.
  return commentEditor &&
    commentAfterLine === undefined &&
    commentAfterBlock === undefined ? (
    <ReviewCommentSplitLayout before={file} editor={commentEditor} />
  ) : (
    file
  );
}
