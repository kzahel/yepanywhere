/** Persisted-augment delay injected by a tracked performance run. */
export function readPerfPersistedAugmentDelayMs(): number | undefined {
  const raw = process.env.YA_PERF_PERSISTED_AUGMENT_DELAY_MS;
  if (raw === undefined) return undefined;
  if (!process.env.PERF_RUN_ID) {
    throw new Error(
      "YA_PERF_PERSISTED_AUGMENT_DELAY_MS requires a tracked performance run",
    );
  }
  const delayMs = Number(raw);
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 10_000) {
    throw new Error(
      "YA_PERF_PERSISTED_AUGMENT_DELAY_MS must be between 0 and 10000",
    );
  }
  return delayMs;
}
