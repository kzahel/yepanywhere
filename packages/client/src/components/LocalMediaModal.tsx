import {
  type LocalResourceAttributes,
  type LocalResourceMediaType,
  type LocalResourceRef,
  parseLocalResourceLink,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  type LocalFileScope,
  useLocalFileScope,
} from "../hooks/useLocalFileScope";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api/client";
import { projectRawFileApiPath } from "../api/fileClient";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import {
  sessionFileFolder,
  useOptionalSessionMetadata,
} from "../contexts/SessionMetadataContext";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { usePublicFileSharesCreatable } from "../hooks/usePublicFileSharesCreatable";
import { useCachedThumbnail } from "../hooks/useCachedThumbnail";
import { usePublicShareMediaSource } from "../hooks/usePublicShareMediaSource";
import { useMediaSlideLoader } from "../hooks/useMediaSlideLoader";
import { useSlideArrowKeys } from "../hooks/useSlideArrowKeys";
import { mediaSlideKey, type MediaSlideRequest } from "../lib/mediaSlideCache";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useRetainedVersionInfo } from "../hooks/useVersion";
import { useViewerFind } from "../hooks/useViewerFind";
import { useI18n } from "../i18n";
import { isArtifactLink } from "../lib/artifactPreview";
import { reuseOrCreatePublicFileShareUrl } from "../lib/publicFileShareLink";
import type { ViewerFindSource } from "../lib/viewerFind";
import {
  writeClipboardRichTextLater,
  writeClipboardText,
  writeClipboardTextLater,
} from "../lib/clipboard";
import { downloadBlob, writeClipboardImageLater } from "../lib/imageActions";
import { ArtifactPreview } from "./ArtifactPreview";
import { AudioPlayer } from "./AudioPlayer";
import { SourceEditAction } from "./SourceEditor";
import { ViewerFindField } from "./ViewerFindField";
import {
  requireRenderedFileClipboardPayload,
  requireRenderedHtmlClipboardPayload,
} from "../lib/renderedFileClipboard";
import {
  buildMediaApiPath,
  cachedThumbnailId,
  directLocalPlayerUrl,
  fetchLocalMediaBlob,
  isLocalMediaType,
  localFileDoor,
  type LocalMediaSource,
  streamedLocalPlayerApiPath,
} from "../lib/localMediaSource";
import { mediaDownload } from "../lib/mediaDownload";
import { toProjectRelativeViewerPath } from "../lib/projectViewerFilePath";
import type { ResourceDownload } from "../lib/resourceDownload";
import { toSourceTransportApiPath } from "../lib/sourceTransportPaths";
import {
  clearSessionViewer,
  minimizeSessionViewer,
  presentSessionViewer,
} from "../lib/sessionViewerController";
import { useFileViewerController } from "../lib/fileViewerController";
import type { FileViewPresentation } from "../lib/fileViewerTypes";
import {
  getAbsoluteFilePath,
  getPathBasename,
  getProjectRelativePath,
  isAbsoluteLikePath,
  makeDisplayPath,
} from "../lib/text";
import type { SourceTransport } from "../lib/transport";
import {
  isHtmlContentType,
  isPdfContentType,
  isTextContentType,
  readBlobText,
} from "../lib/localResourceContentTypes";
import {
  ResourceContextMenu,
  supportsSourceAndPreview,
  useSaveResourceDownload,
  useStartNewSessionFromFileAction,
} from "./FileResourceActions";
import {
  getImagePathCoordinates,
  getProjectImageViewerLink,
  useImageResourceActions,
} from "./ImageResourceActions";
import type {
  ImageViewerNavigation,
  ImageViewerNavigationInput,
} from "./ImageViewer";
import styles from "./LocalMediaModal.module.css";
import {
  useSessionArtifactLink,
  useSessionViewerSessionId,
} from "../contexts/SessionViewerContext";
import { MediaDownloadProgress } from "./MediaDownloadProgress";
import { MediaDownloadButton } from "./MediaDownloadButton";
import { MediaModalNavigation } from "./MediaModalNavigation";
import { Banner } from "./ui/Banner";
import { Modal } from "./ui/Modal";
import { useSessionAppPublicHref } from "./SessionAppLinks";
import { VisualMediaSlide } from "./VisualMediaSlide";

export interface MediaSlideTarget {
  path: string;
  mediaSource?: LocalMediaSource;
}

interface LocalMediaModalProps {
  path: string;
  /** Semantic source path. Null means the media has no filesystem identity. */
  filePath?: string | null;
  /** Parent viewer for park/restore, or null to open a standalone modal. */
  parentViewerId?: string | null;
  mediaType: LocalResourceMediaType;
  mediaSource?: LocalMediaSource;
  imageNavigation?: ImageViewerNavigation;
  prefetchTargets?: readonly MediaSlideTarget[];
  transcriptGallery?: { filePath: string | null; jumpToSource?: () => void };
  dismissOnBack?: boolean;
  onClose: () => void;
}

interface LocalFileModalProps {
  resource: LocalResourceRef;
  initialMode?: "edit" | "interactive";
  initialPresentation?: FileViewPresentation;
  dismissOnBack?: boolean;
  onClose: () => void;
}

export interface LocalFileModalTarget {
  resource: LocalResourceRef;
  initialPresentation?: FileViewPresentation;
}

export interface ProjectFileModalTarget {
  projectId: string;
  filePath: string;
  lineNumber?: number;
  lineEnd?: number;
  initialPresentation?: FileViewPresentation;
}

