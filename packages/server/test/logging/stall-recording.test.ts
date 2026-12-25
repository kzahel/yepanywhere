import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STALL_LAZY_ARM_DURATION_MS,
  STALL_PROFILE_THRESHOLD_MS,
  STALL_WARN_THRESHOLD_MS,
  STALL_WINDOW_MS,
  type StallProfilerSession,
  type StallRecordingClock,
  boundedErrorMetadata,
  createNodeProfilerSession,
  explicitStallProfileMode,
  stallProfileMode,
  startStallRecording,
} from "../../src/logging/stall-recording.js";

const logger = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../src/logging/logger.js", () => ({ getLogger: () => logger }));
beforeEach(() => logger.warn.mockClear());

/**
 * Block for at least `durationMs`, and for enough CPU time that the sampling
 * profiler sees the stack even when a loaded host deschedules this process.
 */
function blockEventLoopForTest(durationMs: number) {
  const until = performance.now() + durationMs;
  const startedCpu = process.cpuUsage();
  while (
    performance.now() < until ||
    process.cpuUsage(startedCpu).user < 20_000
  ) {
    // Deliberately block only this test worker, never the shared YA server.
  }
}

function createControlledHarness(initialMonoMs = 10_000) {
  let monoMs = initialMonoMs;
  let wallMs = 1_750_000_000_000;
  let tickCallback: (() => void) | null = null;
  let cleared = false;

  const clock: StallRecordingClock = {
    monotonicMs: () => monoMs,
    wallMs: () => wallMs,
  };

  const scheduleInterval = (callback: () => void, _intervalMs: number) => {
    tickCallback = callback;
    return () => {
      cleared = true;
      tickCallback = null;
    };
  };

  const advanceAndTick = (deltaMonoMs: number, deltaWallMs = deltaMonoMs) => {
    monoMs += deltaMonoMs;
    wallMs += deltaWallMs;
    tickCallback?.();
  };

  const setWallMs = (nextWallMs: number) => {
    wallMs = nextWallMs;
  };

  const advanceMono = (deltaMonoMs: number) => {
    monoMs += deltaMonoMs;
  };

  const advanceHealthy = (totalMs: number, stepMs = 100) => {
    let remaining = totalMs;
    while (remaining > 0) {
      const step = Math.min(stepMs, remaining);
      advanceAndTick(step);
      remaining -= step;
    }
  };

  return {
    clock,
    scheduleInterval,
    advanceAndTick,
    advanceHealthy,
    setWallMs,
    advanceMono,
    isCleared: () => cleared,
  };
}

function createFakeProfilerFactory(options?: {
  onStop?: () => Promise<void> | void;
  failEnableWith?: unknown;
  profilePayload?: unknown;
}) {
  const counts = {
    created: 0,
    started: 0,
    stopped: 0,
    disconnected: 0,
  };
  const createProfilerSession = async (): Promise<StallProfilerSession> => {
    counts.created += 1;
    return {
      connect: () => {},
      disconnect: () => {
        counts.disconnected += 1;
      },
      enable: async () => {
        if (options?.failEnableWith !== undefined) {
          throw options.failEnableWith;
        }
      },
      setSamplingInterval: async () => {},
      start: async () => {
        counts.started += 1;
      },
      stop: async () => {
        counts.stopped += 1;
        await options?.onStop?.();
        return options?.profilePayload ?? { nodes: [], samples: [] };
      },
    };
  };
  return { counts, createProfilerSession };
}

