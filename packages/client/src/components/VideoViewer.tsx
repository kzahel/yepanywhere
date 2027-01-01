import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n";
import {
  type MediaDimensions,
  MediaZoomStage,
  type MediaZoomStageSharedProps,
} from "./MediaZoomStage";
import { Button, IconButton } from "./ui/Button";
import { Spinner } from "./ui/Spinner";
import styles from "./VideoViewer.module.css";

const PLAYBACK_RATES = [1, 1.5, 2, 0.5];
const SEEK_STEP_SECONDS = 5;

/** Events after which something the playback bar shows may have changed. */
const PLAYBACK_EVENTS = [
  "durationchange",
  "emptied",
  "ended",
  "loadedmetadata",
  "pause",
  "play",
  "progress",
  "ratechange",
  "seeked",
  "seeking",
  "timeupdate",
  "volumechange",
] as const;

interface PlaybackState {
  buffered: { end: number; start: number }[];
  currentTime: number;
  /** Zero until known, and for streams that never report an end. */
  duration: number;
  muted: boolean;
  playing: boolean;
  rate: number;
}

const IDLE_PLAYBACK: PlaybackState = {
  buffered: [],
  currentTime: 0,
  duration: 0,
  muted: false,
  playing: false,
  rate: 1,
};

function readPlayback(video: HTMLVideoElement): PlaybackState {
  return {
    buffered: Array.from({ length: video.buffered.length }, (_, index) => ({
      end: video.buffered.end(index),
      start: video.buffered.start(index),
    })),
    currentTime: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    muted: video.muted,
    playing: !video.paused && !video.ended,
    rate: video.playbackRate,
  };
}

function usePlayback(video: HTMLVideoElement | null): PlaybackState {
  const [playback, setPlayback] = useState(IDLE_PLAYBACK);
  useEffect(() => {
    if (!video) {
      setPlayback(IDLE_PLAYBACK);
      return;
    }
    const update = () => setPlayback(readPlayback(video));
    update();
    for (const type of PLAYBACK_EVENTS) video.addEventListener(type, update);
    return () => {
      for (const type of PLAYBACK_EVENTS) {
        video.removeEventListener(type, update);
      }
    };
  }, [video]);
  return playback;
}

function useIsFullscreen(container: RefObject<HTMLElement | null>): boolean {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () =>
      setFullscreen(
        container.current !== null &&
          document.fullscreenElement === container.current,
      );
    update();
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [container]);
  return fullscreen;
}

function togglePlayback(video: HTMLVideoElement): void {
  if (!video.paused && !video.ended) {
    video.pause();
    return;
  }
  // Rejects when a pause or a new source interrupts it. The bar follows the
  // element's own events, so it already shows the outcome.
  void Promise.resolve(video.play()).catch(() => {});
}

/** iPhone Safari can only show its own player full screen. */
function enterNativeFullscreen(video: HTMLVideoElement): void {
  (
    video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }
  ).webkitEnterFullscreen?.();
}

function toggleFullscreen(
  container: HTMLElement | null,
  video: HTMLVideoElement,
): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else if (container?.requestFullscreen) {
    void Promise.resolve(container.requestFullscreen()).catch(() =>
      enterNativeFullscreen(video),
    );
  } else {
    enterNativeFullscreen(video);
  }
}

function togglePictureInPicture(video: HTMLVideoElement): void {
  const toggled =
    document.pictureInPictureElement === video
      ? document.exitPictureInPicture()
      : video.requestPictureInPicture();
  // Refused before metadata loads, or when the page may not use it.
  void toggled.catch(() => {});
}

function formatPlaybackTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(whole % 60)}`
    : `${minutes}:${pad(whole % 60)}`;
}

function PlayerIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function SeekBar({
  disabled,
  onSeek,
  playback,
}: {
  disabled: boolean;
  onSeek: (seconds: number) => void;
  playback: PlaybackState;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const { buffered, currentTime, duration } = playback;
  const position = Math.min(currentTime, duration);
  const percent = (seconds: number) =>
    duration > 0 ? Math.min(100, (seconds / duration) * 100) : 0;

  const handleArrowRef = useRef<(event: KeyboardEvent) => void>(() => {});
  handleArrowRef.current = (event) => {
    if (disabled || event.target !== inputRef.current) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const step = Math.min(SEEK_STEP_SECONDS, duration / 10);
    onSeek(Math.min(duration, Math.max(0, position + direction * step)));
  };
  useEffect(() => {
    // The media modal changes slides from a capturing document listener, which
    // runs before any handler on the slider itself could stop the event.
    const handleKeyDown = (event: KeyboardEvent) =>
      handleArrowRef.current(event);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);

  return (
    <div className={styles.seek}>
      <div className={styles.seekTrack} aria-hidden="true">
        {buffered.map(({ end, start }) => (
          <span
            key={start}
            className={styles.buffered}
            style={{
              left: `${percent(start)}%`,
              width: `${percent(end) - percent(start)}%`,
            }}
          />
        ))}
        <span
          className={styles.played}
          style={{ width: `${percent(position)}%` }}
        />
      </div>
      <input
        ref={inputRef}
        className={styles.seekInput}
        type="range"
        min={0}
        max={duration}
        step={0.1}
        value={position}
        disabled={disabled || duration === 0}
        aria-label={t("videoViewerSeek")}
        aria-valuetext={t("videoViewerSeekPosition", {
          current: formatPlaybackTime(position),
          duration: formatPlaybackTime(duration),
        })}
        onChange={(event) => onSeek(Number(event.target.value))}
      />
    </div>
  );
}

/**
 * Playback controls for a video without native ones. Subscribes to the element
 * itself so that time updates do not re-render the stage.
 */
function PlaybackBar({
  containerRef,
  disabled,
  video,
}: {
  containerRef: RefObject<HTMLElement | null>;
  disabled: boolean;
  video: HTMLVideoElement | null;
}) {
  const { t } = useI18n();
  const playback = usePlayback(video);
  const fullscreen = useIsFullscreen(containerRef);
  const rateLabel = `${playback.rate}×`;
  const control = (action: (video: HTMLVideoElement) => void) => ({
    disabled: disabled || !video,
    onClick: () => {
      if (video) action(video);
    },
  });

  return (
    <div
      className={styles.bar}
      role="group"
      aria-label={t("videoViewerPlaybackControls")}
    >
      <div className={styles.controls}>
        <IconButton
          label={
            playback.playing ? t("videoViewerPause") : t("videoViewerPlay")
          }
          {...control(togglePlayback)}
        >
          <PlayerIcon>
            {playback.playing ? (
              <path d="M8 5v14M16 5v14" strokeWidth="3" />
            ) : (
              <path d="M7 5v14l11-7z" fill="currentColor" />
            )}
          </PlayerIcon>
        </IconButton>
        <span className={styles.time}>
          {formatPlaybackTime(playback.currentTime)}
          {playback.duration > 0
            ? ` / ${formatPlaybackTime(playback.duration)}`
            : null}
        </span>
        <SeekBar
          disabled={disabled}
          playback={playback}
          onSeek={(seconds) => {
            if (video) video.currentTime = seconds;
          }}
        />
        <IconButton
          label={playback.muted ? t("videoViewerUnmute") : t("videoViewerMute")}
          {...control((target) => {
            target.muted = !target.muted;
          })}
        >
          <PlayerIcon>
            <path d="M4 9v6h4l5 4V5L8 9z" fill="currentColor" />
            <path
              d={
                playback.muted
                  ? "m17 9 5 6m0-6-5 6"
                  : "M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"
              }
            />
          </PlayerIcon>
        </IconButton>
        <Button
          variant="ghost"
          className={styles.rate}
          aria-label={t("videoViewerSpeed", { rate: rateLabel })}
          {...control((target) => {
            const index = PLAYBACK_RATES.indexOf(target.playbackRate);
            target.playbackRate =
              PLAYBACK_RATES[(index + 1) % PLAYBACK_RATES.length] ?? 1;
          })}
        >
          {rateLabel}
        </Button>
        {document.pictureInPictureEnabled ? (
          <IconButton
            className={styles.pictureInPicture}
            label={t("videoViewerPictureInPicture")}
            {...control(togglePictureInPicture)}
          >
            <PlayerIcon>
              <path d="M21 11V5H3v14h8" />
              <path d="M14 14h7v5h-7z" fill="currentColor" />
            </PlayerIcon>
          </IconButton>
        ) : null}
        <IconButton
          label={
            fullscreen
              ? t("videoViewerExitFullscreen")
              : t("videoViewerFullscreen")
          }
          {...control((target) =>
            toggleFullscreen(containerRef.current, target),
          )}
        >
          <PlayerIcon>
            <path
              d={
                fullscreen
                  ? "M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5"
                  : "M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5"
              }
            />
          </PlayerIcon>
        </IconButton>
      </div>
    </div>
  );
}

function videoDimensions(video: HTMLVideoElement): MediaDimensions | null {
  return video.videoWidth > 0 && video.videoHeight > 0
    ? { height: video.videoHeight, width: video.videoWidth }
    : null;
}

/**
 * A video in the image viewer's stage. Native controls would zoom and pan with
 * the picture, so a playback bar below the stage replaces them.
 */
export function VideoViewer({
  autoPlay = false,
  onError,
  outgoing = false,
  paused = false,
  ...stage
}: MediaZoomStageSharedProps & {
  autoPlay?: boolean;
  downloadHref?: string;
  /** The browser could not load or decode `url`. */
  onError?: () => void;
  /** Only the picture is still wanted: pauses the video and keeps it paused. */
  outgoing?: boolean;
  /** Turning this on pauses playback; turning it off does not resume it. */
  paused?: boolean;
}) {
  const { url } = stage;
  const { t } = useI18n();
  const viewerRef = useRef<HTMLDivElement>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [dimensions, setDimensions] = useState<MediaDimensions | null>(null);
  const [buffering, setBuffering] = useState(false);
  const stopBuffering = useCallback(() => setBuffering(false), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new source reports its own size and progress
  useLayoutEffect(() => {
    setDimensions(null);
    setBuffering(false);
  }, [url]);

  useLayoutEffect(() => {
    if (paused || outgoing) video?.pause();
  }, [outgoing, paused, video]);

  return (
    <MediaZoomStage
      {...stage}
      kind="video"
      dimensions={dimensions}
      viewerRef={viewerRef}
      onMediaClick={() => {
        if (video && !outgoing) togglePlayback(video);
      }}
      overlay={
        buffering ? (
          <div className={styles.buffering} role="status">
            <Spinner />
            {t("videoViewerBuffering")}
          </div>
        ) : null
      }
      footer={
        <PlaybackBar
          containerRef={viewerRef}
          disabled={outgoing}
          video={video}
        />
      }
      renderMedia={(media) => (
        // biome-ignore lint/a11y/useMediaCaption: local files have no caption track
        <video
          ref={setVideo}
          className={media.className}
          style={media.style}
          src={url}
          aria-label={stage.fileName}
          playsInline
          autoPlay={autoPlay && !paused && !outgoing}
          preload="metadata"
          onLoadedMetadata={(event) =>
            setDimensions(videoDimensions(event.currentTarget))
          }
          // Media keys and picture in picture bypass the disabled controls.
          onPlay={(event) => {
            if (outgoing) event.currentTarget.pause();
          }}
          onWaiting={() => setBuffering(true)}
          onPlaying={stopBuffering}
          onCanPlay={stopBuffering}
          onSeeked={stopBuffering}
          onPause={stopBuffering}
          onError={() => {
            stopBuffering();
            onError?.();
          }}
        />
      )}
    />
  );
}
