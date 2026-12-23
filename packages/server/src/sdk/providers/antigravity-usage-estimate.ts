import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ProviderSubscriptionUsage,
  ProviderSubscriptionUsageWindow,
} from "@yep-anywhere/shared";
import { ANTIGRAVITY_QUOTA_FAMILIES } from "./antigravity-usage.js";

/**
 * Limits between two `agy usage` readings, estimated from the token counts
 * `agy` logs for each model step. Method and evidence:
 * topics/provider-subscription-usage.md § Antigravity quota.
 */

const MINUTE_MS = 60_000;
/** A weekly window can have started this long before a day-old reading. */
const HORIZON_MS = 8 * 24 * 60 * MINUTE_MS;
/** A caller waits this long for the log sweep, which then finishes alone. */
const SWEEP_WAIT_MS = 500;
/** Below these, a window has moved too little to price a token. */
const MIN_WEEKLY_PERCENT = 2;
const MIN_FIVE_HOUR_PERCENT = 5;
const MIN_STEPS = 20;
/** Observed on one account; `agy` does not document the ratio. */
const FIVE_HOUR_PER_WEEKLY = 4;

/** Relative to an uncached input token. */
const CACHED_INPUT_WEIGHT = 0.1;
const OUTPUT_WEIGHT = 6;

interface Step {
  at: number;
  model: string;
  cost: number;
}

interface LogCursor {
  offset: number;
  model?: string;
}

const count = (value: unknown) =>
  typeof value === "number" && value > 0 ? value : 0;

/** Token costs of recent model steps, rereading only what was appended. */
export class AntigravityTokenLedger {
  /** Keyed by content, since a forked conversation copies its steps. */
  private readonly steps = new Map<string, Step>();
  private readonly cursors = new Map<string, LogCursor>();
  private sweeping?: Promise<void>;
  private swept = false;

  constructor(private readonly brainDir: () => string) {}

  /** Null until the first sweep has finished. */
  async read(waitMs = SWEEP_WAIT_MS): Promise<readonly Step[] | null> {
    this.sweeping ??= this.sweep()
      .then(() => {
        this.swept = true;
      })
      .catch(() => {})
      .finally(() => {
        this.sweeping = undefined;
      });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.sweeping,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    clearTimeout(timer);
    return this.swept ? [...this.steps.values()] : null;
  }

  private async sweep(): Promise<void> {
    const since = Date.now() - HORIZON_MS;
    for (const [key, step] of this.steps)
      if (step.at < since) this.steps.delete(key);
    const root = this.brainDir();
    for (const id of await readdir(root)) {
      const path = join(
        root,
        id,
        ".system_generated/logs/transcript_full.jsonl",
      );
      const info = await stat(path).catch(() => null);
      if (!info || info.mtimeMs < since) continue;
      const cursor = this.cursors.get(path) ?? { offset: 0 };
      this.cursors.set(path, cursor);
      if (info.size < cursor.offset) cursor.offset = 0;
      if (info.size > cursor.offset)
        await this.readAppended(path, cursor, since).catch(() => {});
    }
  }

  private async readAppended(
    path: string,
    cursor: LogCursor,
    since: number,
  ): Promise<void> {
    let partial: Buffer[] = [];
    for await (const chunk of createReadStream(path, {
      start: cursor.offset,
      highWaterMark: 256 * 1024,
    }) as AsyncIterable<Buffer>) {
      const end = chunk.lastIndexOf(10) + 1;
      if (end === 0) {
        partial.push(chunk);
        continue;
      }
      const complete = Buffer.concat([...partial, chunk.subarray(0, end)]);
      for (const line of complete.toString("utf8").split("\n"))
        this.addLine(line, cursor, since);
      cursor.offset += complete.length;
      partial = [chunk.subarray(end)];
    }
  }

  private addLine(line: string, cursor: LogCursor, since: number): void {
    if (!line.includes('"input_tokens"')) return;
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof step.input_tokens !== "number") return;
    if (typeof step.model === "string") cursor.model = step.model;
    const at = Date.parse(String(step.created_at));
    if (!cursor.model || !(at >= since)) return;
    const input = count(step.input_tokens);
    const cached = count(step.cache_read_tokens);
    const output = count(step.output_tokens);
    this.steps.set([at, cursor.model, input, cached, output].join("|"), {
      at,
      model: cursor.model,
      cost: input + CACHED_INPUT_WEIGHT * cached + OUTPUT_WEIGHT * output,
    });
  }
}

const durationMs = (window: ProviderSubscriptionUsageWindow) =>
  (window.windowDurationMinutes ?? 0) * MINUTE_MS;

