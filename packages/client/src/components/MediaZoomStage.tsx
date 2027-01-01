import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { formatMediaProgressSummary } from "../lib/mediaDownloadProgress";
import {
  MediaDownloadProgress,
  type MediaDownloadProgressData,
} from "./MediaDownloadProgress";
import styles from "./MediaZoomStage.module.css";
import { Button, buttonClassName, IconButton } from "./ui/Button";
import { SegmentedControl } from "./ui/SegmentedControl";
import { Spinner } from "./ui/Spinner";

export interface MediaDimensions {
  height: number;
  width: number;
}

export interface ImageViewerNavigation {
  count: number;
  current: number;
  onNext: () => void;
  onPrevious: () => void;
}

export type ImageViewerNavigationInput = "controls" | "keyboard";

type MediaViewMode = "fit" | "zoom";

type NavigationChrome = "all" | "hidden" | "position";

/** Props the image and video viewers take and hand to the stage unchanged. */
export interface MediaZoomStageSharedProps {
  /**
   * Transfer state while `loadingFileName` is set. `null` is a tracked
   * transfer with no bytes yet; leave it out when the caller tracks none.
   */
  downloadProgress?: MediaDownloadProgressData | null;
  fileName: string;
  initialNavigationChrome?: "all" | "position";
  keyboardNavigationSequence?: number;
  loadingFileName?: string;
  navigation?: ImageViewerNavigation;
  /** Runs instead of following a download link. */
  onDownload?: () => void;
  onJumpToSource?: () => void;
  onNavigationInput?: (input: ImageViewerNavigationInput) => void;
  toolbarHost?: HTMLElement | null;
  url?: string;
}

interface MediaZoomStageProps extends MediaZoomStageSharedProps {
  /** Natural size of the displayed media, once known. */
  dimensions: MediaDimensions | null;
  downloadHref?: string;
  /** Docked below the stage, so it never scales or pans with the media. */
  footer?: ReactNode;
  kind?: "image" | "video";
  /** A click or tap on the media that was not part of a pan or pinch. */
  onMediaClick?: () => void;
  /** Drawn over the stage without taking pointer input. */
  overlay?: ReactNode;
  placeholderUrl?: string;
  /** Renders the media element for `url`. */
  renderMedia: (media: {
    className: string;
    style: CSSProperties | undefined;
  }) => ReactNode;
  /** "Fit" may enlarge the media past its natural size. */
  vector?: boolean;
  viewerRef?: Ref<HTMLDivElement>;
}

const VIEW_MODE_CLASS: Record<MediaViewMode, string | undefined> = {
  fit: styles.fit,
  zoom: styles.zoom,
};

const NAVIGATION_CHROME_CLASS: Record<NavigationChrome, string | undefined> = {
  all: styles.visible,
  hidden: styles.hidden,
  position: styles.hidden,
};

const POSITION_CHROME_CLASS: Record<NavigationChrome, string | undefined> = {
  all: styles.visible,
  hidden: styles.hidden,
  position: styles.visible,
};

const STAGE_LABELS = {
  image: {
    controls: "imageViewerControls",
    navigation: "imageViewerGalleryNavigation",
    next: "imageViewerNext",
    previous: "imageViewerPrevious",
    scale: "imageViewerScale",
  },
  video: {
    controls: "videoViewerControls",
    navigation: "mediaViewerGalleryNavigation",
    next: "mediaGalleryNext",
    previous: "mediaGalleryPrevious",
    scale: "videoViewerScale",
  },
} as const;

const STAGE_PADDING_PX = 32;
const NAVIGATION_IDLE_MS = 1_800;
const NAVIGATION_TOUCH_IDLE_MS = 2_600;
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;
const ZOOM_STEP = 1.25;
const PAN_THRESHOLD_PX = 4;

interface Point {
  x: number;
  y: number;
}

type Gesture =
  | {
      kind: "pan";
      scrollLeft: number;
      scrollTop: number;
      x: number;
      y: number;
    }
  | {
      /** The point under the fingers, in the media's natural pixels. */
      anchor: Point;
      distance: number;
      kind: "pinch";
      scale: number;
    };

