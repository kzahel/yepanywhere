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
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { projectRawFileApiPath } from "../api/fileClient";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useQuoteReply } from "../contexts/QuoteReplyContext";
import { useOptionalSessionMetadata } from "../contexts/SessionMetadataContext";
import { useSessionViewerComment } from "../contexts/SessionViewerCommentContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import {
  type FileViewerScrollMemory,
  useFileViewerScrollMemory,
} from "../hooks/useFileViewerScrollMemory";
import { useFileViewerCommentMode } from "../hooks/useFileViewerCommentMode";
import { useFileViewerReload } from "../hooks/useFileViewerReload";
import { useCopiedFeedback } from "../hooks/useCopiedFeedback";
import { useFileVersionControl } from "../hooks/useFileVersionControl";
import { useQuoteReplyButtonMode } from "../hooks/useQuoteReplyButtonMode";
import { useRegisterQuoteableTextSource } from "../hooks/useQuoteableTextSource";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useSessionFileComments } from "../hooks/useSessionFileComments";
import { useViewerFind } from "../hooks/useViewerFind";
import { useI18n } from "../i18n";
import { DuckDbCatalog } from "./DuckDbCatalog";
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
  versionedRawFileUrl,
} from "../lib/fileViewerContent";
import type {
  FileViewerModalProps,
  FileViewerMode,
  FileViewerSource,
  FileViewPresentation,
} from "../lib/fileViewerTypes";
import { isMarkdownLikeFile } from "../lib/markdownFiles";
import { getRenderedFileClipboardPayload } from "../lib/renderedFileClipboard";
import { toSourceTransportApiPath } from "../lib/sourceTransportPaths";
import type { ViewerFindSource } from "../lib/viewerFind";
import { ArtifactPreview } from "./ArtifactPreview";
import { FileViewerHeaderActions } from "./FileViewerHeaderActions";
import { buildPublicSharePlayUrl } from "../lib/publicSharePlay";
import { ViewerWindowActions } from "./ViewerWindowActions";
import { ShikiHtml } from "./ShikiHtml";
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
import { GitDiffBody } from "../pages/GitStatusDiffPreview";
import {
  MarkdownInlineCommentHost,
  SessionFileCommentEditor,
} from "./SessionFileCommentEditor";
import { ReviewCommentSplitLayout } from "../pages/ReviewCommentSplitLayout";
import { FileViewerSourceText } from "./FileViewerSourceText";
import { FileViewerNestedViewers } from "./FileViewerNestedViewers";
import { useFileViewerLocalLinks } from "../hooks/useFileViewerLocalLinks";
import { useLocalMediaInlinePreviews } from "./localMediaInlinePreviews";
import { FileDiffViewLinks, type FileViewSelection } from "./FileDiffViewLinks";
import { useStandaloneFileViewerUrl } from "../hooks/useStandaloneFileViewerUrl";
import { FileViewerHeader } from "./FileViewerHeader";
import { FileViewerBinaryCard } from "./FileViewerBinaryCard";
import { FileViewerImage } from "./FileViewerImage";
import { getLanguageFromPath } from "./fileViewerLanguage";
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
import { fileViewerWindowControlsFit } from "./fileViewerHeaderLayout";
import {
  FileViewerEmbeddedMedia,
  getEmbeddedMediaKind,
} from "./FileViewerEmbeddedMedia";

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
  /** A folder whose path-segment list opens on arrival (`folder=` in a URL). */
  initialFolder?: string;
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
  const viewIdentity = `${projectId}\0${filePath}\0${diffMode ?? "source"}`;
  const [showPreview, setShowPreview] = useState(false);
  const [modeControlsHost, setModeControlsHost] =
    useState<HTMLSpanElement | null>(null);
  const [interactivePreviewIdentity, setInteractivePreviewIdentity] = useState<
    string | null
  >(null);
  const explicitSourceIdentityRef = useRef<string | null>(null);
  const [storedView, setStoredView] = useState<{
    identity: string;
    view: FileViewSelection;
  }>(() => ({ identity: viewIdentity, view: diffMode ?? "source" }));
  const activeView =
    storedView.identity === viewIdentity
      ? storedView.view
      : (diffMode ?? "source");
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
  const diffActive = activeView !== "source";
  const effectiveLineNumber = diffActive ? undefined : lineNumber;
  const effectiveLineEnd = diffActive ? undefined : lineEnd;
  const effectiveViewMode = diffActive ? "full" : viewMode;
  const fileVersionControl = useFileVersionControl(
    publicShareContext === null ? projectId : undefined,
    filePath,
  );
  const activeDiffFile =
    activeView === "worktree"
      ? fileVersionControl.worktreeFile
      : activeView === "cumulative"
        ? fileVersionControl.cumulativeFile
        : null;
  const sameOriginUrls = transport.capabilities.sameOriginUrls;
  const basePath = useRemoteBasePath();
  const publicSharePlayHref =
    publicShareContext && publicShareContext.projectId !== null
      ? buildPublicSharePlayUrl(basePath, {
          relayUsername: publicShareContext.relayUsername,
          relayUrl: publicShareContext.relayUrl,
          secret: publicShareContext.secret,
          projectId: publicShareContext.projectId,
          path: filePath,
        })
      : null;
  const [fileData, setFileData] = useState<FileContentResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, markCopied] = useCopiedFeedback();
  const [fullscreen, setFullscreen] = useState(false);
  // A state-backed ref: the header mounts only after loading, so a one-shot
  // effect over a plain ref would find nothing and never measure it.
  const [fileHeaderElement, setFileHeaderElement] =
    useState<HTMLDivElement | null>(null);
  const fileHeaderContextRef = useRef<HTMLDivElement>(null);
  const fileHeaderProvenanceRef = useRef<HTMLDivElement>(null);
  const fileHeaderPathMeasureRef = useRef<HTMLSpanElement>(null);
  // Also state-backed: the window controls remount when they move between
  // the filename row and the top row, and the observer must follow them.
  const [fileHeaderWindowElement, setFileHeaderWindowElement] =
    useState<HTMLDivElement | null>(null);
  const [windowActionsOnTop, setWindowActionsOnTop] = useState(false);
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
  const [rawObjectUrl, setRawObjectUrl] = useState<string | null>(null);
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
  useLayoutEffect(() => {
    const header = fileHeaderElement;
    const context = fileHeaderContextRef.current;
    const provenance = fileHeaderProvenanceRef.current;
    const filename = fileHeaderPathMeasureRef.current;
    const windows = fileHeaderWindowElement;
    if (!header || !context || !provenance || !filename || !windows) return;

    const measure = () => {
      const headerStyle = getComputedStyle(header);
      const horizontalPadding =
        Number.parseFloat(headerStyle.paddingLeft) +
        Number.parseFloat(headerStyle.paddingRight);
      const next = fileViewerWindowControlsFit({
        availableWidth: header.clientWidth - horizontalPadding,
        contextWidth: context.getBoundingClientRect().width,
        headerGap:
          Number.parseFloat(
            getComputedStyle(context.parentElement!).columnGap,
          ) || 0,
        filenameWidth: filename.getBoundingClientRect().width,
        provenanceWidth: provenance.scrollWidth,
        windowWidth: windows.getBoundingClientRect().width,
      });
      setWindowActionsOnTop((current) => (current === next ? current : next));
    };

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    for (const element of [header, context, provenance, filename, windows]) {
      resizeObserver?.observe(element);
    }
    measure();

    return () => {
      resizeObserver?.disconnect();
    };
  }, [fileHeaderElement, fileHeaderWindowElement]);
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
    handleLocalResourceClick,
    handleLocalResourceContextMenu,
    handleLocalResourceKeyDown,
    handleMarkdownLocalResourceClick,
    handleMarkdownLocalResourceContextMenu,
    handleHtmlPreviewLocalResourceLink,
    localResourceContextMenu,
  } = localLinks;
  const handleViewerBodyPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        event.button > 0 ||
        (event.target instanceof Element &&
          event.target.closest(
            "button, input, textarea, select, a[href], [contenteditable='true']",
          ))
      ) {
        return;
      }
      event.currentTarget.focus({ preventScroll: true });
    },
    [],
  );
  const handleViewerBodyMouseDownCapture = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (
        event.button !== 0 ||
        (event.target instanceof Element &&
          event.target.closest(
            "button, input, textarea, select, a[href], [contenteditable='true']",
          ))
      ) {
        return;
      }
      const selection = event.currentTarget.ownerDocument.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return;
      }
      const selectionBelongsToViewer =
        (selection.anchorNode !== null &&
          event.currentTarget.contains(selection.anchorNode)) ||
        (selection.focusNode !== null &&
          event.currentTarget.contains(selection.focusNode));
      if (selectionBelongsToViewer) selection.removeAllRanges();
    },
    [],
  );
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
  const highlightRenderKey =
    !diffActive && showPreview
      ? renderedMarkdownHtml
      : diffActive
        ? null
        : highlightedHtml;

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
          setFileData(data);
          if (showingSource) {
            setLoading(false);
            return;
          }
          const markdownPreviewAvailable =
            isMarkdownLikeFile(filePath) && Boolean(data.renderedMarkdownHtml);
          const htmlPreviewAvailable =
            data.content !== undefined &&
            isHtmlLikeFile(filePath, data.metadata.mimeType);
          setShowPreview(
            explicitSourceIdentityRef.current === viewIdentity
              ? false
              : initialPresentation
                ? initialPresentation === "preview" &&
                  (markdownPreviewAvailable || htmlPreviewAvailable)
                : markdownPreviewAvailable || htmlPreviewAvailable,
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
    filePath,
    initialPresentation,
    reloadRequest,
    source,
    sourceIdentity,
    t,
    viewIdentity,
    fileData,
  ]);

  useEffect(() => {
    const mimeType = fileData?.metadata.mimeType;
    if (
      !fileData ||
      !mimeType ||
      !(isImageFile(mimeType) || getEmbeddedMediaKind(mimeType))
    ) {
      setRawObjectUrl(null);
      return;
    }
    // An addressable server lets the browser read the raw response itself,
    // streaming and range-seeking it, instead of holding the file in a Blob.
    if (!source.fetchRawFileBlob || sameOriginUrls) {
      setRawObjectUrl(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setRawObjectUrl(null);
    void source
      .fetchRawFileBlob(fileData, filePath, false)
      .then((blob) => {
        if (cancelled) return;
        // PDF and media players key off the blob's type, which a relayed
        // fetch may leave empty.
        objectUrl = URL.createObjectURL(
          blob.type === mimeType ? blob : new Blob([blob], { type: mimeType }),
        );
        setRawObjectUrl(objectUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [fileData, filePath, sameOriginUrls, source]);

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
  const language = getLanguageFromPath(filePath);
  const loadedIsImage = fileData
    ? isImageFile(fileData.metadata.mimeType)
    : false;
  // Split once per load: inline text may be up to 100 MB.
  const contentLines = useMemo(
    () => (fileData?.content ? fileData.content.split("\n") : []),
    [fileData?.content],
  );
  const rawFileUrl = fileData
    ? (source.getRawFileUrl?.(projectId, filePath, false) ?? fileData.rawUrl)
    : null;
  // What a direct tab renders for images and embedded media: the raw
  // response, keyed by file version so a reload after an edit refetches it.
  const directMediaUrl =
    sameOriginUrls && rawFileUrl && fileData
      ? versionedRawFileUrl(rawFileUrl, fileData.metadata)
      : null;
  const imageOpenUrl = loadedIsImage
    ? sameOriginUrls && rawFileUrl
      ? rawFileUrl
      : (rawObjectUrl ?? (!source.fetchRawFileBlob ? rawFileUrl : null))
    : null;
  const startNewSession = useStartNewSessionFromFile(projectId, filePath);
  const saveDownload = useSaveResourceDownload();
  const handleDownload = useCallback(() => {
    if (!fileData) return;
    const fetchRawFileBlob = source.fetchRawFileBlob;
    saveDownload({
      fileName,
      directUrl: source.getRawFileUrl?.(projectId, filePath, true) ?? undefined,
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
    projectId,
    saveDownload,
    source,
    transport,
  ]);

  const absoluteViewerLink = useMemo(
    () => new URL(standaloneViewerUrl, window.location.href).href,
    [standaloneViewerUrl],
  );

  const handleOpenInNewTab = useCallback(() => {
    if (imageOpenUrl) {
      window.open(imageOpenUrl, "_blank", "noopener");
      return;
    }
    window.open(standaloneViewerUrl, "_blank", "noopener");
  }, [imageOpenUrl, standaloneViewerUrl]);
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
  const showsHtmlPreview =
    !diffActive &&
    showPreview &&
    fileData?.content !== undefined &&
    fileData.metadata !== undefined &&
    isHtmlLikeFile(filePath, fileData.metadata.mimeType);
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
  const metadata = fileData?.metadata;
  const content = fileData?.content;
  const isImage = loadedIsImage;
  const canDownload = Boolean(source.fetchRawFileBlob || rawFileUrl);
  const hasMarkdownPreview =
    content !== undefined &&
    isMarkdownLikeFile(filePath) &&
    !!renderedMarkdownHtml;
  const hasHtmlPreview =
    content !== undefined &&
    metadata !== undefined &&
    isHtmlLikeFile(filePath, metadata.mimeType);
  const hasFilePreview = hasMarkdownPreview || hasHtmlPreview;
  const activeCommentDraft = commentMode
    ? sessionFileComments.activeDraft
    : null;
  const activeCommentSending = activeCommentDraft
    ? sessionFileComments.sendingIds.has(activeCommentDraft.id)
    : false;
  const commentEditor = activeCommentDraft ? (
    <SessionFileCommentEditor
      key={activeCommentDraft.id}
      draft={activeCommentDraft}
      placeholder={t("fileViewerCommentPlaceholder" as never)}
      error={
        sessionFileComments.error
          ? t("fileViewerCommentSendFailed" as never)
          : null
      }
      busy={activeCommentSending}
      cancelLabel={t("cancel")}
      sendLabel={t("toolbarSend")}
      onCancel={sessionFileComments.cancel}
      onChange={sessionFileComments.update}
      onPersist={sessionFileComments.persist}
      onSend={(id) => void sessionFileComments.sendOne(id)}
    />
  ) : null;
  const splitCommentAfterLine =
    commentEditor && !showPreview ? activeCommentDraft?.afterLine : undefined;
  const splitCommentAfterBlock =
    commentEditor &&
    showPreview &&
    renderedMarkdownHtml &&
    activeCommentDraft?.afterBlock !== undefined
      ? activeCommentDraft.afterBlock
      : undefined;

  // Render content based on file type
  const renderContent = () => {
    if (diffActive) {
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
        <div
          className={viewerStyles.fileViewerLoading}
          data-file-viewer-loading
        >
          {t("fileViewerLoading" as never, { name: fileName })}
        </div>
      );
    }
    if (error || !fileData || !metadata) {
      return (
        <div className={viewerStyles.fileViewerError} data-file-viewer-error>
          {error || t("fileViewerNotFound" as never)}
        </div>
      );
    }

    // Image files
    if (isImage) {
      const imageUrl =
        directMediaUrl ?? (source.fetchRawFileBlob ? rawObjectUrl : rawFileUrl);
      const imageLinkUrl = imageOpenUrl ?? imageUrl;
      return (
        <FileViewerImage
          fileName={fileName}
          imageUrl={imageUrl}
          imageLinkUrl={imageLinkUrl}
          onContextMenu={imageActions.handleContextMenu}
        />
      );
    }

    const embeddedMediaKind = getEmbeddedMediaKind(metadata.mimeType);
    if (embeddedMediaKind) {
      const mediaUrl =
        directMediaUrl ??
        (!source.fetchRawFileBlob ? rawFileUrl : rawObjectUrl);
      return mediaUrl ? (
        <FileViewerEmbeddedMedia
          kind={embeddedMediaKind}
          url={mediaUrl}
          fileName={fileName}
          sampleText={t("fileViewerFontSample" as never)}
          unsupported={binaryCard}
          pdfjsAvailable={sameOriginUrls}
        />
      ) : (
        <div
          className={viewerStyles.fileViewerLoading}
          data-file-viewer-loading
        >
          {t("fileViewerLoading" as never, { name: fileName })}
        </div>
      );
    }

    // Text files
    if (content !== undefined) {
      // Show rendered markdown preview
      if (showPreview && hasMarkdownPreview && renderedMarkdownHtml) {
        return (
          <MarkdownInlineCommentHost
            afterBlock={commentEditor ? splitCommentAfterBlock : undefined}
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
            autoStart={interactivePreviewIdentity === viewIdentity}
            toolbarHost={modeControlsHost}
            reloadKey={frameReloadKey}
            onFindSource={setHtmlFindSource}
            documentPath={absoluteCopyPath}
            onLocalResourceLink={handleHtmlPreviewLocalResourceLink}
          />
        );
      }

      const highlightedPart = (html: string, source?: string) => (
        <ShikiHtml
          html={html}
          source={source}
          onClick={handleLocalResourceClick}
          onContextMenu={handleLocalResourceContextMenu}
          onKeyDown={handleLocalResourceKeyDown}
        />
      );
      return (
        <FileViewerSourceText
          fileData={fileData}
          contentLines={contentLines}
          highlightedHtml={highlightedHtml}
          highlightedPart={highlightedPart}
          language={language}
          sourceStyle={sourceStyle}
          effectiveLineNumber={effectiveLineNumber}
          effectiveLineEnd={effectiveLineEnd}
          setHighlightedLineRef={setHighlightedLineRef}
          commentEditor={commentEditor}
          splitCommentAfterLine={splitCommentAfterLine}
        />
      );
    }

    if (duckDbEnabled && fileData.duckdbTables) {
      return (
        <DuckDbCatalog
          key={viewIdentity}
          projectId={projectId}
          file={fileData}
          tables={fileData.duckdbTables}
        />
      );
    }
    return binaryCard;
  };

  // Binary files, or media this browser cannot decode
  const binaryCard = (
    <FileViewerBinaryCard
      metadata={metadata}
      canDownload={canDownload}
      onDownload={handleDownload}
    />
  );

  const windowActions = (
    <div
      ref={setFileHeaderWindowElement}
      className={viewerStyles.windowActions}
    >
      <ViewerWindowActions
        url={absoluteViewerLink}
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
      setFileHeaderElement={setFileHeaderElement}
      fileHeaderContextRef={fileHeaderContextRef}
      fileHeaderProvenanceRef={fileHeaderProvenanceRef}
      fileHeaderPathMeasureRef={fileHeaderPathMeasureRef}
      windowActionsOnTop={windowActionsOnTop}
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
        isImage={isImage}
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
        windowActions={!windowActionsOnTop && windowActions}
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
        onMouseDownCapture={handleViewerBodyMouseDownCapture}
        onPointerDown={handleViewerBodyPointerDown}
      >
        {commentEditor &&
        splitCommentAfterLine === undefined &&
        splitCommentAfterBlock === undefined ? (
          <ReviewCommentSplitLayout
            before={renderContent()}
            editor={commentEditor}
          />
        ) : (
          renderContent()
        )}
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
