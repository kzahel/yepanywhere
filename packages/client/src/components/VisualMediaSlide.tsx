import {
  type FocusEvent,
  type MouseEvent,
  useLayoutEffect,
  useRef,
} from "react";
import type { DisplayedSlide } from "../hooks/useMediaSlideLoader";
import { useI18n } from "../i18n";
import { programmaticFocus } from "../lib/programmaticFocus";
import { ImageViewer } from "./ImageViewer";
import styles from "./LocalMediaModal.module.css";
import type { MediaZoomStageSharedProps } from "./MediaZoomStage";
import { Banner } from "./ui/Banner";
import { VideoViewer } from "./VideoViewer";

/**
 * The media modal's image or video. The slide on screen stays, with its own
 * controls, until the requested one is ready.
 */
export function VisualMediaSlide({
  displayed,
  downloadProgress,
  error,
  managed,
  onDownloadVideo,
  onImageContextMenu,
  onPlaybackError,
  outgoing,
  paused,
  placeholderUrl,
  requested,
  ...stage
}: Omit<
  MediaZoomStageSharedProps,
  "fileName" | "loadingFileName" | "onDownload" | "url"
> & {
  displayed: DisplayedSlide | null;
  error: string | null;
  /** The floating composer controller needs room below the viewer. */
  managed: boolean;
  onDownloadVideo: () => void;
  onImageContextMenu: (event: MouseEvent<Element>) => void;
  onPlaybackError: () => void;
  /** Another slide was asked for, and `displayed` only fills the stage. */
  outgoing: boolean;
  paused: boolean;
  placeholderUrl?: string;
  requested: { fileName: string; loading: boolean; video: boolean };
  /** File name of `displayed`, or of the requested slide before it. */
  fileName: string;
}) {
  const { t } = useI18n();
  const showsVideo = displayed
    ? displayed.mediaType === "video"
    : requested.video;
  const loadingFileName = requested.loading ? requested.fileName : undefined;

  // Images and videos have separate viewers, so stepping between them replaces
  // the gallery button the reader may still be pressing.
  const frameRef = useRef<HTMLDivElement>(null);
  const focusedStepRef = useRef<string | null>(null);
  const trackFocusedStep = (event: FocusEvent) => {
    focusedStepRef.current =
      event.type === "focus"
        ? event.target.getAttribute("data-gallery-step")
        : null;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of viewer loses focus
  useLayoutEffect(() => {
    const step = focusedStepRef.current;
    if (!step || document.activeElement !== document.body) return;
    programmaticFocus(
      frameRef.current?.querySelector<HTMLElement>(
        `[data-gallery-step="${step}"]`,
      ),
      { preventScroll: true },
    );
  }, [showsVideo]);

  return (
    <div
      ref={frameRef}
      className={`${styles.imageFrame}${managed ? ` ${styles.imageFrameManaged}` : ""}`}
      onFocusCapture={trackFocusedStep}
      onBlurCapture={trackFocusedStep}
    >
      {showsVideo ? (
        <VideoViewer
          {...stage}
          autoPlay
          downloadProgress={downloadProgress}
          loadingFileName={loadingFileName}
          onDownload={onDownloadVideo}
          onError={onPlaybackError}
          // A replaced video stays silent even if the next slide fails.
          outgoing={outgoing}
          paused={paused}
          url={displayed?.url}
        />
      ) : (
        <ImageViewer
          {...stage}
          // Only relayed images report bytes; a direct one has nothing to track.
          downloadProgress={downloadProgress ?? undefined}
          loadingFileName={loadingFileName}
          onContextMenu={onImageContextMenu}
          placeholderUrl={placeholderUrl}
          url={displayed?.url}
          vector={displayed?.vector}
        />
      )}
      {error ? (
        <Banner tone="error" className={styles.imageLoadError}>
          {stage.navigation
            ? t("imageViewerGalleryLoadFailed", {
                name: requested.fileName,
                error,
              })
            : error}
        </Banner>
      ) : null}
    </div>
  );
}
