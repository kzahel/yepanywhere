import type { SessionLivenessSnapshot } from "@yep-anywhere/shared";
import type { StreamProgressSource } from "../visibleStreamProgress";

const FALLBACK_STREAM_LONG_SILENCE_THRESHOLD_MS = 300_000;

export function hasUnreconciledHeartbeatProgress(
  liveness: SessionLivenessSnapshot,
  reconciledTranscriptUpdatedAt: string | undefined,
): boolean {
  if (!liveness.lastProviderMessageAt) return false;
  const progressAtMs = Date.parse(liveness.lastProviderMessageAt);
  const reconciledTranscriptUpdatedAtMs = Date.parse(
    reconciledTranscriptUpdatedAt ?? "",
  );
  return (
    Number.isFinite(progressAtMs) &&
    (!Number.isFinite(reconciledTranscriptUpdatedAtMs) ||
      progressAtMs > reconciledTranscriptUpdatedAtMs)
  );
}

/** The liveness after visible stream progress at `atMs`. */
export function advanceStreamLiveness(
  previous: SessionLivenessSnapshot | null,
  atMs: number,
  source: StreamProgressSource,
): SessionLivenessSnapshot | null {
  const previousProgressMs = Date.parse(
    previous?.lastVerifiedProgressAt ?? previous?.checkedAt ?? "",
  );
  if (
    previous?.derivedStatus === "verified-progressing" &&
    previousProgressMs >= atMs
  ) {
    return previous;
  }
  const now = new Date(atMs).toISOString();
  return {
    activeWorkKind: "agent-turn",
    state: "in-turn",
    lastProviderMessageAt: null,
    lastRawProviderEventAt: null,
    lastRawProviderEventSource: null,
    lastVerifiedIdleAt: null,
    lastLivenessProbeAt: null,
    lastLivenessProbeStatus: null,
    lastLivenessProbeSource: null,
    longSilenceThresholdMs: FALLBACK_STREAM_LONG_SILENCE_THRESHOLD_MS,
    processAlive: true,
    queueDepth: 0,
    deferredQueueDepth: 0,
    ...previous,
    ...(source === "stream_event" && {
      lastRawProviderEventAt: now,
      lastRawProviderEventSource: source,
    }),
    lastStateChangeAt: previous?.lastStateChangeAt ?? now,
    checkedAt: now,
    derivedStatus: "verified-progressing",
    evidence: [...new Set([...(previous?.evidence ?? []), source])],
    lastVerifiedProgressAt: now,
    silenceMs: 0,
  };
}
