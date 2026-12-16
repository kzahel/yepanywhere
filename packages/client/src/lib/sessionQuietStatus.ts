import type { SessionLivenessSnapshot } from "@yep-anywhere/shared";

/**
 * After this long without user-visible output, session chrome states the
 * silence instead of implying progress. The transcript's processing indicator
 * and the composer's provider-wait bar share it. See
 * topics/session-liveness.md and topics/provider-wait-and-background-work.md.
 */
export const QUIET_STATUS_AFTER_MS = 30_000;

export function parseTimestampMs(
  timestamp: string | null | undefined,
): number | null {
  const ms = Date.parse(timestamp ?? "");
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Newest evidence of user-visible output: a transcript message, streamed
 * content, or a provider message the server saw. `floorMs` (the turn or
 * phase start) keeps a fresh turn from reading as silent since an earlier
 * one. Null when nothing is known.
 */
export function lastUserVisibleOutputAtMs({
  floorMs,
  lastMessageAtMs,
  liveness,
}: {
  floorMs: number | null;
  lastMessageAtMs: number | null;
  liveness: SessionLivenessSnapshot | null | undefined;
}): number | null {
  const candidates = [
    floorMs,
    lastMessageAtMs,
    parseTimestampMs(liveness?.lastVerifiedProgressAt),
    parseTimestampMs(liveness?.lastProviderMessageAt),
  ].filter((ms): ms is number => ms !== null);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

/** Milliseconds until silence since `lastOutputAtMs` becomes quiet. */
export function msUntilQuiet(lastOutputAtMs: number, nowMs: number): number {
  return Math.max(0, QUIET_STATUS_AFTER_MS - (nowMs - lastOutputAtMs));
}
