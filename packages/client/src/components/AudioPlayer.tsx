import { useLayoutEffect, useRef } from "react";

/** The browser's own audio player, which a parked viewer can silence. */
export function AudioPlayer({
  autoPlay = false,
  onError,
  paused = false,
  url,
}: {
  autoPlay?: boolean;
  onError: () => void;
  /** Turning this on pauses playback; turning it off does not resume it. */
  paused?: boolean;
  url: string;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  useLayoutEffect(() => {
    if (paused) ref.current?.pause();
  }, [paused]);
  return (
    // biome-ignore lint/a11y/useMediaCaption: local audio files have no caption track
    <audio
      ref={ref}
      controls
      autoPlay={autoPlay && !paused}
      preload="metadata"
      src={url}
      onError={onError}
    />
  );
}
