import { fileViewerFrameClassName } from "./fileViewerFrame";
import { annotateHighlightedHtmlLines } from "./fileViewerLineHighlights";
import { FileViewerSelectionActions } from "./FileViewerActions";
import type {
  FileContentResponse,
  GitFileDiffMode,
} from "@yep-anywhere/shared";
import {
  type ComponentType,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { projectRawFileApiPath } from "../api/fileClient";
import {
  type PublicShareContextValue,
  usePublicShareContext,
} from "../contexts/PublicShareContext";
import { useQuoteReply } from "../contexts/QuoteReplyContext";
import { useOptionalSessionMetadata } from "../contexts/SessionMetadataContext";
import { useSessionViewerComment } from "../contexts/SessionViewerCommentContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import {
  type FileViewerScrollMemory,
  useFileViewerScrollMemory,
} from "../hooks/useFileViewerScrollMemory";
import { useFileViewerCommentMode } from "../hooks/useFileViewerCommentMode";
import { useFileHeaderWindowPlacement } from "../hooks/useFileHeaderWindowPlacement";
import { useFileViewerRawObjectUrl } from "../hooks/useFileViewerRawObjectUrl";
import { useFileViewerReload } from "../hooks/useFileViewerReload";
import { useCopiedFeedback } from "../hooks/useCopiedFeedback";
import { useFileViewSelection } from "../hooks/useFileViewSelection";
import { useQuoteReplyButtonMode } from "../hooks/useQuoteReplyButtonMode";
import { useRegisterQuoteableTextSource } from "../hooks/useQuoteableTextSource";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useSessionFileComments } from "../hooks/useSessionFileComments";
import { useViewerFind } from "../hooks/useViewerFind";
import { useI18n } from "../i18n";
import { useDuckDbPreview } from "../lib/duckDbPreview";
import {
  writeClipboardRichText,
  writeClipboardText,
  writeClipboardTextLater,
} from "../lib/clipboard";
import {
  getContentStartLine,
  getFileViewerTargetScrollTop,
  getProjectPath,
  isHtmlLikeFile,
  isImageFile,
} from "../lib/fileViewerContent";
import { fileViewerMediaUrls } from "../lib/fileViewerMediaUrls";
import { fileViewerPreviews, opensAsPreview } from "../lib/fileViewerPreviews";
import type {
  FileViewerModalProps,
  FileViewerMode,
  FileViewerSource,
  FileViewPresentation,
} from "../lib/fileViewerTypes";
import { getRenderedFileClipboardPayload } from "../lib/renderedFileClipboard";
import { toSourceTransportApiPath } from "../lib/sourceTransportPaths";
import type { ViewerFindSource } from "../lib/viewerFind";
import { FileViewerHeaderActions } from "./FileViewerHeaderActions";
import { isDirectPublicShare } from "../lib/publicShareDirectConnection";
import { buildPublicSharePlayUrl } from "../lib/publicSharePlay";
import { ViewerWindowActions } from "./ViewerWindowActions";
import {
  SESSION_FILE_COMMENT_MODE_ATTR,
  sessionFileCommentDraftKey,
} from "../lib/sessionFileComments";
import {
  getAbsoluteFilePath,
  getProjectRelativeFilePath,
  getPathBasename,
  makeDisplayPath,
} from "../lib/text";
import { FileViewerNestedViewers } from "./FileViewerNestedViewers";
import { useFileViewerLocalLinks } from "../hooks/useFileViewerLocalLinks";
import { useLocalMediaInlinePreviews } from "./localMediaInlinePreviews";
import { FileDiffViewLinks } from "./FileDiffViewLinks";
import { useStandaloneFileViewerUrl } from "../hooks/useStandaloneFileViewerUrl";
import { FileViewerHeader } from "./FileViewerHeader";
import {
  clearViewerSelectionOnMouseDown,
  focusViewerBodyOnPointerDown,
} from "./fileViewerBodyPointer";
import { FileViewerContent } from "./FileViewerContent";
import { DEFAULT_FILE_VIEWER_SOURCE } from "./projectFileViewerSource";
import { PublicFileShareModal } from "./PublicFileShareModal";
import { FileViewerContextMenu } from "./FileViewerContextMenu";
import {
  useSaveResourceDownload,
  useStartNewSessionFromFile,
  useStartNewSessionWithPrefillAction,
} from "./FileResourceActions";
import { useImageResourceActions } from "./ImageResourceActions";
import viewerStyles from "./FileViewer.module.css";
import {
  combineDensityOffsets,
  FILE_MARKDOWN_PREVIEW_BASE_DENSITY,
  FILE_SOURCE_BASE_DENSITY,
  getSourceViewStyle,
  MarkdownPreview,
  useFileViewerDensity,
} from "./MarkdownPreview";
import { ParagraphQuoteRail } from "./ParagraphQuoteRail";

