import {
  isSharedSpeechMicStream,
  stopSpeechStreamTracks,
} from "./sharedMicCapture";

export function preferredMimeType(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
  ];
  for (const mime of candidates) {
    if (
      typeof MediaRecorder !== "undefined" &&
      MediaRecorder.isTypeSupported(mime)
    ) {
      return mime;
    }
  }
  return "audio/webm";
}

export function releaseSpeechStream(stream: MediaStream | null): void {
  if (stream && !isSharedSpeechMicStream(stream)) {
    stopSpeechStreamTracks(stream);
  }
}

export function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext ??
    null
  );
}

export function describeAudioTrackSettings(stream: MediaStream): string | null {
  const track =
    typeof stream.getAudioTracks === "function"
      ? stream.getAudioTracks()[0]
      : undefined;
  const settings = track?.getSettings?.();
  if (!settings) return null;
  const latency = (settings as MediaTrackSettings & { latency?: number })
    .latency;
  const part = (label: string, value: unknown): string =>
    `${label}=${value ?? "?"}`;
  return [
    "track settings",
    part("rate", settings.sampleRate),
    part("channels", settings.channelCount),
    part("sampleSize", settings.sampleSize),
    part("latency", latency),
    part("ec", settings.echoCancellation),
    part("ns", settings.noiseSuppression),
    part("agc", settings.autoGainControl),
  ].join(" ");
}