function cx(...classNames: (string | false | undefined)[]): string {
  return classNames.filter(Boolean).join(" ");
}

function clampScale(scale: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale));
}

function midpoint(first: Point, second: Point): Point {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
}

function pointerDistance(first: Point, second: Point): number {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

/** Viewer chrome that appears on input and hides again when idle. */
function useNavigationChrome({
  hasNavigation,
  initialNavigationChrome,
  keyboardNavigationSequence,
  loading,
}: {
  hasNavigation: boolean;
  initialNavigationChrome: "all" | "position";
  keyboardNavigationSequence: number;
  loading: boolean;
}) {
  const focusWithinRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const keyboardSequenceRef = useRef(keyboardNavigationSequence);
  const [chrome, setChrome] = useState<NavigationChrome>(() =>
    hasNavigation ? initialNavigationChrome : "hidden",
  );

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(
    (delay = NAVIGATION_IDLE_MS) => {
      clearHideTimer();
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (!focusWithinRef.current) setChrome("hidden");
      }, delay);
    },
    [clearHideTimer],
  );

  const reveal = useCallback(
    (mode: "all" | "position", delay = NAVIGATION_IDLE_MS) => {
      if (!hasNavigation) return;
      setChrome(mode === "position" && focusWithinRef.current ? "all" : mode);
      scheduleHide(delay);
    },
    [hasNavigation, scheduleHide],
  );

  const handleFocusWithin = useCallback(
    (focused: boolean) => {
      focusWithinRef.current = focused;
      if (focused) {
        clearHideTimer();
        setChrome("all");
      } else {
        scheduleHide();
      }
    },
    [clearHideTimer, scheduleHide],
  );

  useEffect(() => {
    if (!hasNavigation) {
      clearHideTimer();
      setChrome("hidden");
      return;
    }
    if (!loading) reveal(initialNavigationChrome);
    return clearHideTimer;
  }, [clearHideTimer, hasNavigation, initialNavigationChrome, loading, reveal]);

  useEffect(() => {
    if (keyboardSequenceRef.current === keyboardNavigationSequence) return;
    keyboardSequenceRef.current = keyboardNavigationSequence;
    reveal("position");
  }, [keyboardNavigationSequence, reveal]);

  return { chrome, handleFocusWithin, reveal };
}