interface ProjectContext {
  projectId: string;
  projectPath: string | null;
}

interface UseLocalResourceClickOptions {
  projectContext?: ProjectContext | null;
  openMedia?: (target: HTMLAnchorElement) => boolean;
}

interface UseLocalResourceClickResult {
  modal: {
    path: string;
    mediaType: LocalResourceMediaType;
  } | null;
  localFileModal: LocalFileModalTarget | null;
  projectFileModal: ProjectFileModalTarget | null;
  closeModal: () => void;
  closeLocalFileModal: () => void;
  closeProjectFileModal: () => void;
  contextMenuElement: ReactNode;
  handleClick: (e: MouseEvent) => void;
  handleContextMenu: (e: MouseEvent) => void;
  openResource: (
    resource: LocalResourceRef,
    target: HTMLAnchorElement,
    presentation?: FileViewPresentation,
  ) => boolean;
}

type LocalFileViewState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | {
      status: "text";
      contentType: string;
      text: string;
    }
  | {
      status: "html";
      html: string;
    }
  | {
      status: "blob";
      contentType: string;
      objectUrl: string;
    };

function getFileName(path: string): string {
  return getPathBasename(path);
}

function normalizeResourceForProjectContext(
  resource: LocalResourceRef,
  projectContext: ProjectContext | null | undefined,
  allowExternalLocalFiles = false,
): ProjectFileModalTarget | null {
  if (resource.kind === "project-file" && resource.projectId) {
    return {
      filePath: toProjectRelativeViewerPath(resource.projectId, resource.path),
      lineEnd: resource.lineEnd,
      lineNumber: resource.lineNumber,
      projectId: resource.projectId,
    };
  }

  if (resource.kind !== "local-file" || !projectContext) {
    return null;
  }

  const relativePath = getProjectRelativePath(
    resource.path,
    projectContext.projectPath,
  );
  const viewerPath =
    relativePath && relativePath !== "."
      ? relativePath
      : allowExternalLocalFiles && isAbsoluteLikePath(resource.path)
        ? resource.path
        : null;
  if (!viewerPath) {
    return null;
  }

  return {
    filePath: viewerPath,
    lineEnd: resource.lineEnd,
    lineNumber: resource.lineNumber,
    projectId: projectContext.projectId,
  };
}

export {
  fetchLocalMediaBlob,
  type LocalFileScope,
  type LocalMediaSource,
  useLocalFileScope,
};

function localResourceApiPath(
  resource: LocalResourceRef,
  renderMarkdown: boolean,
  download = resource.download,
  scope?: LocalFileScope,
): string {
  if (
    resource.kind === "project-raw-file" ||
    (resource.kind === "project-file" && resource.projectId)
  ) {
    const projectId = resource.projectId ?? "";
    return projectRawFileApiPath(
      projectId,
      toProjectRelativeViewerPath(projectId, resource.path),
      download,
    );
  }

  const params = new URLSearchParams({ path: resource.path });
  if (resource.renderMarkdown && renderMarkdown) {
    params.set("render", "1");
  }
  if (download) {
    params.set("download", "true");
  }
  if (resource.lineNumber !== undefined) {
    params.set("line", String(resource.lineNumber));
  }
  if (resource.columnNumber !== undefined) {
    params.set("column", String(resource.columnNumber));
  }
  return `${localFileDoor("local-file", scope)}?${params.toString()}`;
}

function mediaSlideRequest(
  { path, mediaSource }: MediaSlideTarget,
  mediaType: LocalResourceMediaType,
  transport: SourceTransport,
  scope?: LocalFileScope,
): MediaSlideRequest {
  const openPlayer =
    mediaType === "image" ? undefined : mediaSource?.openPlayer;
  return {
    key: mediaSlideKey(
      mediaType,
      path,
      buildMediaApiPath(path, mediaSource, scope),
      mediaSource?.fetchBlob,
    ),
    path,
    mediaType,
    directUrl: directLocalPlayerUrl(
      path,
      mediaType,
      mediaSource,
      transport,
      scope,
    ),
    openPlayer: openPlayer && ((signal) => openPlayer(path, signal)),
    streamApiPath: streamedLocalPlayerApiPath(
      path,
      mediaType,
      mediaSource,
      transport,
      scope,
    ),
    fetchBlob: (signal, onProgress) =>
      fetchLocalMediaBlob(
        path,
        mediaSource,
        "modal",
        transport,
        scope,
        signal,
        { onProgress },
      ),
    download: mediaDownload(path, mediaSource, transport, scope),
  };
}

async function fetchLocalResourceBlob(
  apiPath: string,
  transport: SourceTransport,
): Promise<Blob> {
  return transport.fetchBlob(toSourceTransportApiPath(apiPath));
}

