const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** One-time codes change on this period in every common authenticator. */
const CODE_PERIOD_MS = 30_000;

/** Below this, the remaining time is a warning. */
export const ENDING_SOON_MS = 15 * MINUTE;

/** Unit symbols, not words: `3 h 05`, `12 min`, `45 s`. */
export function formatRemaining(ms: number): string {
  if (ms >= HOUR) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return `${hours} h ${String(minutes).padStart(2, "0")}`;
  }
  if (ms >= MINUTE) return `${Math.floor(ms / MINUTE)} min`;
  return `${Math.max(0, Math.ceil(ms / 1000))} s`;
}

/** Seconds until the authenticator shows its next code. */
export function secondsToNextCode(now: number): number {
  return Math.ceil((CODE_PERIOD_MS - (now % CODE_PERIOD_MS)) / 1000);
}

/** Whole-hour choices up to the limit, always including the default. */
export function durationChoices(defaultHours: number, maxHours: number) {
  const choices = [1, 2, 4, 8, 10, 12, 24, 48, 72, 168].filter(
    (hours) => hours <= maxHours,
  );
  return [...new Set([...choices, defaultHours, maxHours])].sort(
    (a, b) => a - b,
  );
}