/** Fit/zoom state plus the pinch, pan and wheel gestures that drive it. */
function useZoomPan({
  dimensions,
  onTouchTap,
  url,
  vector,
}: {
  dimensions: MediaDimensions | null;
  onTouchTap: () => void;
  url: string | undefined;
  vector: boolean;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const pointersRef = useRef(new Map<number, Point>());
  const gestureRef = useRef<Gesture | null>(null);
  // A pan or a second finger. Outlives the pointer sequence, because its click
  // arrives afterwards.
  const notTapRef = useRef(false);
  const [viewMode, setViewMode] = useState<MediaViewMode>("fit");
  const [scale, setScale] = useState(1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new source starts fitted
  useLayoutEffect(() => {
    setScale(1);
    setViewMode("fit");
    pointersRef.current.clear();
    gestureRef.current = null;
    if (stageRef.current) {
      stageRef.current.scrollLeft = 0;
      stageRef.current.scrollTop = 0;
    }
  }, [url]);

  const getFitScale = () => {
    const stage = stageRef.current;
    if (!stage || !dimensions) return 1;
    const widthScale =
      (stage.clientWidth - STAGE_PADDING_PX) / dimensions.width;
    const heightScale =
      (stage.clientHeight - STAGE_PADDING_PX) / dimensions.height;
    const contained = Math.min(
      Math.max(ZOOM_MIN, widthScale),
      Math.max(ZOOM_MIN, heightScale),
    );
    return Math.min(vector ? ZOOM_MAX : 1, contained);
  };
  const currentScale = () => (viewMode === "fit" ? getFitScale() : scale);

  /** Where the stage's padding and centering put the media's top left corner. */
  const mediaOrigin = (stage: HTMLElement, atScale: number): Point => {
    const inset = (available: number, size: number) =>
      Math.max(STAGE_PADDING_PX / 2, (available - size * atScale) / 2);
    return {
      x: inset(stage.clientWidth, dimensions?.width ?? 0),
      y: inset(stage.clientHeight, dimensions?.height ?? 0),
    };
  };

  const mediaPointAt = (client: Point): Point => {
    const stage = stageRef.current;
    if (!stage) return { x: 0, y: 0 };
    const rect = stage.getBoundingClientRect();
    const fromScale = currentScale();
    const origin = mediaOrigin(stage, fromScale);
    return {
      x: (stage.scrollLeft + client.x - rect.left - origin.x) / fromScale,
      y: (stage.scrollTop + client.y - rect.top - origin.y) / fromScale,
    };
  };

  // The new size must be laid out before it can be scrolled. An animation
  // frame is too early: React may not have committed a wheel or move by then.
  const pendingScrollRef = useRef<Point | null>(null);
  const applyPendingScroll = () => {
    const pending = pendingScrollRef.current;
    const stage = stageRef.current;
    pendingScrollRef.current = null;
    if (!pending || !stage) return;
    stage.scrollLeft = pending.x;
    stage.scrollTop = pending.y;
  };
  useLayoutEffect(applyPendingScroll);

  /** Scales the media with its point `anchor` held at `client`. */
  const zoomAround = (requestedScale: number, client: Point, anchor: Point) => {
    const stage = stageRef.current;
    if (!stage) return;
    const nextScale = clampScale(requestedScale);
    const rect = stage.getBoundingClientRect();
    const origin = mediaOrigin(stage, nextScale);
    pendingScrollRef.current = {
      x: origin.x + anchor.x * nextScale - (client.x - rect.left),
      y: origin.y + anchor.y * nextScale - (client.y - rect.top),
    };
    if (viewMode === "zoom" && scale === nextScale) {
      applyPendingScroll();
      return;
    }
    setViewMode("zoom");
    setScale(nextScale);
  };

  const zoomAt = (requestedScale: number, client?: Point) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const point = client ?? {
      x: rect.left + stage.clientWidth / 2,
      y: rect.top + stage.clientHeight / 2,
    };
    zoomAround(requestedScale, point, mediaPointAt(point));
  };

  const showFitted = () => setViewMode("fit");

  const startPinch = (first: Point, second: Point) => {
    gestureRef.current = {
      anchor: mediaPointAt(midpoint(first, second)),
      distance: pointerDistance(first, second),
      kind: "pinch",
      scale: currentScale(),
    };
  };

  const startRemainingPointerPan = () => {
    const stage = stageRef.current;
    const remaining = pointersRef.current.values().next().value;
    gestureRef.current =
      stage && remaining
        ? {
            kind: "pan",
            scrollLeft: stage.scrollLeft,
            scrollTop: stage.scrollTop,
            x: remaining.x,
            y: remaining.y,
          }
        : null;
  };

  const movePinch = (first: Point, second: Point) => {
    const gesture = gestureRef.current;
    if (gesture?.kind !== "pinch") {
      startPinch(first, second);
      return;
    }
    if (gesture.distance <= 0) return;
    zoomAround(
      gesture.scale * (pointerDistance(first, second) / gesture.distance),
      midpoint(first, second),
      gesture.anchor,
    );
  };

  const movePan = (point: Point) => {
    const stage = stageRef.current;
    const gesture = gestureRef.current;
    if (gesture?.kind !== "pan") return;
    const dx = point.x - gesture.x;
    const dy = point.y - gesture.y;
    if (Math.abs(dx) + Math.abs(dy) > PAN_THRESHOLD_PX) {
      notTapRef.current = true;
    }
    if (!stage || viewMode === "fit") return;
    stage.scrollLeft = gesture.scrollLeft - dx;
    stage.scrollTop = gesture.scrollTop - dy;
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") {
      // The stage itself is the target only on its scrollbars, which must keep
      // the pointer. Ctrl-click opens the context menu on macOS.
      const draggable =
        event.button === 0 &&
        !event.ctrlKey &&
        event.target !== event.currentTarget;
      if (!draggable) return;
    }
    notTapRef.current = pointersRef.current.size > 0;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    const [first, second] = pointersRef.current.values();
    if (first && second) startPinch(first, second);
    else startRemainingPointerPan();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    const [first, second] = pointersRef.current.values();
    if (first && second) {
      event.preventDefault();
      movePinch(first, second);
    } else if (first) {
      movePan(first);
    }
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.delete(event.pointerId)) return;
    startRemainingPointerPan();
  };

  // Capture can end without an up or cancel. The stage also hears a child lose
  // the implicit capture that it takes over itself.
  const handleLostPointerCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.target === event.currentTarget) handlePointerCancel(event);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.delete(event.pointerId)) return;
    startRemainingPointerPan();
    if (
      event.pointerType === "touch" &&
      pointersRef.current.size === 0 &&
      !notTapRef.current
    ) {
      onTouchTap();
    }
  };

  // React registers wheel listeners as passive, where preventDefault cannot
  // stop the browser from zooming the whole page too.
  const handleWheelRef = useRef<(event: WheelEvent) => void>(() => {});
  handleWheelRef.current = (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    zoomAt(currentScale() * Math.exp(-event.deltaY * 0.002), {
      x: event.clientX,
      y: event.clientY,
    });
  };
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => handleWheelRef.current(event);
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, []);

  return {
    currentScale,
    notTapRef,
    pointerHandlers: {
      onLostPointerCapture: handleLostPointerCapture,
      onPointerCancel: handlePointerCancel,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
    },
    scale,
    showFitted,
    stageRef,
    viewMode,
    zoomAt,
  };
}