export function LocalMediaModal(props: LocalMediaModalProps) {
  const {
    dismissOnBack,
    filePath,
    imageNavigation,
    mediaType,
    onClose,
    parentViewerId,
    path,
    prefetchTargets,
    transcriptGallery,
  } = props;
  const mediaSource = usePublicShareMediaSource(props.mediaSource);
  const sessionId = useSessionViewerSessionId();
  const managedViewerId = useId();
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const registrationPath =
    transcriptGallery?.filePath === null
      ? null
      : ((filePath === undefined ? path : filePath) ??
        transcriptGallery?.filePath);
  const managed = Boolean(
    parentViewerId === undefined &&
      sessionId &&
      mediaType !== "audio" &&
      registrationPath,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const closeSource = useCallback(() => {
    if (mountedRef.current) onCloseRef.current();
  }, []);

  // The session host keeps a viewer whose transcript row goes away. The
  // slideshow is not a row: once replaced, nothing could open it again.
  const slideshow = transcriptGallery !== undefined;
  useEffect(() => {
    if (!managed) clearSessionViewer(managedViewerId);
    else if (slideshow) return () => clearSessionViewer(managedViewerId);
    return undefined;
  }, [managed, managedViewerId, slideshow]);

  // Inline navigation callbacks must not re-register the managed viewer.
  const navigationRef = useRef(imageNavigation);
  navigationRef.current = imageNavigation;
  const navigationCount = imageNavigation?.count;
  const navigationCurrent = imageNavigation?.current;
  const managedNavigation = useMemo(
    () =>
      navigationCount === undefined || navigationCurrent === undefined
        ? undefined
        : {
            count: navigationCount,
            current: navigationCurrent,
            onNext: () => navigationRef.current?.onNext(),
            onPrevious: () => navigationRef.current?.onPrevious(),
          },
    [navigationCount, navigationCurrent],
  );

  useEffect(() => {
    if (!managed || !sessionId || !registrationPath) return;
    presentSessionViewer({
      id: managedViewerId,
      kind: "file",
      sessionId,
      label: registrationPath,
      briefLabel: getFileName(registrationPath),
      filePath: registrationPath,
      lineSuffix: "",
      onClose: closeSource,
      renderContent: (inactive) => (
        <LocalMediaModalView
          path={path}
          filePath={filePath}
          mediaType={mediaType}
          mediaSource={mediaSource}
          imageNavigation={managedNavigation}
          prefetchTargets={prefetchTargets}
          transcriptGallery={transcriptGallery}
          dismissOnBack={dismissOnBack}
          managedViewerId={managedViewerId}
          ownsManagedViewer
          inactive={inactive}
          onClose={closeSource}
        />
      ),
    });
  }, [
    closeSource,
    dismissOnBack,
    filePath,
    managedNavigation,
    managed,
    managedViewerId,
    mediaSource,
    mediaType,
    path,
    prefetchTargets,
    transcriptGallery,
    registrationPath,
    sessionId,
  ]);
  return managed ? null : (
    <LocalMediaModalView
      {...props}
      mediaSource={mediaSource}
      managedViewerId={parentViewerId ?? undefined}
    />
  );
}

function LocalMediaModalView({
  path,
  filePath,
  mediaType,
  mediaSource,
  imageNavigation,
  prefetchTargets,
  dismissOnBack = true,
  transcriptGallery,
  managedViewerId,
  ownsManagedViewer = false,
  inactive = false,
  onClose,
}: LocalMediaModalProps & {
  managedViewerId?: string;
  ownsManagedViewer?: boolean;
  inactive?: boolean;
}) {
  const { t } = useI18n();
  const transport = useCurrentSourceRuntime().transport;
  const fileScope = useLocalFileScope();
  const publishedViewer = useFileViewerController();
  const minimized = Boolean(
    inactive ||
      (managedViewerId &&
        publishedViewer?.id === managedViewerId &&
        publishedViewer.minimized),
  );
  const [imageToolbarHost, setImageToolbarHost] =
    useState<HTMLSpanElement | null>(null);
  const semanticFilePath = filePath === undefined ? path : filePath;
  const prefetchRequests = useMemo(
    () =>
      prefetchTargets?.map((target) =>
        mediaSlideRequest(target, "image", transport, fileScope),
      ) ?? [],
    [prefetchTargets, transport, fileScope],
  );
  const {
    displayedMedia,
    downloadProgress,
    error,
    fallbackToBlob,
    loading,
    outgoing,
    reportPlaybackError,
  } = useMediaSlideLoader(
    transport,
    mediaSlideRequest({ path, mediaSource }, mediaType, transport, fileScope),
    semanticFilePath,
    prefetchRequests,
  );
  const placeholderUrl = useCachedThumbnail(
    mediaType === "image" && !displayedMedia && !error
      ? cachedThumbnailId(path, mediaSource, fileScope)
      : null,
  );
  const [keyboardNavigationSequence, setKeyboardNavigationSequence] =
    useState(0);
  const displayedMediaRef = useRef(displayedMedia);
  displayedMediaRef.current = displayedMedia;
  const imageNavigationInputRef =
    useRef<ImageViewerNavigationInput>("controls");
  const requestedFileName = getFileName(path);
  const displayedFileName = displayedMedia
    ? getFileName(displayedMedia.path)
    : requestedFileName;
  const jumpToSource = transcriptGallery?.jumpToSource;
  const close = useCallback(
    (afterClose: () => void) => {
      if (managedViewerId && ownsManagedViewer)
        clearSessionViewer(managedViewerId);
      afterClose();
    },
    [managedViewerId, ownsManagedViewer],
  );
  const minimize = useCallback(() => {
    if (managedViewerId) minimizeSessionViewer(managedViewerId);
  }, [managedViewerId]);

  useSlideArrowKeys(Boolean(imageNavigation) && !minimized, (direction) => {
    imageNavigationInputRef.current = "keyboard";
    setKeyboardNavigationSequence((value) => value + 1);
    if (direction < 0) imageNavigation?.onPrevious();
    else imageNavigation?.onNext();
  });

  const displayedImage =
    displayedMedia?.mediaType === "image" ? displayedMedia : null;
  const visualModalActive =
    mediaType !== "audio" ||
    (displayedMedia !== null && displayedMedia.mediaType !== "audio");
  const openDisplayedImage = useCallback(() => {
    if (displayedMediaRef.current?.mediaType === "image") {
      window.open(displayedMediaRef.current.url, "_blank", "noopener");
    }
  }, []);
  const displayedImageBlob = displayedImage?.blob;
  const imageActions = useImageResourceActions({
    fileName: displayedFileName,
    filePath: displayedImage ? displayedImage.filePath : semanticFilePath,
    loadBlob: displayedImageBlob
      ? () => Promise.resolve(displayedImageBlob)
      : undefined,
    onOpen: openDisplayedImage,
  });
  const saveDownload = useSaveResourceDownload();
  const downloadDisplayedMedia = () => {
    if (!displayedMedia) return;
    const { blob, request } = displayedMedia;
    if (blob) {
      downloadBlob(blob, displayedFileName);
      return;
    }
    // A player's own URL serves ranges, so read the source again in full.
    saveDownload(request.download);
  };
  const handlePlaybackError = () => {
    if (displayedMedia?.streamed) fallbackToBlob();
    else reportPlaybackError(t("mediaViewerPlaybackFailed"));
  };

  return (
    <>
      <Modal
        title={
          displayedImage ? (
            <a
              className={styles.titleLink}
              href={displayedImage.url}
              target="_blank"
              rel="noopener noreferrer"
              title={t("fileViewerOpenImageNewTab" as never)}
              onContextMenu={imageActions.handleContextMenu}
            >
              {displayedFileName}
            </a>
          ) : (
            displayedFileName
          )
        }
        actions={
          <>
            {/* The video viewer has its own Download control. */}
            {!visualModalActive && (
              <MediaDownloadButton path={path} mediaSource={mediaSource} />
            )}
            <MediaModalNavigation
              imageToolbar={visualModalActive ? setImageToolbarHost : undefined}
              navigation={imageNavigation}
            />
          </>
        }
        headerClassName={visualModalActive ? styles.imageHeader : undefined}
        headerActionsClassName={
          visualModalActive ? styles.imageHeaderActions : undefined
        }
        onClose={() => close(onClose)}
        onMinimize={managedViewerId ? minimize : undefined}
        minimized={minimized}
        closeOnBackGesture={dismissOnBack}
        closeOnBackspace={dismissOnBack}
        variant={visualModalActive ? "image-viewer" : undefined}
      >
        {visualModalActive ? (
          <VisualMediaSlide
            displayed={displayedMedia}
            downloadProgress={downloadProgress}
            error={error}
            fileName={displayedFileName}
            initialNavigationChrome={
              imageNavigationInputRef.current === "keyboard"
                ? "position"
                : "all"
            }
            keyboardNavigationSequence={keyboardNavigationSequence}
            managed={managedViewerId !== undefined}
            navigation={imageNavigation}
            onDownloadVideo={downloadDisplayedMedia}
            onImageContextMenu={imageActions.handleContextMenu}
            onJumpToSource={jumpToSource && (() => close(jumpToSource))}
            onNavigationInput={(input) => {
              imageNavigationInputRef.current = input;
            }}
            onPlaybackError={handlePlaybackError}
            outgoing={outgoing}
            paused={minimized}
            placeholderUrl={placeholderUrl}
            requested={{
              fileName: requestedFileName,
              loading,
              video: mediaType === "video",
            }}
            toolbarHost={imageToolbarHost}
          />
        ) : (
          <div className={styles.modalContent}>
            {loading && (
              <MediaDownloadProgress
                label={t("mediaViewerLoading", { name: requestedFileName })}
                progress={downloadProgress}
              />
            )}
            {error && <Banner tone="error">{error}</Banner>}
            {displayedMedia?.mediaType === "audio" ? (
              <AudioPlayer
                autoPlay
                onError={handlePlaybackError}
                paused={minimized}
                url={displayedMedia.url}
              />
            ) : null}
          </div>
        )}
      </Modal>
      {displayedImage ? imageActions.contextMenuElement : null}
    </>
  );
}

export function LocalFileModal({
  resource,
  initialMode,
  initialPresentation,
  dismissOnBack,
  onClose,
}: LocalFileModalProps) {
  const sessionMetadata = useOptionalSessionMetadata();
  const transport = useCurrentSourceRuntime().transport;
  const fileScope = useLocalFileScope();
  const presentation =
    initialPresentation ??
    (resource.renderMarkdown || /\.html?$/i.test(resource.path)
      ? "preview"
      : "source");
  const apiPath = localResourceApiPath(
    resource,
    presentation === "preview",
    resource.download,
    fileScope,
  );
  const fileName = getFileName(resource.path);
  const locationSuffix = `${resource.lineNumber !== undefined ? `:${resource.lineNumber}` : ""}${
    resource.columnNumber !== undefined ? `:${resource.columnNumber}` : ""
  }`;
  const displayPath = makeDisplayPath(
    resource.path,
    sessionMetadata?.files.projectPath,
  );
  const [state, setState] = useState<LocalFileViewState>({
    status: "loading",
  });
  const [sourceRevision, setSourceRevision] = useState(0);
  const [modeControlsHost, setModeControlsHost] =
    useState<HTMLSpanElement | null>(null);
  // Find searches the shown text, or the HTML preview's frame.
  const [textFrame, setTextFrame] = useState<HTMLDivElement | null>(null);
  const [htmlFindSource, setHtmlFindSource] = useState<ViewerFindSource | null>(
    null,
  );
  const find = useViewerFind(
    useMemo(
      () =>
        state.status === "html"
          ? htmlFindSource
          : state.status === "text" && textFrame
            ? ({ kind: "element", element: textFrame } as const)
            : null,
      [state.status, htmlFindSource, textFrame],
    ),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: a successful explicit save invalidates the viewed source even when its URL is unchanged.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ status: "loading" });

    fetchLocalResourceBlob(apiPath, transport)
      .then(async (blob) => {
        if (cancelled) return;
        const contentType = blob.type || "application/octet-stream";

        if (isHtmlContentType(contentType)) {
          const html = await readBlobText(blob);
          if (!cancelled) {
            setState(
              presentation === "preview"
                ? { status: "html", html }
                : { status: "text", contentType, text: html },
            );
          }
          return;
        }

        if (isTextContentType(contentType)) {
          const text = await readBlobText(blob);
          if (!cancelled) {
            setState({ status: "text", contentType, text });
          }
          return;
        }

        objectUrl = URL.createObjectURL(blob);
        if (!cancelled) setState({ status: "blob", contentType, objectUrl });
      })
      .catch((err) => {
        if (cancelled) return;
        setState({
          status: "error",
          error: err instanceof Error ? err.message : "Failed to load file",
        });
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [apiPath, presentation, transport, sourceRevision]);

  return (
    <Modal
      title={fileName}
      onClose={onClose}
      closeOnBackGesture={dismissOnBack}
      closeOnBackspace={dismissOnBack}
      actions={
        state.status === "text" || state.status === "html" ? (
          <>
            <ViewerFindField find={find} />
            <SourceEditAction
              initiallyOpen={initialMode === "edit"}
              source={{
                path: resource.path,
                projectId:
                  resource.kind === "project-file"
                    ? resource.projectId
                    : undefined,
              }}
              line={resource.lineNumber}
              column={resource.columnNumber}
              artifact={/\.html?$/i.test(resource.path)}
              onSaved={
                /\.html?$/i.test(resource.path)
                  ? undefined
                  : () => setSourceRevision((value) => value + 1)
              }
            />
            <span ref={setModeControlsHost} />
          </>
        ) : undefined
      }
    >
      <div className={styles.fileModalContent}>
        <div
          className={styles.fileModalMeta}
          title={`${resource.path}${locationSuffix}`}
        >
          {displayPath}
          {locationSuffix}
        </div>
        {state.status === "loading" && (
          <div className={styles.fileLoading}>Loading...</div>
        )}
        {state.status === "error" && (
          <Banner tone="error">{state.error}</Banner>
        )}
        {state.status === "text" && (
          <div
            ref={setTextFrame}
            className={styles.fileTextFrame}
            tabIndex={-1}
          >
            <pre className={styles.fileText} data-local-file-text>
              <code>{state.text}</code>
            </pre>
          </div>
        )}
        {state.status === "html" && (
          <ArtifactPreview
            autoStart={initialMode === "interactive"}
            toolbarHost={modeControlsHost}
            html={state.html}
            path={resource.path}
            projectId={
              resource.kind === "project-file" ? resource.projectId : undefined
            }
            className={styles.fileHtmlFrame}
            title={fileName}
            onFindSource={setHtmlFindSource}
          />
        )}
        {state.status === "blob" && isPdfContentType(state.contentType) && (
          <iframe
            className={styles.fileBlobFrame}
            src={state.objectUrl}
            title={fileName}
          />
        )}
        {state.status === "blob" && !isPdfContentType(state.contentType) && (
          <Banner tone="info" role="none">
            Preview is not available for {state.contentType || "this file"}.
          </Banner>
        )}
      </div>
    </Modal>
  );
}

/**
 * Extract YA-owned semantic resource attributes from a rendered link.
 *
 * These attributes are routing hints. Authorization remains with the route
 * that ultimately serves the resource.
 */
function getLocalResourceAttributes(
  target: HTMLAnchorElement,
): LocalResourceAttributes {
  return {
    "data-ya-resource": target.getAttribute("data-ya-resource"),
    "data-ya-path": target.getAttribute("data-ya-path"),
    "data-ya-project-id": target.getAttribute("data-ya-project-id"),
    "data-ya-line": target.getAttribute("data-ya-line"),
    "data-ya-line-end": target.getAttribute("data-ya-line-end"),
    "data-ya-column": target.getAttribute("data-ya-column"),
    "data-ya-render-markdown": target.getAttribute("data-ya-render-markdown"),
    "data-ya-download": target.getAttribute("data-ya-download"),
    "data-ya-media-type": target.getAttribute("data-ya-media-type"),
  };
}

function getClickedAnchor(
  target: EventTarget | null,
): HTMLAnchorElement | null {
  if (!(target instanceof Element)) {
    return null;
  }
  const directAnchor = target.closest<HTMLAnchorElement>("a[href]");
  if (directAnchor) {
    return directAnchor;
  }

  const preview = target.closest(".local-media-inline-preview");
  const group = preview?.previousElementSibling;
  return group?.querySelector<HTMLAnchorElement>("a[href]") ?? null;
}

function getCurrentHref(): string | undefined {
  return typeof window === "undefined" ? undefined : window.location.href;
}

function artifactDownloadUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set("download", "true");
  return url.href;
}