export interface FileViewerProps {
  projectId: string;
  filePath: string;
  /** Opens files this one links to. The modal itself renders a FileViewer. */
  FileModal: ComponentType<FileViewerModalProps>;
  source?: FileViewerSource;
  openInNewTabUrl?: string | null;
  onClose?: () => void;
  /** Temporarily return the modal viewer to the session toolbar. */
  onMinimize?: () => void;
  /** Existing managed modal that owns nested media parking. */
  parentViewerId?: string;
  /** If true, renders as standalone page layout instead of modal content */
  standalone?: boolean;
  /** Line number to scroll to and highlight (1-indexed) */
  lineNumber?: number;
  /** End line for range highlighting (1-indexed). If not provided, only lineNumber is highlighted. */
  lineEnd?: number;
  /** Full shows context; range shows only the requested line range. */
  viewMode?: FileViewerMode;
  /** Requested initial representation; ordinary HTML remains source-first. */
  initialPresentation?: FileViewPresentation;
  /** Exact Git comparison selected for this file, when present. */
  diffMode?: GitFileDiffMode;
  /** Page-level controls hosted in the header's leading slot. */
  headerLeading?: ReactNode;
  /** Carries the body scroll offset across a reload of the page. */
  scrollMemory?: FileViewerScrollMemory;
  /**
   * Shows another file in this viewer's place, for a file chosen from a path
   * segment's folder list. Without it the file opens in a nested viewer.
   */
  onNavigateFile?: (filePath: string) => void;
  /** Pauses a video or audio file while the viewer is out of sight. */
  paused?: boolean;
  /** A folder whose path-segment list opens on arrival (`folder=` in a URL). */
  initialFolder?: string;
}

/** Play mode's address for a file in a public project share. */
function filePlayHref(
  share: PublicShareContextValue | null,
  basePath: string,
  filePath: string,
): string | null {
  // The play page reads its share over a relay.
  if (!share || share.projectId === null || isDirectPublicShare(share))
    return null;
  return buildPublicSharePlayUrl(basePath, {
    relayUsername: share.relayUsername,
    relayUrl: share.relayUrl,
    secret: share.secret,
    projectId: share.projectId,
    path: filePath,
    memberKey: share.memberKey,
  });
}

/** Whether this page's origin serves the viewed file; a relayed share's does not. */
function servesFilesHere(
  share: PublicShareContextValue | null,
  sameOriginUrls: boolean,
): boolean {
  return share ? isDirectPublicShare(share) : sameOriginUrls;
}

/**
 * FileViewer component - displays file content with appropriate formatting.
 */
