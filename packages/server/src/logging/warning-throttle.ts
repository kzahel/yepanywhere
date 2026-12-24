import { performance } from "node:perf_hooks";
import { getLogger } from "./logger.js";

const DEFAULT_INTERVAL_MS = 60_000;

/**
 * Warnings for conditions that can repeat faster than anyone can read them.
 *
 * Each key warns at once, then at most once per interval; the next record says
 * how many it stands for in `suppressed`. Keys are kept for the life of the
 * throttle, so callers must draw them from a fixed set such as an event and an
 * operation name, never from a session, path or message.
 */
export class WarningThrottle {
  private readonly keys = new Map<
    string,
    { warnedAt: number; suppressed: number }
  >();

  constructor(private readonly intervalMs = DEFAULT_INTERVAL_MS) {}

  warn(key: string, payload: Record<string, unknown>, message: string): void {
    const now = performance.now();
    const previous = this.keys.get(key);
    if (previous && now - previous.warnedAt < this.intervalMs) {
      previous.suppressed += 1;
      return;
    }
    this.keys.set(key, { warnedAt: now, suppressed: 0 });
    getLogger().warn(
      { ...payload, suppressed: previous?.suppressed ?? 0 },
      message,
    );
  }
}