function isLocalFileResource(resource: LocalResourceRef): boolean {
  return resource.kind === "local-file" || resource.kind === "project-raw-file";
}

function shouldPreserveDirectBrowserGesture(
  e: MouseEvent,
  sameOriginUrls: boolean,
): boolean {
  return (
    sameOriginUrls &&
    (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
  );
}

function getLocalMediaType(
  resource: LocalResourceRef,
  target: HTMLAnchorElement,
): LocalResourceMediaType {
  const mediaTypeAttribute = target.getAttribute("data-media-type");
  if (resource.mediaType) {
    return resource.mediaType;
  }
  if (isLocalMediaType(mediaTypeAttribute)) {
    return mediaTypeAttribute;
  }
  return "image";
}

/** Saves the file a link names, as a direct transport's own download or bytes. */
function localFileDownload(
  {
    projectFileTarget,
    resource,
  }: {
    projectFileTarget: ProjectFileModalTarget | null;
    resource: LocalResourceRef;
  },
  transport: SourceTransport,
  fileScope: LocalFileScope | undefined,
): ResourceDownload {
  const directUrl = projectFileTarget
    ? projectRawFileApiPath(
        projectFileTarget.projectId,
        projectFileTarget.filePath,
        true,
      )
    : localResourceApiPath(resource, false, true, fileScope);
  return {
    fileName: getFileName(resource.path),
    directUrl,
    loadBlob: () => fetchLocalResourceBlob(directUrl, transport),
  };
}

function LocalResourceContextMenu({
  contextMenu,
  projectContext,
  transport,
  onClose,
  onOpenResource,
}: {
  contextMenu: {
    x: number;
    y: number;
    resource: LocalResourceRef;
    projectFileTarget: ProjectFileModalTarget | null;
    url: string | null;
  };
  projectContext: ProjectContext | null | undefined;
  transport: SourceTransport;
  onClose: () => void;
  onOpenResource: (
    resource: LocalResourceRef,
    target: HTMLAnchorElement,
    presentation?: FileViewPresentation,
  ) => void;
}) {
  const fileScope = useLocalFileScope();
  const publicShare = usePublicShareContext();
  const shareMediaSource = usePublicShareMediaSource();
  const basePath = useRemoteBasePath();
  const startNewSessionFromFile = useStartNewSessionFromFileAction();
  const canCreateFileShare = usePublicFileSharesCreatable();
  const isMedia = contextMenu.resource.kind === "local-media";
  // A public-share counterpart to the private viewer link, kept as a separate
  // entry because a bearer link is read-only and never reaches Edit. It is the
  // same bearer the File Viewer's share button creates; the share routes file
  // an absolute path under the registered project that owns it.
  const publicFileShareTarget =
    canCreateFileShare && !isMedia ? contextMenu.projectFileTarget : null;
  const mediaCoordinates = isMedia
    ? getImagePathCoordinates({
        exposeAbsolutePath: publicShare === null,
        filePath: contextMenu.resource.path,
        projectPath: projectContext?.projectPath,
      })
    : null;
  const projectRelativePath =
    contextMenu.projectFileTarget?.filePath ??
    mediaCoordinates?.projectRelativePath ??
    null;
  const absolutePath = isMedia
    ? (mediaCoordinates?.absolutePath ?? null)
    : publicShare === null
      ? isAbsoluteLikePath(contextMenu.resource.path)
        ? contextMenu.resource.path
        : projectRelativePath && projectContext?.projectPath
          ? getAbsoluteFilePath(projectRelativePath, projectContext.projectPath)
          : null
      : null;
  const viewerLink =
    contextMenu.resource.kind === "project-file"
      ? contextMenu.url
      : publicShare === null
        ? getProjectImageViewerLink({
            basePath,
            projectId: projectContext?.projectId,
            projectRelativePath: mediaCoordinates?.projectRelativePath,
          })
        : null;
  const hasPresentationChoice = supportsSourceAndPreview(
    contextMenu.resource.path,
    Boolean(contextMenu.resource.renderMarkdown),
  );
  const openResource = (presentation?: FileViewPresentation) => {
    const anchor = document.createElement("a");
    anchor.href = "#";
    onOpenResource(contextMenu.resource, anchor, presentation);
  };

  return (
    <ResourceContextMenu
      x={contextMenu.x}
      y={contextMenu.y}
      canStartNewSession={
        publicShare === null && !isMedia && Boolean(projectContext?.projectId)
      }
      onClose={onClose}
      onOpen={() => openResource()}
      fileTarget={
        publicShare === null &&
        (contextMenu.projectFileTarget?.projectId ?? projectContext?.projectId)
          ? {
              projectId: (contextMenu.projectFileTarget?.projectId ??
                projectContext?.projectId)!,
              path: projectRelativePath ?? contextMenu.resource.path,
            }
          : undefined
      }
      download={
        // A share serves every file it shows by the same route.
        isMedia || shareMediaSource
          ? mediaDownload(
              contextMenu.projectFileTarget?.filePath ??
                contextMenu.resource.path,
              shareMediaSource,
              transport,
              fileScope,
            )
          : localFileDownload(contextMenu, transport, fileScope)
      }
      onCopyImage={
        isMedia
          ? () => {
              void writeClipboardImageLater(
                fetchLocalMediaBlob(
                  contextMenu.resource.path,
                  shareMediaSource,
                  "modal",
                  transport,
                  fileScope,
                ),
              );
            }
          : undefined
      }
      onOpenSource={
        hasPresentationChoice ? () => openResource("source") : undefined
      }
      onOpenPreview={
        hasPresentationChoice ? () => openResource("preview") : undefined
      }
      onStartNewSession={
        publicShare === null && !isMedia && projectContext?.projectId
          ? () =>
              startNewSessionFromFile(
                projectContext.projectId,
                contextMenu.projectFileTarget?.filePath ??
                  contextMenu.resource.path,
              )
          : undefined
      }
      onCopyProjectRelativePath={
        projectRelativePath
          ? () => void writeClipboardText(projectRelativePath)
          : undefined
      }
      onCopyAbsolutePath={
        absolutePath ? () => void writeClipboardText(absolutePath) : undefined
      }
      onCopyFilePath={
        isMedia
          ? mediaCoordinates?.filePath
            ? () => void writeClipboardText(mediaCoordinates.filePath ?? "")
            : undefined
          : !projectRelativePath &&
              !absolutePath &&
              (publicShare === null ||
                !isAbsoluteLikePath(contextMenu.resource.path))
            ? () => void writeClipboardText(contextMenu.resource.path)
            : undefined
      }
      onCopyViewerLink={
        viewerLink ? () => void writeClipboardText(viewerLink) : undefined
      }
      onCopyPublicUrl={
        publicFileShareTarget
          ? () =>
              void writeClipboardTextLater(
                reuseOrCreatePublicFileShareUrl(
                  publicFileShareTarget.projectId as UrlProjectId,
                  publicFileShareTarget.filePath,
                ),
              )
          : undefined
      }
      onCopyContents={
        isMedia
          ? undefined
          : () => {
              const { projectFileTarget, resource } = contextMenu;
              if (projectFileTarget) {
                void writeClipboardTextLater(
                  api
                    .getFile(
                      projectFileTarget.projectId,
                      projectFileTarget.filePath,
                    )
                    .then((file) => file.content ?? ""),
                );
                return;
              }
              void writeClipboardTextLater(
                fetchLocalResourceBlob(
                  localResourceApiPath(
                    resource,
                    false,
                    resource.download,
                    fileScope,
                  ),
                  transport,
                ).then(readBlobText),
              );
            }
      }
      onCopyRenderedContents={
        isMedia || !hasPresentationChoice
          ? undefined
          : () => {
              const { projectFileTarget, resource } = contextMenu;
              if (projectFileTarget) {
                void writeClipboardRichTextLater(
                  api
                    .getFile(
                      projectFileTarget.projectId,
                      projectFileTarget.filePath,
                      true,
                    )
                    .then((file) =>
                      requireRenderedFileClipboardPayload(
                        projectFileTarget.filePath,
                        file,
                      ),
                    ),
                );
                return;
              }
              void writeClipboardRichTextLater(
                fetchLocalResourceBlob(
                  localResourceApiPath(
                    resource,
                    true,
                    resource.download,
                    fileScope,
                  ),
                  transport,
                )
                  .then(readBlobText)
                  .then(requireRenderedHtmlClipboardPayload),
              );
            }
      }
    />
  );
}

/**
 * Hook that provides a delegated click handler for rendered HTML containing
 * local-resource links. Local media opens the existing modal. Local file paths
 * under the active project root become project file viewer targets.
 */
export function useLocalResourceClick(
  options: UseLocalResourceClickOptions = {},
): UseLocalResourceClickResult {
  const publicShare = usePublicShareContext();
  const openArtifact = useSessionArtifactLink();
  const publicAppHref = useSessionAppPublicHref();
  const sessionMetadata = useOptionalSessionMetadata();
  const runtime = useCurrentSourceRuntime();
  const transport = runtime.transport;
  const version = useRetainedVersionInfo(runtime.sourceKey);
  const sameOriginUrls = transport.capabilities.sameOriginUrls;
  const folderOf = (path: string) =>
    options.projectContext ??
    (sessionMetadata && sessionFileFolder(sessionMetadata, path));
  const [modal, setModal] = useState<{
    path: string;
    mediaType: LocalResourceMediaType;
  } | null>(null);
  const [localFileModal, setLocalFileModal] =
    useState<LocalFileModalTarget | null>(null);
  const [projectFileModal, setProjectFileModal] =
    useState<ProjectFileModalTarget | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    resource: LocalResourceRef;
    projectFileTarget: ProjectFileModalTarget | null;
    url: string | null;
  } | null>(null);
  const [artifactContextMenu, setArtifactContextMenu] = useState<{
    label: string;
    publicUrl?: string;
    url: string;
    x: number;
    y: number;
  } | null>(null);

  const openResource = (
    resource: LocalResourceRef,
    target: HTMLAnchorElement,
    presentation?: FileViewPresentation,
  ) => {
    const projectFileTarget = normalizeResourceForProjectContext(
      resource,
      folderOf(resource.path),
      publicShare === null,
    );
    if (projectFileTarget) {
      setProjectFileModal({
        ...projectFileTarget,
        ...(presentation ? { initialPresentation: presentation } : {}),
      });
      setLocalFileModal(null);
      setModal(null);
      return true;
    }

    if (resource.kind === "local-media") {
      if (options.openMedia?.(target)) return true;
      setModal({
        path: resource.path,
        mediaType: getLocalMediaType(resource, target),
      });
      setLocalFileModal(null);
      setProjectFileModal(null);
      return true;
    }

    if (isLocalFileResource(resource)) {
      setLocalFileModal({
        resource,
        ...(presentation ? { initialPresentation: presentation } : {}),
      });
      setModal(null);
      setProjectFileModal(null);
      return true;
    }

    return false;
  };

  const handleClick = (e: MouseEvent) => {
    if (!(e.target instanceof Element)) {
      return;
    }

    const toggle = e.target.closest(
      "button.local-media-inline-toggle",
    ) as HTMLButtonElement | null;
    if (toggle) {
      e.preventDefault();
      e.stopPropagation();

      const mediaTypeAttribute = toggle.getAttribute("data-media-type");
      const mediaType = isLocalMediaType(mediaTypeAttribute)
        ? mediaTypeAttribute
        : "image";
      const expanded = toggle.getAttribute("data-expanded") !== "false";
      const nextExpanded = !expanded;
      const preview =
        toggle.closest(".local-media-link-group")?.nextElementSibling ?? null;

      toggle.dataset.userToggled = "true";
      toggle.dataset.expanded = String(nextExpanded);
      toggle.setAttribute("aria-expanded", String(nextExpanded));
      toggle.setAttribute(
        "aria-label",
        `${nextExpanded ? "Collapse" : "Expand"} ${mediaType}`,
      );
      toggle.title = nextExpanded
        ? "Collapse inline preview"
        : "Expand inline preview";
      toggle.textContent = nextExpanded ? "-" : "+";
      if (
        preview instanceof HTMLElement &&
        preview.classList.contains("local-media-inline-preview")
      ) {
        preview.dataset.userToggled = "true";
        preview.setAttribute("data-expanded", String(nextExpanded));
      }
      return;
    }

    const target = getClickedAnchor(e.target);
    if (!target) return;

    const href = target.getAttribute("href");
    if (
      publicShare === null &&
      !e.defaultPrevented &&
      e.button === 0 &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      !target.hasAttribute("download") &&
      openArtifact?.(target.href, target.textContent?.trim() || target.hostname)
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const resource = parseLocalResourceLink(
      {
        attributes: getLocalResourceAttributes(target),
        href,
      },
      { currentHref: getCurrentHref() },
    );
    if (!resource) return;

    const projectFileTarget = normalizeResourceForProjectContext(
      resource,
      folderOf(resource.path),
      publicShare === null,
    );
    if (projectFileTarget) {
      if (shouldPreserveDirectBrowserGesture(e, sameOriginUrls)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      openResource(resource, target);
      return;
    }

    if (resource.kind === "local-media") {
      e.preventDefault();
      e.stopPropagation();
      openResource(resource, target);
      return;
    }

    if (isLocalFileResource(resource)) {
      if (shouldPreserveDirectBrowserGesture(e, sameOriginUrls)) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      openResource(resource, target);
    }
  };

  const handleContextMenu = (e: MouseEvent) => {
    const target = getClickedAnchor(e.target);
    if (!target) return;

    if (
      publicShare === null &&
      isArtifactLink(target.href, version?.artifactViewer, window.location.href)
    ) {
      e.preventDefault();
      e.stopPropagation();
      setArtifactContextMenu({
        label: target.textContent?.trim() || target.hostname,
        publicUrl: publicAppHref(target.href),
        url: target.href,
        x: e.clientX,
        y: e.clientY,
      });
      return;
    }

    const href = target.getAttribute("href");
    const resource = parseLocalResourceLink(
      {
        attributes: getLocalResourceAttributes(target),
        href,
      },
      { currentHref: getCurrentHref() },
    );
    if (!resource) return;

    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      resource,
      projectFileTarget: normalizeResourceForProjectContext(
        resource,
        folderOf(resource.path),
        publicShare === null,
      ),
      url: resource.kind === "project-file" ? target.href : null,
    });
  };

  const closeModal = () => setModal(null);
  const closeLocalFileModal = () => setLocalFileModal(null);
  const closeProjectFileModal = () => setProjectFileModal(null);
  const closeContextMenu = () => setContextMenu(null);
  const closeArtifactContextMenu = () => setArtifactContextMenu(null);
  const contextMenuElement = artifactContextMenu ? (
    <ResourceContextMenu
      x={artifactContextMenu.x}
      y={artifactContextMenu.y}
      canStartNewSession={false}
      onClose={closeArtifactContextMenu}
      onOpen={() =>
        openArtifact?.(artifactContextMenu.url, artifactContextMenu.label)
      }
      download={{ url: artifactDownloadUrl(artifactContextMenu.url) }}
      onCopyPublicUrl={
        artifactContextMenu.publicUrl
          ? () => void writeClipboardText(artifactContextMenu.publicUrl ?? "")
          : undefined
      }
    />
  ) : contextMenu ? (
    <LocalResourceContextMenu
      contextMenu={contextMenu}
      projectContext={folderOf(contextMenu.resource.path)}
      transport={transport}
      onClose={closeContextMenu}
      onOpenResource={openResource}
    />
  ) : null;

  return {
    modal,
    localFileModal,
    projectFileModal,
    handleClick,
    handleContextMenu,
    openResource,
    closeModal,
    closeLocalFileModal,
    closeProjectFileModal,
    contextMenuElement,
  };
}

/**
 * Compatibility alias for existing callers during the local-resource migration.
 */
export function useLocalMediaClick() {
  return useLocalResourceClick();
}
