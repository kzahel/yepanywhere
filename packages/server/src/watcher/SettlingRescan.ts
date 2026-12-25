const SETTLE_MS = 10_000;

/**
 * Rescans watched files for writes their watches could not report.
 *
 * On macOS `fs.watch` returns before its native stream starts, and other
 * watches opening or closing restart that stream. Nothing announces the start,
 * so scans repeat at growing intervals until the watches are `SETTLE_MS` old.
 * Settled watches own no timer, and aborting clears any that is left.
 *
 * Returns a callback for when a write may have gone unreported.
 */
export function rescanUntilSettled(
  scan: () => Promise<void>,
  debounceMs: number,
  signal: AbortSignal,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let timerAt = 0;
  let scanning = false;
  let gapObserved = false;
  let watchedAt = performance.now();

  function schedule(delay: number) {
    clearTimeout(timer);
    timerAt = performance.now() + delay;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delay);
  }

  async function run() {
    scanning = true;
    gapObserved = false;
    try {
      await scan();
    } catch (error) {
      if (!signal.aborted)
        console.warn("[SourceWatcher] Source rescan failed:", error);
    }
    scanning = false;
    if (signal.aborted) return;
    const watchAge = performance.now() - watchedAt;
    if (gapObserved) schedule(debounceMs);
    else if (watchAge < SETTLE_MS) schedule(Math.max(debounceMs, watchAge));
  }

  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  schedule(debounceMs);
  return () => {
    if (signal.aborted) return;
    watchedAt = performance.now();
    // A scan that is already due stays due, so watch churn cannot starve it.
    if (scanning) gapObserved = true;
    else if (!timer || timerAt > watchedAt + debounceMs) schedule(debounceMs);
  };
}
