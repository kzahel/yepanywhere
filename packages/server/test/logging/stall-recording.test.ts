import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

function blockEventLoopForTest(durationMs = 180) {
  const until = performance.now() + durationMs;
  while (performance.now() < until) {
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
        counts.started += 1;
        await inner.start();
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

describe("stall recording real V8 inspector integration", () => {
  it("classifies real blocks accurately on Node regardless of 100 ms timer phase", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
    const stop = await startStallRecording({
      dataDir,
      mode: "off",
      windowMs: 30_000,
      checkIntervalMs: 100,
      warnThresholdMs: 80,
      thresholdMs: 200,
      warnCooldownMs: 0,
    });
    try {
      // Let Node's 10 ms ELDHistogram establish a warm baseline.
      await delay(30);

      // A 150 ms block stays moderate (< 200 ms), never high.
      await delay(5);
      blockEventLoopForTest(150);
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_event_loop_stall",
            severity: "moderate",
          }),
          expect.any(String),
        );
      });
      expect(
        logger.warn.mock.calls.filter(
          ([record]) =>
            record.event === "server_event_loop_stall" &&
            record.severity === "high",
        ),
      ).toHaveLength(0);

      // A 230 ms block classifies as high (>= 200 ms) across early, mid, and
      // late 100 ms timer phases (where raw timer lateness would undercount
      // to ~135 ms and misclassify as moderate).
      for (const [index, phaseMs] of [5, 50, 95].entries()) {
        await delay(phaseMs);
        blockEventLoopForTest(230);
        await vi.waitFor(() => {
          expect(
            logger.warn.mock.calls.filter(
              ([record]) =>
                record.event === "server_event_loop_stall" &&
                record.severity === "high",
            ),
          ).toHaveLength(index + 1);
        });
      }
    } finally {
      await stop();
      await rm(dataDir, { recursive: true });
    }
  });

  it("lazy mode arms on first high stall, atomically writes follow-up stack cpuprofile, and disarms", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
    const observed = createObservedRealProfilerFactory();
    const stop = await startStallRecording({
      dataDir,
      mode: "lazy",
      windowMs: 120,
      checkIntervalMs: 20,
      warnThresholdMs: 40,
      thresholdMs: 90,
      lazyArmDurationMs: 5_000,
      samplingIntervalUs: 1_000,
      createProfilerSession: observed.createProfilerSession,
    });
    try {
      expect(observed.counts.started).toBe(0);

      // First stall warns and arms lazy profiling; no .cpuprofile yet.
      await delay(25);
      blockEventLoopForTest(150);
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_event_loop_stall",
            severity: "high",
            profileMode: "lazy",
            profilerArmed: false,
            lazyProfilerArming: true,
          }),
          expect.any(String),
        );
        expect(observed.counts.started).toBe(1);
      });
      expect(await readdir(dataDir)).toEqual([]);

      // Follow-up stall captures a real V8 .cpuprofile and disarms back to watch mode.
      await delay(30);
      await new Promise<void>((resolve) => {
        setImmediate(function lazyFollowUpStallFixture() {
          blockEventLoopForTest(160);
          resolve();
        });
      });

      // Wait for server_stall_profile (logged strictly after atomic rename) before parsing.
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_stall_profile",
            fileName: "event-loop-stall-0.cpuprofile",
          }),
          expect.any(String),
        );
        expect(observed.counts.disconnected).toBe(1);
      });

      const directory = join(dataDir, "logs", "stalls");
      const profile = JSON.parse(
        await readFile(
          join(directory, "event-loop-stall-0.cpuprofile"),
          "utf8",
        ),
      );
      expect(profile.yepStall.loopDelayMaxMs).toBeGreaterThanOrEqual(90);
      expect(JSON.stringify(profile.nodes)).toContain(
        "lazyFollowUpStallFixture",
      );
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(dataDir);

      // Once disarmed, healthy windows do not restart or rotate the profiler.
      const startedAfterCapture = observed.counts.started;
      const stoppedAfterCapture = observed.counts.stopped;
      await delay(180);
      expect(observed.counts.started).toBe(startedAfterCapture);
      expect(observed.counts.stopped).toBe(stoppedAfterCapture);
    } finally {
      await stop();
      await rm(dataDir, { recursive: true });
    }
  });

  it("always mode caps retained profiles at three files across repeated stalls", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      windowMs: 100,
      checkIntervalMs: 25,
      thresholdMs: 50,
    });
    try {
      for (let capture = 1; capture <= 4; capture += 1) {
        await delay(30);
        blockEventLoopForTest(120);
        await vi.waitFor(() => {
          expect(
            logger.warn.mock.calls.filter(
              ([record]) => record.event === "server_stall_profile",
            ),
          ).toHaveLength(capture);
        });
      }
      await stop();
      expect((await readdir(join(dataDir, "logs", "stalls"))).sort()).toEqual([
        "event-loop-stall-0.cpuprofile",
        "event-loop-stall-1.cpuprofile",
        "event-loop-stall-2.cpuprofile",
      ]);
    } finally {
      await stop();
      await rm(dataDir, { recursive: true });
    }
  });

  it("always mode logs and skips a profile above the byte ceiling", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      windowMs: 100,
      checkIntervalMs: 25,
      thresholdMs: 50,
      maxProfileBytes: 1,
    });
    try {
      await delay(30);
      blockEventLoopForTest(120);
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ event: "server_stall_profile_too_large" }),
          expect.any(String),
        );
      });
      expect(await readdir(dataDir)).toEqual([]);
    } finally {
      await stop();
      await rm(dataDir, { recursive: true });
    }
  });

  it("always mode retains a first-stall blocking stack and stops writing after shutdown", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ya-stall-recording-"));
    const stop = await startStallRecording({
      dataDir,
      mode: "always",
      windowMs: 100,
      checkIntervalMs: 25,
      thresholdMs: 50,
      samplingIntervalUs: 1_000,
    });
    try {
      await delay(30);
      await new Promise<void>((resolve) => {
        setImmediate(function recordedStallFixture() {
          blockEventLoopForTest(140);
          resolve();
        });
      });
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_stall_profile",
            fileName: "event-loop-stall-0.cpuprofile",
          }),
          expect.any(String),
        );
      });
      await stop();
      const directory = join(dataDir, "logs", "stalls");
      const atShutdown = await readdir(directory);
      const contents = await readFile(
        join(directory, "event-loop-stall-0.cpuprofile"),
        "utf8",
      );
      const profile = JSON.parse(contents);
      expect(profile.yepStall.loopDelayMaxMs).toBeGreaterThanOrEqual(50);
      expect(JSON.stringify(profile.nodes)).toContain("recordedStallFixture");
      blockEventLoopForTest(120);
      await delay(120);
      expect(await readdir(directory)).toEqual(atShutdown);
    } finally {
      await stop();
      await rm(dataDir, { recursive: true });
    }
  });
});