function zoomedSize(
  dimensions: MediaDimensions | null,
  viewMode: MediaViewMode,
  scale: number,
): { canvas: CSSProperties; media: CSSProperties } | null {
  if (viewMode !== "zoom" || !dimensions) return null;
  const height = Math.max(1, Math.round(dimensions.height * scale));
  const width = Math.max(1, Math.round(dimensions.width * scale));
  return {
    canvas: {
      height: height + STAGE_PADDING_PX,
      width: width + STAGE_PADDING_PX,
    },
    media: { height, width },
  };
}

function ToolbarDownload({
  fileName,
  href,
  onDownload,
}: {
  fileName: string;
  href?: string;
  onDownload?: () => void;
}) {
  const { t } = useI18n();
  const label = t("imageViewerDownload", { name: fileName });
  if (onDownload) {
    return (
      <Button
        variant="ghost"
        className={styles.download}
        aria-label={label}
        onClick={onDownload}
      >
        {t("fileViewerDownload" as never)}
      </Button>
    );
  }
  if (!href) return null;
  return (
    <a
      className={buttonClassName({
        variant: "ghost",
        className: styles.download,
      })}
      href={href}
      download={fileName}
      aria-label={label}
    >
      {t("fileViewerDownload" as never)}
    </a>
  );
}

function JumpToSourceButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <IconButton
      size="small"
      className={styles.sourceAction}
      variant="ghost"
      label={t("sessionMediaJumpToSource")}
      onClick={onClick}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
      >
        <circle cx="12" cy="12" r="6" />
        <path d="M12 2v5m0 10v5M2 12h5m10 0h5" />
      </svg>
    </IconButton>
  );
}

function GalleryChevron({ direction }: { direction: "next" | "previous" }) {
  return (
    <svg
      className={styles.navigationIcon}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={direction === "previous" ? "m15 18-6-6 6-6" : "m9 6 6 6-6 6"} />
    </svg>
  );
}

