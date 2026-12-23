import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderSubscriptionUsage } from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AntigravityTokenLedger,
  AntigravityUsageEstimator,
} from "../../../src/sdk/providers/antigravity-usage-estimate.js";
import type { AgentProvider } from "../../../src/sdk/providers/types.js";
import { readProviderSubscriptionUsage } from "../../../src/services/provider-subscription-usage-reader.js";

const HOUR = 3_600_000;
const readAt = Math.floor(Date.now() / 1000) * 1000 - 2 * HOUR;
const iso = (at: number) => new Date(at).toISOString();

let brain: string;
beforeEach(async () => {
  brain = await mkdtemp(join(tmpdir(), "ya-test-agy-brain-"));
});
afterEach(() => rm(brain, { recursive: true, force: true }));

/** `input + 0.1 * cached + 6 * output` is 1000 for each step. */
const step = (at: number, model = "gemini-4-neon") =>
  `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    created_at: iso(at),
    model,
    input_tokens: 300,
    cache_read_tokens: 1000,
    output_tokens: 100,
  })}\n`;

async function log(id: string, text: string) {
  const directory = join(brain, id, ".system_generated/logs");
  await mkdir(directory, { recursive: true });
  await appendFile(join(directory, "transcript_full.jsonl"), text);
}

const reading = (
  weekly: number,
  fiveHour: number,
  fiveHourReset = readAt + 4 * HOUR,
): ProviderSubscriptionUsage => ({
  provider: "antigravity",
  fetchedAt: iso(readAt),
  windows: [
    {
      id: "antigravity:gemini-5h",
      usedPercent: fiveHour,
      windowDurationMinutes: 300,
      resetsAt: iso(fiveHourReset),
      scope: { type: "models", modelIds: ["gemini-4-neon"] },
    },
    {
      id: "antigravity:gemini-weekly",
      usedPercent: weekly,
      windowDurationMinutes: 10_080,
      resetsAt: iso(readAt + 72 * HOUR),
      scope: { type: "models", modelIds: ["gemini-4-neon"] },
    },
  ],
});

/** Twenty steps a day before the reading: 20 cost units of 1000. */
const history = Array.from({ length: 20 }, (_, i) =>
  step(readAt - 24 * HOUR + i * 1000),
).join("");

const estimator = () =>
  new AntigravityUsageEstimator(new AntigravityTokenLedger(() => brain));
const shown = (usage: ProviderSubscriptionUsage) =>
  usage.windows.map((w) => [
    w.id.replace("antigravity:gemini-", ""),
    Math.round(w.usedPercent * 100) / 100,
    !!w.estimated,
    !!w.resetsAt,
  ]);

it("adds appended steps once, at the rate the week so far shows", async () => {
  await log("a", history);
  const subject = estimator();
  const observed = reading(10, 1);
  expect(await subject.estimate(observed)).toEqual(observed);

  // Two steps, one also copied into a fork, another quota's, and a line that
  // `agy` is still writing.
  const next = step(readAt + 60_000);
  await log("a", next + step(readAt + 61_000) + next.slice(0, 40));
  await log("fork", next + step(readAt + 62_000, "claude-opus-5-5"));
  expect(shown(await subject.estimate(observed))).toEqual([
    ["5h", 5, true, true],
    ["weekly", 11, true, true],
  ]);
  await log("a", `${next.slice(40)}${step(readAt + 63_000)}`);
  expect(shown(await subject.estimate(observed))[1]).toEqual([
    "weekly",
    11.5,
    true,
    true,
  ]);
});

it("restarts a window that has reset since the reading", async () => {
  const reset = readAt + HOUR;
  await log("a", history + step(readAt + 60_000) + step(reset + 60_000));
  const observed = reading(10, 60, reset);
  expect(shown(await estimator().estimate(observed))).toEqual([
    ["5h", 2, true, false],
    ["weekly", 11, true, true],
  ]);
});

it("does not invent usage it cannot price", async () => {
  await log("a", step(readAt - HOUR) + step(readAt + 60_000));
  const observed = reading(10, 1);
  expect(await estimator().estimate(observed)).toEqual(observed);
  await log("a", step(readAt + HOUR + 60_000));
  const reset = reading(10, 1, readAt + HOUR);
  expect(shown(await estimator().estimate(reset))).toEqual([
    ["weekly", 10, false, true],
  ]);
  await rm(brain, { recursive: true });
  expect(shown(await estimator().estimate(reset))).toEqual([
    ["weekly", 10, false, true],
  ]);
});

it("answers from the estimate while a due read runs, and reads rarely", async () => {
  vi.useFakeTimers();
  try {
    const usage = () => ({ ...reading(10, 1), fetchedAt: iso(Date.now()) });
    let finish: (value: ProviderSubscriptionUsage | null) => void = () => {};
    const read = vi
      .fn<() => Promise<ProviderSubscriptionUsage | null>>()
      .mockResolvedValueOnce(usage())
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const provider = {
      name: "antigravity",
      getSubscriptionUsage: read,
      estimateSubscriptionUsage: async (o: ProviderSubscriptionUsage) => ({
        ...o,
        accountLabel: "estimate",
      }),
    } as unknown as AgentProvider;
    const view = () =>
      readProviderSubscriptionUsage(provider, { loadModels: async () => [] });

    await view();
    vi.advanceTimersByTime(59 * 60_000);
    expect((await view())?.accountLabel).toBe("estimate");
    expect(read).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2 * 60_000);
    // Neither view waits for the read that the first of them starts.
    expect((await view())?.accountLabel).toBe("estimate");
    expect((await view())?.accountLabel).toBe("estimate");
    expect(read).toHaveBeenCalledTimes(2);

    finish(null);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect((await view())?.accountLabel).toBe("estimate");
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await view();
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