export const FileViewer = memo(function FileViewer({
  projectId,
  filePath,
  FileModal,
  source = DEFAULT_FILE_VIEWER_SOURCE,
  openInNewTabUrl,
  onClose,
  onMinimize,
  parentViewerId,
  standalone = false,
  lineNumber,
  lineEnd,
  viewMode = "full",
  initialPresentation,
  diffMode,
  headerLeading,
  scrollMemory,
  onNavigateFile,
  paused = false,
  initialFolder,
}: FileViewerProps) {
  const { t } = useI18n();
  const quoteTextBlock = useQuoteReply();
  const sendSessionViewerComment = useSessionViewerComment();
  const sessionMetadata = useOptionalSessionMetadata();
  const { quoteReplyButtonMode } = useQuoteReplyButtonMode();
  const sourceRuntime = useCurrentSourceRuntime();
  const transport = sourceRuntime.transport;
  const publicShareContext = usePublicShareContext();
  const [modeControlsHost, setModeControlsHost] =
    useState<HTMLSpanElement | null>(null);
  const {
    viewIdentity,
    showPreview,
    setShowPreview,
    interactivePreviewIdentity,
    setInteractivePreviewIdentity,
    explicitSourceIdentityRef,
    activeView,
    selectView,
    diffActive,
    effectiveLineNumber,
    effectiveLineEnd,
    effectiveViewMode,
    fileVersionControl,
    activeDiffFile,
  } = useFileViewSelection({
    projectId,
    filePath,
    diffMode,
    lineNumber,
    lineEnd,
    viewMode,
    publicShare: publicShareContext !== null,
  });
  const sameOriginUrls = servesFilesHere(
    publicShareContext,
    transport.capabilities.sameOriginUrls,
  );
  const basePath = useRemoteBasePath();
  const publicSharePlayHref = filePlayHref(
    publicShareContext,
    basePath,
    filePath,
  );
  const [loadedFile, setLoadedFile] = useState<{
    data: FileContentResponse;
    projectId: string;
    filePath: string;
    source: FileViewerSource;
  } | null>(null);
  const fileData = loadedFile?.data ?? null;
  // The last file stays loaded until its replacement arrives, and its bytes
  // must not be fetched, or shown, under the new file's name.
  const requestedFileData =
    loadedFile?.projectId === projectId &&
    loadedFile.filePath === filePath &&
    loadedFile.source === source
      ? loadedFile.data
      : null;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, markCopied] = useCopiedFeedback();
  const [fullscreen, setFullscreen] = useState(false);
  const [fileShareAnchor, setFileShareAnchor] = useState<DOMRect | null>(null);
  const loadedSourceRef = useRef<{
    identity: string;
    source: FileViewerSource;
    reloadRequest: number;
  } | null>(null);
  const [commentMode, setCommentMode] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [highlightedLineRef, setHighlightedLineRef] =
    useState<HTMLElement | null>(null);
  const viewerDensity = useFileViewerDensity();
  const sourceDensity = combineDensityOffsets(
    FILE_SOURCE_BASE_DENSITY,
    viewerDensity.density,
  );
  const markdownDensity = combineDensityOffsets(
    FILE_MARKDOWN_PREVIEW_BASE_DENSITY,
    viewerDensity.density,
  );
  const sourceStyle = getSourceViewStyle(sourceDensity);
  const projectPath = useMemo(() => getProjectPath(projectId), [projectId]);
  const projectRelativeCopyPath = useMemo(
    () => getProjectRelativeFilePath(filePath, projectPath),
    [filePath, projectPath],
  );
  const viewerCommentPath = projectRelativeCopyPath ?? filePath;
  const quoteableSourceContext = useMemo(
    () => ({
      projectId,
      filePath: viewerCommentPath,
      contentStartLine: fileData ? getContentStartLine(fileData) : 1,
    }),
    [fileData, projectId, viewerCommentPath],
  );
  const commentStorageKey = useMemo(
    () =>
      sessionMetadata && sendSessionViewerComment
        ? sessionFileCommentDraftKey({
            sourceKey: sourceRuntime.sourceKey,
            sessionId: sessionMetadata.sessionId,
            projectId,
            filePath,
          })
        : null,
    [
      filePath,
      projectId,
      sendSessionViewerComment,
      sessionMetadata,
      sourceRuntime.sourceKey,
    ],
  );
  const sessionFileComments = useSessionFileComments({
    active: commentMode,
    storageKey: commentStorageKey,
    sendComment: sendSessionViewerComment,
  });
  const fileViewerBodyRef = useRef<HTMLDivElement>(null);
  const headerWindow = useFileHeaderWindowPlacement();
  useRegisterQuoteableTextSource(
    fileViewerBodyRef,
    diffActive ? undefined : fileData?.content,
    quoteableSourceContext,
    showPreview ? "rendered" : "literal",
  );
  const startNewSessionWithPrefill = useStartNewSessionWithPrefillAction();
  const startNewSessionFromSelection = useCallback(
    (prefill: string) => {
      startNewSessionWithPrefill(projectId, prefill);
    },
    [projectId, startNewSessionWithPrefill],
  );
  const markdownPreviewRef = useRef<HTMLDivElement>(null);
  const localLinks = useFileViewerLocalLinks({
    projectId,
    projectPath,
    markdownPreviewRef,
    fileViewerBodyRef,
  });
  const {
    handleLocalResourceKeyDown,
    handleMarkdownLocalResourceClick,
    handleMarkdownLocalResourceContextMenu,
    localResourceContextMenu,
  } = localLinks;
  const commentModeSupported = Boolean(
    sendSessionViewerComment &&
      sessionMetadata &&
      onClose &&
      !standalone &&
      publicShareContext === null &&
      !diffActive &&
      fileData?.metadata.isText &&
      fileData.content !== undefined &&
      !(showPreview && isHtmlLikeFile(filePath, fileData.metadata.mimeType)),
  );
  const {
    handleViewerBodyClick,
    handleCommentModeToggle,
    handleViewerBlur,
    handleClose,
    handleMinimize,
  } = useFileViewerCommentMode({
    commentMode,
    setCommentMode,
    commentModeSupported,
    sessionFileComments,
    fileData,
    showPreview,
    viewerCommentPath,
    fileViewerBodyRef,
    markdownPreviewRef,
    onClose,
    onMinimize,
  });
  const mediaSource = useMemo(
    () => source.createMediaSource?.(fileData),
    [fileData, source],
  );
  const renderedMarkdownHtml = useMemo(() => {
    if (!fileData?.renderedMarkdownHtml) {
      return null;
    }
    return source.transformRenderedMarkdownHtml
      ? source.transformRenderedMarkdownHtml(
          fileData.renderedMarkdownHtml,
          fileData,
        )
      : fileData.renderedMarkdownHtml;
  }, [fileData, source]);
  const renderedMarkdownPreview = useMemo(
    () =>
      renderedMarkdownHtml ? (
        <MarkdownPreview
          html={renderedMarkdownHtml}
          sourcePath={filePath}
          density={markdownDensity}
          ariaLabel={t("fileViewerPreview" as never)}
          onClick={handleMarkdownLocalResourceClick}
          onContextMenu={handleMarkdownLocalResourceContextMenu}
          onKeyDown={handleLocalResourceKeyDown}
        />
      ) : null,
    [
      filePath,
      handleLocalResourceKeyDown,
      handleMarkdownLocalResourceClick,
      handleMarkdownLocalResourceContextMenu,
      markdownDensity,
      renderedMarkdownHtml,
      t,
    ],
  );
  const renderedClipboardPayload = useMemo(
    () =>
      contextMenu && fileData
        ? getRenderedFileClipboardPayload(
            filePath,
            fileData,
            renderedMarkdownHtml ?? undefined,
          )
        : null,
    [contextMenu, fileData, filePath, renderedMarkdownHtml],
  );
  const highlightedHtml = useMemo(
    () =>
      annotateHighlightedHtmlLines(
        fileData?.highlightedHtml,
        getContentStartLine(fileData),
        effectiveLineNumber,
        effectiveLineEnd,
      ),
    [effectiveLineEnd, effectiveLineNumber, fileData],
  );
  useLocalMediaInlinePreviews(
    markdownPreviewRef,
    !diffActive && showPreview ? renderedMarkdownHtml : null,
    mediaSource,
  );
  const shownHtml = showPreview ? renderedMarkdownHtml : highlightedHtml;
  const highlightRenderKey = diffActive ? null : shownHtml;

  const duckDbEnabled = useDuckDbPreview();
  const sourceIdentity = `${projectId}\0${filePath}\0${lineNumber ?? ""}\0${lineEnd ?? ""}\0${viewMode}\0${duckDbEnabled && /\.(duckdb|ddb)$/i.test(filePath)}`;
  const reload = useFileViewerReload({
    source,
    projectId,
    filePath,
    fileData,
    t,
  });
  const { frameReloadKey, reloadRequest } = reload;

  useEffect(() => {
    if (activeView === "source" || fileVersionControl.loading) return;
    if (
      (activeView === "worktree" && !fileVersionControl.worktreeFile) ||
      (activeView === "cumulative" && !fileVersionControl.cumulativeFile)
    ) {
      selectView("source");
    }
  }, [activeView, fileVersionControl, selectView]);

  useEffect(() => {
    let cancelled = false;
    if (diffActive) {
      setLoading(false);
      setError(null);
      setHighlightedLineRef(null);
      return;
    }
    const loaded = loadedSourceRef.current;
    const showingSource =
      fileData !== null &&
      loaded?.identity === sourceIdentity &&
      loaded.source === source;
    if (showingSource && loaded.reloadRequest === reloadRequest) {
      setLoading(false);
      setError(null);
      return;
    }
    // A reload keeps the loaded copy on screen until the fresh one arrives.
    if (!showingSource) {
      setLoading(true);
      setError(null);
      setHighlightedLineRef(null);
    }

    // Request highlighting for code files
    source
      .loadFile(
        projectId,
        filePath,
        true,
        effectiveLineNumber,
        effectiveLineEnd,
        effectiveViewMode,
      )
      .then((data) => {
        if (!cancelled) {
          loadedSourceRef.current = {
            identity: sourceIdentity,
            source,
            reloadRequest,
          };
          setLoadedFile({ data, projectId, filePath, source });
          if (showingSource) {
            setLoading(false);
            return;
          }
          setShowPreview(
            explicitSourceIdentityRef.current !== viewIdentity &&
              opensAsPreview(filePath, data, initialPresentation),
          );
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err.message || t("fileViewerLoadFailed" as never));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    projectId,
    diffActive,
    effectiveLineEnd,
    effectiveLineNumber,
    effectiveViewMode,
    explicitSourceIdentityRef,
    filePath,
    initialPresentation,
    reloadRequest,
    setShowPreview,
    source,
    sourceIdentity,
    t,
    viewIdentity,
    fileData,
  ]);

  const rawMedia = useFileViewerRawObjectUrl({
    source,
    fileData: requestedFileData,
    filePath,
    transport,
    mediaSource,
    sameOriginUrls,
    setError,
  });

  // Handle Escape key to exit fullscreen
  useEffect(() => {
    if (!fullscreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fullscreen]);

  const [findBody, setFindBody] = useState<HTMLDivElement | null>(null);
  // Until a reload's offset is restored the line target stays unused.
  const pendingScrollTop = useFileViewerScrollMemory(
    scrollMemory,
    findBody,
    highlightRenderKey ?? fileData,
  );

  // Scroll to highlighted line when it's rendered
  useEffect(() => {
    if (
      effectiveLineNumber === undefined ||
      !highlightRenderKey ||
      pendingScrollTop.current !== undefined
    ) {
      return;
    }
    const highlightedLine =
      highlightedLineRef ??
      fileViewerBodyRef.current?.querySelector<HTMLElement>(
        "[data-highlighted-line-start], .markdown-preview-span-start",
      );
    const viewerBody = fileViewerBodyRef.current;
    if (highlightedLine && viewerBody) {
      requestAnimationFrame(() => {
        viewerBody.scrollTop = getFileViewerTargetScrollTop(
          viewerBody,
          highlightedLine,
        );
      });
    }
  }, [
    effectiveLineNumber,
    highlightRenderKey,
    highlightedLineRef,
    pendingScrollTop,
  ]);

  const handleCopy = useCallback(async () => {
    if (fileData?.content === undefined) return;
    try {
      const success = await writeClipboardText(fileData.content);
      if (!success) {
        throw new Error("Clipboard write failed");
      }
      markCopied();
    } catch (err) {
      console.error("Failed to copy:", err);
    }
  }, [fileData?.content, markCopied]);
  const handleCopyContentsFromMenu = useCallback(() => {
    void writeClipboardTextLater(
      source
        .loadFile(projectId, filePath, false)
        .then((file) => file.content ?? ""),
    );
  }, [filePath, projectId, source]);
  const handleCopyRenderedContentsFromMenu = useCallback(() => {
    if (!renderedClipboardPayload) return;
    const { html, text } = renderedClipboardPayload;
    void writeClipboardRichText(html, text);
  }, [renderedClipboardPayload]);

  const displayPath = useMemo(
    () => makeDisplayPath(filePath, projectPath),
    [filePath, projectPath],
  );
  // A file chosen from a path segment's folder list, when the host cannot
  // show it in this viewer's place.
  const [breadcrumbFile, setBreadcrumbFile] = useState<string | null>(null);
  const absoluteCopyPath = useMemo(() => {
    return getAbsoluteFilePath(filePath, projectPath);
  }, [filePath, projectPath]);
  const standaloneViewerUrl = useStandaloneFileViewerUrl({
    activeView,
    basePath,
    filePath,
    gitRelativePath: fileVersionControl.relativePath,
    lineEnd,
    lineNumber,
    openInNewTabUrl,
    projectId,
    publicShareContext,
    viewMode,
  });
  const fileName = getPathBasename(filePath);
  const loadedIsImage = fileData
    ? isImageFile(fileData.metadata.mimeType)
    : false;
  // Split once per load: inline text may be up to 100 MB.
  const contentLines = useMemo(
    () => (fileData?.content ? fileData.content.split("\n") : []),
    [fileData?.content],
  );
  const media = fileViewerMediaUrls({
    source,
    fileData: requestedFileData,
    projectId,
    filePath,
    sameOriginUrls,
    rawObjectUrl: rawMedia.url,
  });
  const imageOpenUrl = loadedIsImage ? media.openUrl : null;
  const startNewSession = useStartNewSessionFromFile(projectId, filePath);
  const saveDownload = useSaveResourceDownload();
  const handleDownload = useCallback(() => {
    if (!fileData) return;
    const fetchRawFileBlob = source.fetchRawFileBlob;
    const openDownload = mediaSource?.openDownload;
    saveDownload({
      fileName,
      directUrl: source.getRawFileUrl?.(projectId, filePath, true) ?? undefined,
      openStream: openDownload && (() => openDownload(filePath)),
      loadBlob: fetchRawFileBlob
        ? () => fetchRawFileBlob(fileData, filePath, true)
        : () =>
            transport.fetchBlob(
              toSourceTransportApiPath(
                projectRawFileApiPath(projectId, filePath, true),
              ),
            ),
    });
  }, [
    fileData,
    fileName,
    filePath,
    mediaSource,
    projectId,
    saveDownload,
    source,
    transport,
  ]);

  const absoluteViewerLink = useMemo(
    () => new URL(standaloneViewerUrl, window.location.href).href,
    [standaloneViewerUrl],
  );

  const [localGrant, setLocalGrant] = useState<{
    identity: string;
    url: string;
  }>();
  const onLocalGrant = useCallback(
    (url: string | undefined) => {
      setLocalGrant(url ? { identity: viewIdentity, url } : undefined);
    },
    [viewIdentity],
  );
  const newTabUrl =
    publicShareContext === null &&
    showPreview &&
    localGrant?.identity === viewIdentity
      ? localGrant.url
      : absoluteViewerLink;
  const handleOpenInNewTab = useCallback(() => {
    window.open(imageOpenUrl ?? newTabUrl, "_blank", "noopener,noreferrer");
  }, [imageOpenUrl, newTabUrl]);
  const loadImageBlob = useCallback(() => {
    if (!fileData) {
      return Promise.reject(new Error("Image is not loaded"));
    }
    if (source.fetchRawFileBlob) {
      return source.fetchRawFileBlob(fileData, filePath, false);
    }
    return transport.fetchBlob(
      toSourceTransportApiPath(projectRawFileApiPath(projectId, filePath)),
    );
  }, [fileData, filePath, projectId, source, transport]);
  const imageActions = useImageResourceActions({
    fileName,
    filePath,
    loadBlob: loadedIsImage ? loadImageBlob : undefined,
    onOpen: handleOpenInNewTab,
    projectPath,
    viewerLink: standaloneViewerUrl,
  });
  const handlePathContextMenu = useCallback((event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({ x: event.clientX, y: event.clientY });
  }, []);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  // Find searches what this view shows: the HTML preview's frame, else the
  // source, text, Markdown or diff rendered in the body.
  const [htmlFindSource, setHtmlFindSource] = useState<ViewerFindSource | null>(
    null,
  );
  const setBodyElement = useCallback((element: HTMLDivElement | null) => {
    fileViewerBodyRef.current = element;
    setFindBody(element);
  }, []);
  const { hasMarkdownPreview, hasHtmlPreview } = fileViewerPreviews(
    filePath,
    fileData,
    renderedMarkdownHtml,
  );
  const showsHtmlPreview = !diffActive && showPreview && hasHtmlPreview;
  const showsText = diffActive || fileData?.content !== undefined;
  const find = useViewerFind(
    useMemo(
      () =>
        showsHtmlPreview
          ? htmlFindSource
          : showsText && findBody
            ? ({ kind: "element", element: findBody } as const)
            : null,
      [showsHtmlPreview, htmlFindSource, showsText, findBody],
    ),
  );

  // Render loading state
  if (
    loading ||
    (!diffActive && !fileData && !error) ||
    (diffActive && fileVersionControl.loading && !activeDiffFile)
  ) {
    return (
      <div className={viewerStyles.fileViewer} data-file-viewer>
        <div
          className={viewerStyles.fileViewerLoading}
          data-file-viewer-loading
        >
          {t("fileViewerLoading" as never, { name: fileName })}
        </div>
      </div>
    );
  }

  // A load error renders in the body below the header, so back, close, and
  // reload stay reachable.
  const canDownload = Boolean(source.fetchRawFileBlob || media.rawFileUrl);
  const hasFilePreview = hasMarkdownPreview || hasHtmlPreview;
  const windowActions = (
    <div
      ref={headerWindow.setFileHeaderWindowElement}
      className={viewerStyles.windowActions}
    >
      <ViewerWindowActions
        url={newTabUrl}
        copyLink={false}
        moveOut={!standalone}
        onMinimize={onMinimize ? handleMinimize : undefined}
        onClose={onClose ? handleClose : undefined}
        minimizeLabel={t("fileViewerMinimize")}
      />
    </div>
  );

  const toggleRawSource = () => {
    if (diffActive) {
      selectView("source");
      return;
    }
    setInteractivePreviewIdentity(
      !showPreview && hasHtmlPreview ? viewIdentity : null,
    );
    setShowPreview((visible) => !visible);
  };

  const header = (
    <FileViewerHeader
      setFileHeaderElement={headerWindow.setFileHeaderElement}
      fileHeaderContextRef={headerWindow.fileHeaderContextRef}
      fileHeaderProvenanceRef={headerWindow.fileHeaderProvenanceRef}
      fileHeaderPathMeasureRef={headerWindow.fileHeaderPathMeasureRef}
      windowActionsOnTop={headerWindow.windowActionsOnTop}
      windowActions={windowActions}
      headerLeading={headerLeading}
      onBack={onClose ? handleClose : undefined}
      projectId={projectId}
      filePath={filePath}
      displayPath={displayPath}
      requestPath={projectRelativeCopyPath ?? absoluteCopyPath ?? filePath}
      projectPath={projectPath}
      listFolder={source.listFolder}
      onOpenFile={onNavigateFile ?? setBreadcrumbFile}
      initialFolder={initialFolder}
      handlePathContextMenu={handlePathContextMenu}
      fileVersionControl={fileVersionControl}
      fileData={fileData}
      lineCount={contentLines.length}
      diffActive={diffActive}
    >
      <FileViewerHeaderActions
        projectId={projectId}
        filePath={filePath}
        source={source}
        fileData={fileData}
        error={error}
        find={find}
        diffViewLinks={
          publicShareContext === null && (
            <FileDiffViewLinks
              activeView={activeView}
              availability={fileVersionControl}
              onSelect={selectView}
              projectId={projectId}
              variant="header"
            />
          )
        }
        diffActive={diffActive}
        hasFilePreview={hasFilePreview}
        hasHtmlPreview={hasHtmlPreview}
        showPreview={showPreview}
        toggleRawSource={toggleRawSource}
        commentModeSupported={commentModeSupported}
        commentMode={commentMode}
        handleCommentModeToggle={handleCommentModeToggle}
        effectiveLineNumber={effectiveLineNumber}
        setModeControlsHost={setModeControlsHost}
        reload={reload}
        viewerDensity={viewerDensity}
        isImage={loadedIsImage}
        fileViewerBodyRef={fileViewerBodyRef}
        copied={copied}
        handleCopy={handleCopy}
        handlePathContextMenu={handlePathContextMenu}
        setFileShareAnchor={setFileShareAnchor}
        publicSharePlayHref={publicSharePlayHref}
        startNewSession={startNewSession}
        canDownload={canDownload}
        handleDownload={handleDownload}
        fullscreen={fullscreen}
        setFullscreen={setFullscreen}
        absoluteViewerLink={absoluteViewerLink}
        newTabUrl={newTabUrl}
        windowActions={!headerWindow.windowActionsOnTop && windowActions}
      />
    </FileViewerHeader>
  );

  const viewerClass = fileViewerFrameClassName(standalone, fullscreen);

  return (
    <div
      className={viewerClass}
      data-file-viewer
      data-file-viewer-standalone={standalone || undefined}
      data-file-viewer-fullscreen={fullscreen || undefined}
      onBlurCapture={handleViewerBlur}
    >
      {header}
      {fileShareAnchor && (
        <PublicFileShareModal
          anchorRect={fileShareAnchor}
          filePath={filePath}
          projectId={projectId}
          title={fileName}
          // While the interactive preview runs, copied links open play mode.
          playLinks={interactivePreviewIdentity === viewIdentity}
          onClose={() => setFileShareAnchor(null)}
        />
      )}
      {contextMenu && (
        <FileViewerContextMenu
          position={contextMenu}
          onClose={closeContextMenu}
          onOpen={handleOpenInNewTab}
          showSource={() => {
            setInteractivePreviewIdentity(null);
            setShowPreview(false);
          }}
          showInteractivePreview={() => {
            setInteractivePreviewIdentity(viewIdentity);
            setShowPreview(true);
          }}
          hasFilePreview={hasFilePreview}
          startNewSession={startNewSession}
          projectId={projectId}
          filePath={filePath}
          projectRelativeCopyPath={projectRelativeCopyPath}
          absoluteCopyPath={absoluteCopyPath}
          fileVersionControl={fileVersionControl}
          absoluteViewerLink={absoluteViewerLink}
          onCopyContents={handleCopyContentsFromMenu}
          onCopyRenderedContents={
            renderedClipboardPayload
              ? handleCopyRenderedContentsFromMenu
              : undefined
          }
        />
      )}
      {localResourceContextMenu}
      {loadedIsImage ? imageActions.contextMenuElement : null}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: delegated source-line clicks complement keyboard text-selection comments; the focusable body retains native keyboard scrolling */}
      <div
        className={`${viewerStyles.fileViewerBody} ${viewerStyles.body} ${
          quoteTextBlock && showPreview && hasMarkdownPreview
            ? viewerStyles.quoteReplySurface
            : ""
        }`}
        data-file-viewer-body
        ref={setBodyElement}
        tabIndex={-1}
        {...(commentMode ? { [SESSION_FILE_COMMENT_MODE_ATTR]: "true" } : {})}
        onClick={handleViewerBodyClick}
        onMouseDownCapture={clearViewerSelectionOnMouseDown}
        onPointerDown={focusViewerBodyOnPointerDown}
      >
        <FileViewerContent
          projectId={projectId}
          filePath={filePath}
          viewIdentity={viewIdentity}
          fileName={fileName}
          fileData={fileData}
          error={error}
          activeView={activeView}
          activeDiffFile={activeDiffFile}
          displayUrl={media.displayUrl}
          downloadProgress={rawMedia.downloadProgress}
          onStreamError={rawMedia.fallbackToBlob}
          paused={paused}
          imageOpenUrl={imageOpenUrl}
          onImageContextMenu={imageActions.handleContextMenu}
          sameOriginUrls={sameOriginUrls}
          canDownload={canDownload}
          onDownload={handleDownload}
          showPreview={showPreview}
          hasHtmlPreview={hasHtmlPreview}
          renderedMarkdownPreview={
            hasMarkdownPreview ? renderedMarkdownPreview : null
          }
          markdownPreviewRef={markdownPreviewRef}
          interactivePreview={interactivePreviewIdentity === viewIdentity}
          modeControlsHost={modeControlsHost}
          frameReloadKey={frameReloadKey}
          onHtmlFindSource={setHtmlFindSource}
          onLocalGrant={onLocalGrant}
          absoluteCopyPath={absoluteCopyPath}
          links={localLinks}
          contentLines={contentLines}
          highlightedHtml={highlightedHtml}
          sourceStyle={sourceStyle}
          effectiveLineNumber={effectiveLineNumber}
          effectiveLineEnd={effectiveLineEnd}
          setHighlightedLineRef={setHighlightedLineRef}
          comments={commentMode ? sessionFileComments : null}
          duckDbEnabled={duckDbEnabled}
        />
        {!commentMode && quoteTextBlock && showPreview && hasMarkdownPreview ? (
          <ParagraphQuoteRail
            alwaysShowQuoteCircle={quoteReplyButtonMode === "paragraph-always"}
            contentRef={markdownPreviewRef}
            layoutKey={`${filePath}\0${renderedMarkdownHtml ?? ""}`}
            onQuoteBlock={quoteTextBlock}
            paragraphQuoteCirclesEnabled={quoteReplyButtonMode !== "block"}
            sourceRef={fileViewerBodyRef}
            surfaceRef={fileViewerBodyRef}
          />
        ) : null}
        {standalone ? (
          <FileViewerSelectionActions
            containerRef={fileViewerBodyRef}
            onStartNewSessionFromSelection={
              publicShareContext === null
                ? startNewSessionFromSelection
                : undefined
            }
          />
        ) : null}
      </div>
      <FileViewerNestedViewers
        FileModal={FileModal}
        links={localLinks}
        mediaSource={mediaSource}
        parentViewerId={parentViewerId}
        projectId={projectId}
        breadcrumbFile={breadcrumbFile}
        setBreadcrumbFile={setBreadcrumbFile}
      />
    </div>
  );
});