function GalleryNavigation({
  chrome,
  kind,
  navigation,
  onControls,
  onFocusWithin,
  onStep,
}: {
  chrome: NavigationChrome;
  kind: "image" | "video";
  navigation: ImageViewerNavigation;
  onControls: () => void;
  onFocusWithin: (focused: boolean) => void;
  onStep: () => void;
}) {
  const { t } = useI18n();
  const labels = STAGE_LABELS[kind];
  const step = (move: () => void) => () => {
    onStep();
    move();
  };
  return (
    <div
      className={cx(styles.navigation, NAVIGATION_CHROME_CLASS[chrome])}
      role="group"
      aria-label={t(labels.navigation)}
      onFocusCapture={() => {
        onControls();
        onFocusWithin(true);
      }}
      onBlurCapture={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        onFocusWithin(false);
      }}
    >
      <IconButton
        variant="secondary"
        elevated
        className={cx(styles.navigationButton, styles.previous)}
        data-gallery-step="previous"
        label={t(labels.previous)}
        onClick={step(navigation.onPrevious)}
      >
        <GalleryChevron direction="previous" />
      </IconButton>
      <IconButton
        variant="secondary"
        elevated
        className={cx(styles.navigationButton, styles.next)}
        data-gallery-step="next"
        label={t(labels.next)}
        onClick={step(navigation.onNext)}
      >
        <GalleryChevron direction="next" />
      </IconButton>
    </div>
  );
}

/** The status under the stage: gallery position, loading name and bytes. */
function useStageStatus({
  downloadProgress,
  kind,
  loadingFileName,
  navigation,
}: {
  downloadProgress: MediaDownloadProgressData | null | undefined;
  kind: "image" | "video";
  loadingFileName: string | undefined;
  navigation: ImageViewerNavigation | undefined;
}): { loadingLabel: string; progress: string | null; text: string | null } {
  const { t } = useI18n();
  const position = navigation
    ? t("imageViewerGalleryPosition", {
        count: navigation.count,
        current: navigation.current,
      })
    : null;
  if (loadingFileName === undefined) {
    return { loadingLabel: "", progress: null, text: position };
  }
  const name = loadingFileName;
  const loadingLabel = t("mediaViewerLoading", { name });
  const progress = formatMediaProgressSummary(downloadProgress);
  let text: string;
  if (progress) {
    text = position
      ? t("mediaViewerGalleryLoadingProgress", { name, position, progress })
      : t("mediaViewerLoadingProgress", { name, progress });
  } else if (position) {
    text = t("imageViewerGalleryLoading", { name, position });
  } else {
    text = kind === "image" ? t("inlineImageLoading") : loadingLabel;
  }
  return { loadingLabel, progress, text };
}

function clickedInside(
  event: ReactMouseEvent,
  surface: RefObject<HTMLDivElement | null>,
): boolean {
  // Pointer capture retargets the click to the stage, so test its position.
  const rect = surface.current?.getBoundingClientRect();
  return (
    rect !== undefined &&
    event.clientX >= rect.left &&
    event.clientX <= rect.right &&
    event.clientY >= rect.top &&
    event.clientY <= rect.bottom
  );
}

/**
 * The full-window media viewer: a zoomable, pannable stage with its toolbar,
 * gallery controls and status line. Images and videos share it, so a gesture or
 * control learned on one works on the other.
 */
