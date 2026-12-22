import { getLogger } from "../logging/logger.js";

interface BucketRate {
  burst: number;
  perMinute: number;
}

const DEFAULT_CALLER_RATE: BucketRate = { burst: 12, perMinute: 3 };
/** All automated callers together get this multiple of one caller's rate. */
const GLOBAL_MULTIPLE = 2;
/**
 * Most callers remembered. A forgotten caller regains its own burst but not
 * the shared one, so the bound costs little even under a very high rate.
 */
const MAX_CALLERS = 1_000;

export interface AutomatedLaunchRefusal {
  code: "automated_launch_rate_limited";
  message: string;
  retryAfterSeconds: number;
}

/**
 * Token bucket refilled from elapsed time when read; it owns no timer. A clock
 * that steps back credits nothing until it passes the latest reading again.
 */
class TokenBucket {
  private tokens: number;
  private readAt: number;

  constructor(
    private readonly rate: BucketRate,
    now: number,
  ) {
    this.tokens = rate.burst;
    this.readAt = now;
  }

  /** Milliseconds until a launch is available; 0 when one is available now. */
  waitMs(now: number): number {
    const elapsedMs = Math.max(0, now - this.readAt);
    this.readAt = Math.max(this.readAt, now);
    this.tokens = Math.min(
      this.rate.burst,
      this.tokens + (elapsedMs * this.rate.perMinute) / 60_000,
    );
    return this.tokens >= 1
      ? 0
      : ((1 - this.tokens) * 60_000) / this.rate.perMinute;
  }

  take(): void {
    this.tokens -= 1;
  }

  /** A full bucket holds no history, so its owner may forget it. */
  isFull(now: number): boolean {
    this.waitMs(now);
    return this.tokens >= this.rate.burst;
  }
}

/**
 * `burst,perMinute` for one caller, `null` for the explicit `0`, or the
 * default when unset or unusable.
 */
function parseCallerRate(value: string | undefined): BucketRate | null {
  const text = value?.trim();
  if (!text) return DEFAULT_CALLER_RATE;
  if (text === "0") return null;
  const match = /^(\d{1,6})\s*,\s*(\d{1,6}(?:\.\d{1,6})?)$/.exec(text);
  const rate = { burst: Number(match?.[1]), perMinute: Number(match?.[2]) };
  if (rate.burst >= 1 && rate.perMinute > 0) return rate;
  getLogger().warn(
    { event: "automated_launch_rate_limit_invalid" },
    "YEP_AUTOMATED_LAUNCH_RATE_LIMIT must be 0 or burst,perMinute; using the default",
  );
  return DEFAULT_CALLER_RATE;
}

/**
 * Stops a runaway agent, script or schedule from starting sessions without
 * bound. Only automated ingress consults it; a person's launch never does.
 */
export class AutomatedLaunchGuard {
  private readonly rate: BucketRate | null;
  private readonly now: () => number;
  private readonly global: TokenBucket | undefined;
  /** Ordered by last admitted launch, oldest first. */
  private readonly callers = new Map<string, TokenBucket>();

  constructor(
    options: { limit?: string | undefined; now?: () => number } = {},
  ) {
    this.rate = parseCallerRate(
      "limit" in options
        ? options.limit
        : process.env.YEP_AUTOMATED_LAUNCH_RATE_LIMIT,
    );
    // Monotonic, so a wall-clock correction neither refills nor stalls it.
    this.now = options.now ?? (() => performance.now());
    if (this.rate)
      this.global = new TokenBucket(
        {
          burst: this.rate.burst * GLOBAL_MULTIPLE,
          perMinute: this.rate.perMinute * GLOBAL_MULTIPLE,
        },
        this.now(),
      );
  }

  /** Spend one launch, or explain the refusal without spending anything. */
  admit(caller: string): AutomatedLaunchRefusal | undefined {
    if (!this.rate || !this.global) return undefined;
    const now = this.now();
    const bucket = this.callers.get(caller) ?? new TokenBucket(this.rate, now);
    const callerWaitMs = bucket.waitMs(now);
    const globalWaitMs = this.global.waitMs(now);
    if (!callerWaitMs && !globalWaitMs) {
      bucket.take();
      this.global.take();
      this.remember(caller, bucket, now);
      return undefined;
    }

    const scope = callerWaitMs >= globalWaitMs ? "caller" : "server";
    const retryAfterSeconds = Math.ceil(
      Math.max(callerWaitMs, globalWaitMs) / 1000,
    );
    getLogger().warn(
      {
        event: "automated_launch_rate_limited",
        caller,
        scope,
        retryAfterSeconds,
      },
      "Refused an automated session launch over the launch rate limit",
    );
    return {
      code: "automated_launch_rate_limited",
      message: `${scope === "caller" ? "This caller is" : "Automated callers together are"} starting sessions too quickly. This request was not dispatched. Retry in ${retryAfterSeconds} seconds with a new request id.`,
      retryAfterSeconds,
    };
  }

  /** Only admitted launches are remembered, and each forgets stale ones. */
  private remember(caller: string, bucket: TokenBucket, now: number): void {
    this.callers.delete(caller);
    // Stops at the first bucket still refilling; later ones are more recent.
    for (const [key, oldest] of this.callers) {
      if (this.callers.size < MAX_CALLERS && !oldest.isFull(now)) break;
      this.callers.delete(key);
    }
    this.callers.set(caller, bucket);
  }

  /** Callers whose allowance is still tracked. */
  get trackedCallers(): number {
    return this.callers.size;
  }
}