function createObservedRealProfilerFactory() {
  const counts = {
    created: 0,
    started: 0,
    stopped: 0,
    disconnected: 0,
  };
  const createProfilerSession = async (): Promise<StallProfilerSession> => {
    counts.created += 1;
    const inner = await createNodeProfilerSession();
    return {
      connect: () => inner.connect(),
      disconnect: () => {
        counts.disconnected += 1;
        inner.disconnect();
      },
      enable: () => inner.enable(),
      setSamplingInterval: (intervalUs) =>
        inner.setSamplingInterval(intervalUs),
      start: async () => {
        await inner.start();
        counts.started += 1;
      },
      stop: async () => {
        counts.stopped += 1;
        return inner.stop();
      },
    };
  };
  return { counts, createProfilerSession };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("stall profile mode parsing and error bounds", () => {
  it("defaults to lazy and accepts explicit lazy, always, and off", () => {
    expect(explicitStallProfileMode(undefined)).toBeUndefined();
    expect(explicitStallProfileMode("")).toBeUndefined();
    expect(explicitStallProfileMode("   ")).toBeUndefined();
    expect(stallProfileMode(undefined)).toBe("lazy");
    expect(stallProfileMode("")).toBe("lazy");
    expect(stallProfileMode("lazy")).toBe("lazy");
    expect(stallProfileMode("ALWAYS")).toBe("always");
    expect(stallProfileMode(" off ")).toBe("off");
  });

  it("rejects unknown stall profile modes", () => {
    expect(() => stallProfileMode("continuous")).toThrow(
      /YEP_STALL_PROFILE_MODE must be one of: lazy, always, off/,
    );
  });

  it("exports the contracted default thresholds and windows", () => {
    expect(STALL_WARN_THRESHOLD_MS).toBe(250);
    expect(STALL_PROFILE_THRESHOLD_MS).toBe(1_000);
    expect(STALL_WINDOW_MS).toBe(30_000);
    expect(STALL_LAZY_ARM_DURATION_MS).toBe(300_000);
  });

  it("extracts bounded safe error codes and rejects arbitrary path-bearing code/name strings", () => {
    const err = Object.assign(
      new Error("EACCES: permission denied, open '/secret/user/path.tmp'"),
      { code: "EACCES", path: "/secret/user/path.tmp" },
    );
    const meta = boundedErrorMetadata(err);
    expect(meta).toEqual({ errorCode: "EACCES", errorName: "Error" });
    expect(JSON.stringify(meta)).not.toContain("/secret/user");

    const pathCodeErr = Object.assign(new Error("boom"), {
      code: "/private/home/alice/file.cpuprofile",
      name: "Error /private/home/alice",
    });
    const sanitized = boundedErrorMetadata(pathCodeErr);
    expect(sanitized).toEqual({ errorCode: "UNKNOWN" });
    expect(JSON.stringify(sanitized)).not.toContain("/private/home");
  });
});

describe("stall recording deterministic state machine", () => {
  it("unarmed lazy mode never starts V8 Profiler across healthy 30 s windows", async () => {
    const harness = createControlledHarness();
    const fake = createFakeProfilerFactory();
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
    });

    // Simulate 2 minutes of healthy 100 ms ticks (4 x 30 s windows).
    for (let i = 0; i < 1200; i += 1) {
      harness.advanceAndTick(100);
    }
    await flushMicrotasks();

    expect(fake.counts).toEqual({
      created: 0,
      started: 0,
      stopped: 0,
      disconnected: 0,
    });
    expect(logger.warn).not.toHaveBeenCalled();

    await stop();
    expect(harness.isCleared()).toBe(true);
  });

  it("classifies exact 249 / 250 / 999 / 1000 ms boundaries without overcounting", async () => {
    const harness = createControlledHarness();
    const fake = createFakeProfilerFactory();
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      mode: "lazy",
      warnCooldownMs: 0,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
    });

    // 249 ms excess delay (elapsed 349 ms with 100 ms checkIntervalMs) -> healthy.
    harness.advanceAndTick(349);
    expect(logger.warn).not.toHaveBeenCalled();

    // 250 ms excess delay -> moderate warn, does not arm profiler.
    harness.advanceAndTick(350);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "moderate",
        loopDelayMaxMs: 250,
        profilerArmed: false,
      }),
      expect.any(String),
    );

    // 999 ms excess delay -> still moderate, never arms profiler.
    harness.advanceAndTick(1_099);
    await flushMicrotasks();
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "moderate",
        loopDelayMaxMs: 999,
        profilerArmed: false,
      }),
      expect.any(String),
    );
    expect(fake.counts.created).toBe(0);

    // 1000 ms excess delay -> high warn and arms profiler.
    harness.advanceAndTick(1_100);
    await flushMicrotasks();
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "high",
        loopDelayMaxMs: 1_000,
        profilerArmed: false,
        lazyProfilerArming: true,
      }),
      expect.any(String),
    );
    expect(fake.counts.started).toBe(1);

    await stop();
  });

  it("enforces monotonic moderate-stall cooldown even across backward wall-clock jumps", async () => {
    const harness = createControlledHarness();
    const fake = createFakeProfilerFactory();
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      mode: "lazy",
      warnCooldownMs: 10_000,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
    });

    // First moderate stall emits immediately.
    harness.advanceAndTick(400); // 300 ms delay
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Second moderate stall 4 s later is suppressed even after a backward wall-clock jump.
    harness.setWallMs(harness.clock.wallMs() - 60_000);
    harness.advanceHealthy(3_600);
    harness.advanceAndTick(400); // 300 ms delay at +4,000 ms
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Still inside 10 s monotonic window at +9,900 ms.
    harness.advanceHealthy(5_500);
    harness.advanceAndTick(400); // 300 ms delay at +9,900 ms
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Past 10 s monotonic cooldown at +10,300 ms -> emits with suppressedCount: 2.
    harness.advanceAndTick(400); // 300 ms delay
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "moderate",
        suppressedCount: 2,
      }),
      expect.any(String),
    );
    expect(fake.counts.created).toBe(0);

    await stop();
  });

  it("disarms lazy profiling on monotonic expiry despite backward wall-clock jumps and never rearms on slow Profiler.stop()", async () => {
    const harness = createControlledHarness();
    const fake = createFakeProfilerFactory({
      onStop: () => {
        // Simulate a 1,500 ms synchronous stall inside V8 Profiler.stop().
        harness.advanceMono(1_500);
      },
    });
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      mode: "lazy",
      lazyArmDurationMs: 300_000,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
    });

    // Trigger first >= 1,000 ms stall to arm lazy profiling.
    harness.advanceAndTick(1_200);
    await flushMicrotasks();
    expect(fake.counts).toEqual({
      created: 1,
      started: 1,
      stopped: 0,
      disconnected: 0,
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Jump wall clock backward by 1 hour while monotonic time reaches the 5-min deadline.
    harness.setWallMs(harness.clock.wallMs() - 3_600_000);
    for (let windowIndex = 0; windowIndex < 10; windowIndex += 1) {
      harness.advanceHealthy(30_000);
      await flushMicrotasks();
    }
    harness.advanceAndTick(100);
    await flushMicrotasks();

    // Profiler disarmed cleanly at expiry; its 1,500 ms stop() did not trigger a
    // fresh high stall or rearm the profiler on subsequent ticks.
    expect(fake.counts.stopped).toBeGreaterThanOrEqual(1);
    expect(fake.counts.disconnected).toBe(1);
    const createdAtDisarm = fake.counts.created;
    const startedAtDisarm = fake.counts.started;
    const warnCountAtDisarm = logger.warn.mock.calls.length;

    harness.advanceAndTick(100);
    harness.advanceAndTick(100);
    await flushMicrotasks();

    expect(fake.counts.created).toBe(createdAtDisarm);
    expect(fake.counts.started).toBe(startedAtDisarm);
    expect(logger.warn).toHaveBeenCalledTimes(warnCountAtDisarm);

    await stop();
  });

  it("records one profile across an armed lazy period and keeps only its last window", async () => {
    const harness = createControlledHarness();
    // Samples 1 s apart over the 71.2 s recording; node 3 only before 40 s.
    const at = Array.from({ length: 71 }, (_, second) => second);
    const fake = createFakeProfilerFactory({
      profilePayload: {
        nodes: [
          { id: 1, children: [2, 3], hitCount: 0 },
          { id: 2, hitCount: 31, positionTicks: [] },
          { id: 3, hitCount: 40 },
        ],
        startTime: 0,
        endTime: 71_200_000,
        samples: at.map((second) => (second < 40 ? 3 : 2)),
        timeDeltas: at.map((second) => (second === 0 ? 0 : 1_000_000)),
      },
    });
    const written: string[] = [];
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      mode: "lazy",
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
      writeProfileFile: async (_directory, _fileName, contents) => {
        written.push(contents);
      },
    });
    harness.advanceAndTick(1_200);
    await flushMicrotasks();
    harness.advanceHealthy(70_000);
    await flushMicrotasks();
    // Two 30 s windows passed; neither restarted the profiler.
    expect(fake.counts).toMatchObject({ started: 1, stopped: 0 });
    harness.advanceAndTick(1_200);
    await flushMicrotasks();
    expect(fake.counts).toMatchObject({ started: 1, stopped: 1 });

    const profile = JSON.parse(written[0]!);
    // The current window began at 60 s, so it keeps 11.2 s of samples.
    expect(profile.samples).toEqual(Array(11).fill(2));
    expect(profile.timeDeltas).toHaveLength(11);
    expect(profile.startTime).toBe(59_000_000);
    expect(profile.nodes).toEqual([
      { id: 1, children: [2], hitCount: 0 },
      { id: 2, hitCount: 11 },
    ]);
    const { startedAt, endedAt } = profile.yepStall;
    expect(Date.parse(endedAt) - Date.parse(startedAt)).toBe(11_200);
    await stop();
  });

  it("disarms without writing a profile when a high stall arrives on the first tick past armedUntil", async () => {
    const harness = createControlledHarness();
    const fake = createFakeProfilerFactory();
    const writeProfileFile = vi.fn(async () => {});
    const stop = await startStallRecording({
      dataDir: "/unused/data-dir",
      mode: "lazy",
      lazyArmDurationMs: 10_000,
      windowMs: 30_000,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
      writeProfileFile,
    });

    // First >= 1,000 ms stall arms lazy profiling until mono + 10,000 ms.
    harness.advanceAndTick(1_200);
    await flushMicrotasks();
    expect(fake.counts.started).toBe(1);

    // Advance 9,500 ms cleanly, then deliver a 1,200 ms stall that lands past the 10,000 ms deadline.
    harness.advanceHealthy(9_500);
    harness.advanceAndTick(1_300); // 1,200 ms stall at +10,800 ms (> 10,000 ms)
    await flushMicrotasks();

    // Must warn about the stall, disarm immediately, and NOT write a .cpuprofile.
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "high",
      }),
      expect.any(String),
    );
    expect(fake.counts.disconnected).toBe(1);
    expect(writeProfileFile).not.toHaveBeenCalled();

    await stop();
  });

  it("keeps lightweight warnings active when initial always-mode V8 setup fails and never leaks raw paths", async () => {
    const harness = createControlledHarness();
    const secretDir = "/private/user/data-dir";
    const fake = createFakeProfilerFactory({
      failEnableWith: Object.assign(
        new Error(`inspector failed in ${secretDir}`),
        { code: "ERR_INSPECTOR_CLOSED" },
      ),
    });

    const stop = await startStallRecording({
      dataDir: secretDir,
      mode: "always",
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_stall_recording_failed",
        errorCode: "ERR_INSPECTOR_CLOSED",
      }),
      expect.any(String),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secretDir);

    // Lightweight warnings still work even though V8 profiling failed at startup.
    harness.advanceAndTick(1_200);
    expect(logger.warn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "high",
        profilerArmed: false,
      }),
      expect.any(String),
    );

    await stop();
  });

  it("never logs raw filesystem paths when writing a profile succeeds or fails", async () => {
    const harness = createControlledHarness();
    const secretDir = "/private/home/alice/.yep-anywhere";
    const fake = createFakeProfilerFactory();
    const written: Array<{
      directory: string;
      fileName: string;
      contents: string;
    }> = [];
    let shouldFailWrite = false;

    const stop = await startStallRecording({
      dataDir: secretDir,
      mode: "always",
      windowMs: 100,
      checkIntervalMs: 50,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: fake.createProfilerSession,
      writeProfileFile: async (directory, fileName, contents) => {
        if (shouldFailWrite) {
          throw Object.assign(
            new Error(
              `EACCES: permission denied, open '${directory}/${fileName}'`,
            ),
            { code: "EACCES", path: `${directory}/${fileName}` },
          );
        }
        written.push({ directory, fileName, contents });
      },
    });

    // Successful capture logs slot filename only, never dataDir.
    harness.advanceAndTick(1_150);
    await flushMicrotasks();
    expect(written).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_stall_profile",
        fileName: "event-loop-stall-0.cpuprofile",
        slot: 0,
      }),
      expect.stringContaining("event-loop-stall-0.cpuprofile"),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secretDir);

    // Failed write logs bounded errorCode only, never dataDir or raw fs error path.
    shouldFailWrite = true;
    harness.advanceHealthy(100, 50);
    await flushMicrotasks();
    harness.advanceAndTick(1_150);
    await flushMicrotasks();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_stall_recording_failed",
        errorCode: "EACCES",
      }),
      expect.any(String),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secretDir);

    await stop();
  });

  it("off mode and Bun runtime emit warnings without ever starting V8 Profiler", async () => {
    for (const scenario of [
      { mode: "off" as const, isBun: false, expectedRuntime: "node" },
      { mode: "always" as const, isBun: true, expectedRuntime: "bun" },
      { mode: "lazy" as const, isBun: true, expectedRuntime: "bun" },
    ]) {
      logger.warn.mockClear();
      const harness = createControlledHarness();
      const fake = createFakeProfilerFactory();
      const stop = await startStallRecording({
        dataDir: "/unused/data-dir",
        mode: scenario.mode,
        isBun: scenario.isBun,
        clock: harness.clock,
        scheduleInterval: harness.scheduleInterval,
        createProfilerSession: fake.createProfilerSession,
      });

      harness.advanceAndTick(1_200);
      await flushMicrotasks();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "server_event_loop_stall",
          severity: "high",
          profileMode: scenario.mode,
          runtime: scenario.expectedRuntime,
          profilerArmed: false,
        }),
        expect.any(String),
      );
      expect(fake.counts.created).toBe(0);

      await stop();
    }
  });
});