/** Percent of `window` per unit of cost, when it has moved enough to tell. */
function measuredRate(
  window: ProviderSubscriptionUsageWindow | undefined,
  minPercent: number,
  steps: readonly Step[],
  readAt: number,
): number | undefined {
  const reset = Date.parse(window?.resetsAt ?? "");
  if (!window || window.usedPercent < minPercent || !(reset > readAt)) return;
  const start = reset - durationMs(window);
  const used = steps.filter(({ at }) => at >= start && at < readAt);
  const cost = used.reduce((sum, step) => sum + step.cost, 0);
  return used.length >= MIN_STEPS && cost > 0
    ? window.usedPercent / cost
    : undefined;
}

/** Cost in the window now open, each starting at the first use after the last. */
function costInOpenWindow(
  steps: readonly Step[],
  from: number,
  duration: number,
  now: number,
): number {
  let start = from;
  let cost = 0;
  let open = false;
  for (const step of steps) {
    if (step.at < from) continue;
    if (!open || step.at >= start + duration) {
      start = step.at;
      cost = 0;
      open = true;
    }
    cost += step.cost;
  }
  return open && start + duration > now ? cost : 0;
}

export class AntigravityUsageEstimator {
  /** A new week starts unmeasurable, so the last measured rates stand in. */
  private readonly rates = new Map<string, number>();

  constructor(private readonly ledger: Pick<AntigravityTokenLedger, "read">) {}

  /** Starts the log sweep early, without waiting for it. */
  prepare(): void {
    void this.ledger.read(0);
  }

  /**
   * `observed` brought up to `now`. A window with no known rate stays as read,
   * or is dropped once it has reset.
   */
  async estimate(
    observed: ProviderSubscriptionUsage,
    now = Date.now(),
  ): Promise<ProviderSubscriptionUsage> {
    const all = await this.ledger.read();
    const readAt = Date.parse(observed.fetchedAt);
    if (!all)
      return {
        ...observed,
        windows: observed.windows.filter(({ resetsAt }) => {
          const reset = Date.parse(resetsAt ?? "");
          return !(reset <= now);
        }),
      };
    const windows = new Map(observed.windows.map((w) => [w.id, w]));
    const estimated: ProviderSubscriptionUsageWindow[] = [];
    for (const family of ANTIGRAVITY_QUOTA_FAMILIES) {
      const steps = all
        .filter(({ model }) => family.model.test(model))
        .sort((a, b) => a.at - b.at);
      const weekly = windows.get(`antigravity:${family.bucket}-weekly`);
      const fiveHour = windows.get(`antigravity:${family.bucket}-5h`);
      const weeklyRate = measuredRate(
        weekly,
        MIN_WEEKLY_PERCENT,
        steps,
        readAt,
      );
      const fiveHourRate =
        measuredRate(fiveHour, MIN_FIVE_HOUR_PERCENT, steps, readAt) ??
        (weeklyRate && weeklyRate * FIVE_HOUR_PER_WEEKLY);
      for (const [window, measured] of [
        [fiveHour, fiveHourRate],
        [weekly, weeklyRate],
      ] as const) {
        if (!window) continue;
        if (measured) this.rates.set(window.id, measured);
        const next = this.advance(window, steps, readAt, now);
        if (next) estimated.push(next);
      }
    }
    return { ...observed, windows: estimated };
  }

  private advance(
    window: ProviderSubscriptionUsageWindow,
    steps: readonly Step[],
    readAt: number,
    now: number,
  ): ProviderSubscriptionUsageWindow | null {
    const rate = this.rates.get(window.id);
    const reset = Date.parse(window.resetsAt ?? "");
    if (reset > now || (!(reset > 0) && window.usedPercent > 0)) {
      const cost = steps.reduce(
        (sum, step) => (step.at >= readAt ? sum + step.cost : sum),
        0,
      );
      if (!rate || cost === 0) return window;
      const usedPercent = Math.min(100, window.usedPercent + rate * cost);
      return { ...window, usedPercent, estimated: true };
    }
    // The window has reset, or had not started when it was read. When the
    // next one resets is `agy`'s to say, so no reset time is given.
    const cost = costInOpenWindow(
      steps,
      reset > 0 ? reset : readAt,
      durationMs(window),
      now,
    );
    if (!(reset > 0) && cost === 0) return window;
    if (!rate && cost > 0) return reset > 0 ? null : window;
    const { resetsAt: _past, ...rest } = window;
    return {
      ...rest,
      usedPercent: Math.min(100, (rate ?? 0) * cost),
      estimated: true,
    };
  }
}