export function MediaZoomStage({
  dimensions,
  downloadHref,
  downloadProgress,
  fileName,
  footer,
  initialNavigationChrome = "all",
  keyboardNavigationSequence = 0,
  kind = "image",
  loadingFileName,
  navigation,
  onDownload,
  onJumpToSource,
  onMediaClick,
  onNavigationInput,
  overlay,
  placeholderUrl,
  renderMedia,
  toolbarHost,
  url,
  vector = false,
  viewerRef,
}: MediaZoomStageProps) {
  const { t } = useI18n();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const loading = loadingFileName !== undefined;
  const { chrome, handleFocusWithin, reveal } = useNavigationChrome({
    hasNavigation: Boolean(navigation),
    initialNavigationChrome,
    keyboardNavigationSequence,
    loading,
  });
  const visibleChrome = loading ? "all" : chrome;
  const revealControls = (delay?: number) => {
    onNavigationInput?.("controls");
    reveal("all", delay);
  };
  const {
    currentScale,
    notTapRef,
    pointerHandlers,
    scale,
    showFitted,
    stageRef,
    viewMode,
    zoomAt,
  } = useZoomPan({
    dimensions,
    onTouchTap: () => revealControls(NAVIGATION_TOUCH_IDLE_MS),
    url,
    vector,
  });
  const status = useStageStatus({
    downloadProgress,
    kind,
    loadingFileName,
    navigation,
  });
  const zoomed = zoomedSize(dimensions, viewMode, scale);
  const actualSize = viewMode === "zoom" && scale === 1;
  const labels = STAGE_LABELS[kind];

  const toolbarActions = (
    <>
      {onJumpToSource && <JumpToSourceButton onClick={onJumpToSource} />}
      {url ? (
        <div
          className={cx(
            styles.toolbar,
            toolbarHost !== undefined && styles.headerToolbar,
          )}
          role="toolbar"
          aria-label={t(labels.controls)}
        >
          <SegmentedControl
            aria-label={t(labels.scale)}
            options={[
              { value: "fit", label: t("imageViewerFit") },
              { value: "actual", label: t("imageViewerActualSize") },
            ]}
            value={viewMode === "fit" ? "fit" : actualSize ? "actual" : null}
            onChange={(value) => (value === "fit" ? showFitted() : zoomAt(1))}
          />
          <IconButton
            label={t("imageViewerZoomOut")}
            onClick={() => zoomAt(currentScale() / ZOOM_STEP)}
          >
            −
          </IconButton>
          <output className={styles.zoomLevel} aria-live="polite">
            {`${Math.round(currentScale() * 100)}%`}
          </output>
          <IconButton
            label={t("imageViewerZoomIn")}
            onClick={() => zoomAt(currentScale() * ZOOM_STEP)}
          >
            +
          </IconButton>
          <ToolbarDownload
            fileName={fileName}
            href={downloadHref}
            onDownload={onDownload}
          />
        </div>
      ) : null}
    </>
  );

  let content: ReactNode = null;
  if (url) {
    content = renderMedia({
      className: cx(styles.media, vector && styles.vector),
      style: zoomed?.media,
    });
  } else if (placeholderUrl) {
    content = (
      <img
        className={styles.media}
        src={placeholderUrl}
        alt=""
        draggable={false}
      />
    );
  }

  return (
    <div ref={viewerRef} className={styles.viewer}>
      {toolbarHost === undefined
        ? toolbarActions
        : toolbarHost
          ? createPortal(toolbarActions, toolbarHost)
          : null}
      <div
        className={styles.stageShell}
        onPointerMoveCapture={(event) => {
          if (event.pointerType !== "touch") revealControls();
        }}
      >
        {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a shortcut for the playback bar's button, which takes keyboard input */}
        <div
          ref={stageRef}
          className={cx(styles.stage, VIEW_MODE_CLASS[viewMode])}
          {...pointerHandlers}
          onClick={(event) => {
            if (url && !notTapRef.current && clickedInside(event, surfaceRef)) {
              onMediaClick?.();
            }
          }}
        >
          <div className={styles.canvas} style={zoomed?.canvas}>
            {content === null && loading && downloadProgress !== undefined ? (
              <div className={styles.progress}>
                <MediaDownloadProgress
                  label={status.loadingLabel}
                  progress={downloadProgress}
                />
              </div>
            ) : (
              <div
                ref={surfaceRef}
                className={cx(styles.surface, VIEW_MODE_CLASS[viewMode])}
              >
                {content}
              </div>
            )}
          </div>
        </div>
        {overlay}
        {navigation ? (
          <GalleryNavigation
            chrome={visibleChrome}
            kind={kind}
            navigation={navigation}
            onControls={() => onNavigationInput?.("controls")}
            onFocusWithin={handleFocusWithin}
            onStep={() => revealControls()}
          />
        ) : null}
      </div>
      {footer ? <div className={styles.footer}>{footer}</div> : null}
      {status.text ? (
        <output
          className={cx(styles.position, POSITION_CHROME_CLASS[visibleChrome])}
          // A byte count changes too often to announce.
          aria-live={status.progress ? "off" : "polite"}
          title={status.text}
        >
          {loading && <Spinner size="small" />}
          <span className={styles.statusText}>{status.text}</span>
        </output>
      ) : null}
    </div>
  );
}