/** Polls quickly, and tolerates a slow host within the 5 s test timeout. */
const EVENTUALLY = { timeout: 4_000, interval: 5 };

function warnings(event: string): Array<Record<string, unknown>> {
  return logger.warn.mock.calls
    .map(([record]) => record)
    .filter((record) => record.event === event);
}

/**
 * A loaded host can pause this process at any point, so no test here may
 * assume that an unblocked stretch of real time contains no stall. Tests that
 * count captures drive the watcher's clock and ticks and keep the inspector,
 * stacks and files real. Tests that keep the real clock assert only what a
 * longer pause cannot change.
 */
describe("stall recording real V8 inspector integration", () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
  });
  afterEach(() => rm(dataDir, { recursive: true }));

  it("measures real blocks accurately on Node regardless of 100 ms timer phase", async () => {
    for (const { severity, thresholdMs, blockMs, phasesMs } of [
      // No host pause reaches this threshold, so 150 ms must stay moderate.
      {
        severity: "moderate",
        thresholdMs: 60_000,
        blockMs: 150,
        phasesMs: [5],
      },
      // Raw timer lateness would undercount an early-phase block to ~135 ms
      // and misclassify it as moderate.
      {
        severity: "high",
        thresholdMs: 200,
        blockMs: 230,
        phasesMs: [5, 50, 95],
      },
    ]) {
      const histogram = monitorEventLoopDelay({ resolution: 10 });
      let tick = () => {};
      const stop = await startStallRecording({
        dataDir,
        mode: "off",
        checkIntervalMs: 100,
        warnThresholdMs: 80,
        thresholdMs,
        warnCooldownMs: 0,
        createDelayHistogram: () => histogram,
        // Ticking by hand sets the exact phase of each block.
        scheduleInterval: (callback) => {
          tick = callback;
          return () => {};
        },
      });
      try {
        for (const phaseMs of phasesMs) {
          const startedAt = performance.now();
          // Start from a warm histogram holding no host pause, which would
          // otherwise be the stall that the next tick reports and resets.
          do {
            histogram.reset();
            while (histogram.count === 0) await delay(5);
            tick();
            await delay(phaseMs);
          } while (histogram.count === 0 || histogram.max / 1e6 >= 80);
          logger.warn.mockClear();

          blockEventLoopForTest(blockMs);
          await vi.waitFor(() => {
            tick();
            expect(warnings("server_event_loop_stall")).toHaveLength(1);
          }, EVENTUALLY);
          const [stall] = warnings("server_event_loop_stall");
          expect(stall?.loopDelayMaxMs).toBeGreaterThanOrEqual(blockMs - 20);
          expect(stall?.loopDelayMaxMs).toBeLessThanOrEqual(
            performance.now() - startedAt,
          );
          expect(stall?.severity).toBe(severity);
        }
      } finally {
        await stop();
      }
    }
  });

  it("lazy mode arms on first high stall, atomically writes follow-up stack cpuprofile, and disarms", async () => {
    const harness = createControlledHarness();
    const observed = createObservedRealProfilerFactory();
    const stop = await startStallRecording({
      dataDir,
      mode: "lazy",
      samplingIntervalUs: 1_000,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
      createProfilerSession: observed.createProfilerSession,
    });
    try {
      harness.advanceHealthy(1_000);
      expect(observed.counts.created).toBe(0);

      // First stall warns and arms lazy profiling; no .cpuprofile yet.
      harness.advanceAndTick(1_200);
      expect(warnings("server_event_loop_stall")).toEqual([
        expect.objectContaining({
          severity: "high",
          profileMode: "lazy",
          profilerArmed: false,
          lazyProfilerArming: true,
        }),
      ]);
      await vi.waitFor(
        () => expect(observed.counts.started).toBe(1),
        EVENTUALLY,
      );
      harness.advanceHealthy(10_000);
      expect(await readdir(dataDir)).toEqual([]);

      // Follow-up stall captures a real V8 .cpuprofile and disarms back to watch mode.
      await new Promise<void>((resolve) => {
        setImmediate(function lazyFollowUpStallFixture() {
          blockEventLoopForTest(30);
          resolve();
        });
      });
      harness.advanceAndTick(1_200);

      // Wait for server_stall_profile (logged strictly after atomic rename) before parsing.
      await vi.waitFor(() => {
        expect(warnings("server_stall_profile")).toEqual([
          expect.objectContaining({
            fileName: "event-loop-stall-0.cpuprofile",
          }),
        ]);
      }, EVENTUALLY);
      const directory = join(dataDir, "logs", "stalls");
      expect(await readdir(directory)).toEqual([
        "event-loop-stall-0.cpuprofile",
      ]);
      const profile = JSON.parse(
        await readFile(
          join(directory, "event-loop-stall-0.cpuprofile"),
          "utf8",
        ),
      );
      expect(profile.yepStall.loopDelayMaxMs).toBe(1_100);
      expect(JSON.stringify(profile.nodes)).toContain(
        "lazyFollowUpStallFixture",
      );
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(dataDir);

      // Once disarmed, healthy windows do not restart or rotate the profiler.
      harness.advanceHealthy(2 * STALL_WINDOW_MS);
      await flushMicrotasks();
      expect(observed.counts).toEqual({
        created: 1,
        started: 1,
        stopped: 1,
        disconnected: 1,
      });
    } finally {
      await stop();
    }
  });

  it("always mode caps retained profiles at three files across repeated stalls", async () => {
    const harness = createControlledHarness();
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      windowMs: 1_000,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
    });
    try {
      for (let capture = 1; capture <= 4; capture += 1) {
        harness.advanceAndTick(1_200);
        await vi.waitFor(() => {
          expect(warnings("server_stall_profile")).toHaveLength(capture);
        }, EVENTUALLY);
      }
      expect(
        warnings("server_stall_profile").map((record) => record.slot),
      ).toEqual([0, 1, 2, 0]);
      await stop();
      expect((await readdir(join(dataDir, "logs", "stalls"))).sort()).toEqual([
        "event-loop-stall-0.cpuprofile",
        "event-loop-stall-1.cpuprofile",
        "event-loop-stall-2.cpuprofile",
      ]);
    } finally {
      await stop();
    }
  });

  it("always mode logs and skips a profile above the byte ceiling", async () => {
    const harness = createControlledHarness();
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      maxProfileBytes: 1,
      clock: harness.clock,
      scheduleInterval: harness.scheduleInterval,
    });
    try {
      harness.advanceAndTick(1_200);
      await vi.waitFor(() => {
        expect(warnings("server_stall_profile_too_large")).toHaveLength(1);
      }, EVENTUALLY);
      expect(await readdir(dataDir)).toEqual([]);
    } finally {
      await stop();
    }
  });

  // The one case with nothing injected: real clock, interval, delay histogram,
  // inspector and files. A host pause may add a capture of its own, so this
  // looks for the fixture's stack in any retained profile.
  it("always mode retains a first-stall blocking stack and stops writing after shutdown", async () => {
    const directory = join(dataDir, "logs", "stalls");
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      windowMs: 500,
      checkIntervalMs: 25,
      thresholdMs: 100,
      samplingIntervalUs: 1_000,
    });
    try {
      await delay(30);
      await new Promise<void>((resolve) => {
        setImmediate(function recordedStallFixture() {
          blockEventLoopForTest(180);
          resolve();
        });
      });
      const profile = await vi.waitFor(async () => {
        for (const fileName of await readdir(directory)) {
          const contents = await readFile(join(directory, fileName), "utf8");
          if (contents.includes("recordedStallFixture"))
            return JSON.parse(contents);
        }
        throw new Error("No retained profile contains the blocking stack");
      }, EVENTUALLY);
      expect(profile.yepStall.loopDelayMaxMs).toBeGreaterThanOrEqual(100);
      await stop();

      const atShutdown = await readdir(directory);
      logger.warn.mockClear();
      blockEventLoopForTest(120);
      await delay(60);
      expect(await readdir(directory)).toEqual(atShutdown);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  });
});
