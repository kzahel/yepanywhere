import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type LoopDelayMonitor,
  type ResourceSample,
  resourceSampleIntervalMs,
  shouldWarnResourceSample,
  startResourceSampling,
} from "../../src/logging/resource-sample.js";
import type { StallRecordingClock } from "../../src/logging/stall-recording.js";

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../../src/logging/logger.js", () => ({ getLogger: () => logger }));
beforeEach(() => {
  logger.info.mockClear();
  logger.warn.mockClear();
});

function createControlledLoopMonitor(initial?: {
  count?: number;
  maxMs?: number;
  p99Ms?: number;
  meanMs?: number;
}) {
  let enabled = false;
  let count = initial?.count ?? 1;
  let maxMs = initial?.maxMs ?? 5;
  let p99Ms = initial?.p99Ms ?? 4;
  let meanMs = initial?.meanMs ?? 2;
  let resetCalls = 0;
  let disableCalls = 0;

  const monitor: LoopDelayMonitor = {
    enable: () => {
      enabled = true;
      return true;
    },
    disable: () => {
      enabled = false;
      disableCalls += 1;
      return true;
    },
    reset: () => {
      resetCalls += 1;
      count = 0;
      maxMs = 0;
      p99Ms = 0;
      meanMs = 0;
    },
    get count() {
      return count;
    },
    get max() {
      return maxMs * 1e6;
    },
    get mean() {
      return meanMs * 1e6;
    },
    percentile: () => p99Ms * 1e6,
  };

  return {
    monitor,
    setObservation: (obs: {
      count: number;
      maxMs: number;
      p99Ms: number;
      meanMs: number;
    }) => {
      count = obs.count;
      maxMs = obs.maxMs;
      p99Ms = obs.p99Ms;
      meanMs = obs.meanMs;
    },
    isEnabled: () => enabled,
    resetCalls: () => resetCalls,
    disableCalls: () => disableCalls,
  };
}

function createHealthyMemory() {
  return {
    getMemoryUsage: () => ({
      rss: 200 * 1024 * 1024,
      heapUsed: 100 * 1024 * 1024,
      heapTotal: 150 * 1024 * 1024,
      external: 10 * 1024 * 1024,
      arrayBuffers: 5 * 1024 * 1024,
    }),
    getHeapStats: () => ({ heap_size_limit: 1000 * 1024 * 1024 }),
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("resource sample interval", () => {
  it("defaults to one minute and accepts an explicit period", () => {
    expect(resourceSampleIntervalMs(undefined)).toBe(60_000);
    expect(resourceSampleIntervalMs("")).toBe(60_000);
    expect(resourceSampleIntervalMs("5")).toBe(5_000);
    expect(resourceSampleIntervalMs("0.5")).toBe(500);
  });

  it("treats zero as off and rejects unusable values", () => {
    expect(resourceSampleIntervalMs("0")).toBe(0);
    expect(() => resourceSampleIntervalMs("-1")).toThrow(
      /non-negative number of seconds/,
    );
    expect(() => resourceSampleIntervalMs("often")).toThrow(
      /non-negative number of seconds/,
    );
  });
});

describe("resource sample escalation thresholds", () => {
  it("escalates at loopDelayMaxMs >= 250, heapUsed / heapLimit >= 0.85, or dataDirStatMs >= 250", () => {
    const healthy = {
      loopDelayMaxMs: 249,
      heapUsedMb: 849,
      heapLimitMb: 1000,
      dataDirStatMs: 249.9,
    };
    expect(shouldWarnResourceSample(healthy)).toBe(false);
    expect(shouldWarnResourceSample({ ...healthy, loopDelayMaxMs: 250 })).toBe(
      true,
    );
    expect(shouldWarnResourceSample({ ...healthy, heapUsedMb: 850 })).toBe(
      true,
    );
    expect(shouldWarnResourceSample({ ...healthy, dataDirStatMs: 250 })).toBe(
      true,
    );
  });
});

describe("resource sampling", () => {
  it("reports memory, scheduling delay, and data-directory latency at info when healthy", async () => {
    const samples: ResourceSample[] = [];
    const loop = createControlledLoopMonitor({
      count: 5,
      maxMs: 12,
      p99Ms: 10,
      meanMs: 3,
    });
    let triggerSample: (() => void) | undefined;
    let mono = 1_000;

    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 60_000,
      recordStalls: false,
      ...createHealthyMemory(),
      createLoopDelayMonitor: () => loop.monitor,
      monotonicMs: () => mono,
      statDataDir: async () => {
        mono += 2;
      },
      scheduleInterval: (cb) => {
        triggerSample = cb;
        return () => {};
      },
      onSample: (sample) => samples.push(sample),
    });

    mono += 60_000;
    triggerSample?.();
    await flushMicrotasks();
    await stop();

    expect(samples).toHaveLength(1);
    const sample = samples[0];
    expect(sample?.event).toBe("server_resource_sample");
    expect(sample?.rssMb).toBe(200);
    expect(sample?.heapUsedMb).toBe(100);
    expect(sample?.heapLimitMb).toBe(1000);
    expect(sample?.loopDelayMaxMs).toBe(12);
    expect(sample?.dataDirStatMs).toBe(2);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "server_resource_sample" }),
      expect.any(String),
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(loop.disableCalls()).toBe(1);
  });

  it("escalates server_resource_sample to warn on heap pressure, slow dataDirStatMs, or high loop delay", async () => {
    for (const scenario of [
      {
        name: "heap pressure",
        heapUsedMb: 860,
        statMs: 1,
        loopMaxMs: 5,
      },
      {
        name: "slow dataDirStatMs",
        heapUsedMb: 100,
        statMs: 255,
        loopMaxMs: 5,
      },
      {
        name: "high loop delay",
        heapUsedMb: 100,
        statMs: 1,
        loopMaxMs: 260,
      },
    ]) {
      logger.info.mockClear();
      logger.warn.mockClear();
      const loop = createControlledLoopMonitor({
        count: 5,
        maxMs: scenario.loopMaxMs,
        p99Ms: scenario.loopMaxMs,
        meanMs: 10,
      });
      let triggerSample: (() => void) | undefined;
      let mono = 1_000;

      const stop = startResourceSampling({
        dataDir: tmpdir(),
        intervalMs: 60_000,
        recordStalls: false,
        getMemoryUsage: () => ({
          rss: 900 * 1024 * 1024,
          heapUsed: scenario.heapUsedMb * 1024 * 1024,
          heapTotal: 900 * 1024 * 1024,
          external: 10 * 1024 * 1024,
          arrayBuffers: 5 * 1024 * 1024,
        }),
        getHeapStats: () => ({ heap_size_limit: 1000 * 1024 * 1024 }),
        createLoopDelayMonitor: () => loop.monitor,
        monotonicMs: () => mono,
        statDataDir: async () => {
          mono += scenario.statMs;
        },
        scheduleInterval: (cb) => {
          triggerSample = cb;
          return () => {};
        },
      });

      mono += 60_000;
      triggerSample?.();
      await flushMicrotasks();
      await stop();

      expect(logger.warn, scenario.name).toHaveBeenCalledWith(
        expect.objectContaining({ event: "server_resource_sample" }),
        expect.any(String),
      );
      expect(logger.info, scenario.name).not.toHaveBeenCalled();
    }
  });

  it("prevents overlapping stat calls and suppresses late sample emission after shutdown", async () => {
    const samples: ResourceSample[] = [];
    const loop = createControlledLoopMonitor();
    let triggerSample: (() => void) | undefined;
    let resolveStat: (() => void) | undefined;
    let statCalls = 0;

    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 10,
      recordStalls: false,
      ...createHealthyMemory(),
      createLoopDelayMonitor: () => loop.monitor,
      statDataDir: () => {
        statCalls += 1;
        return new Promise<void>((resolve) => {
          resolveStat = resolve;
        });
      },
      scheduleInterval: (cb) => {
        triggerSample = cb;
        return () => {};
      },
      onSample: (sample) => samples.push(sample),
    });

    // Trigger three overlapping ticks while the first stat is still pending.
    triggerSample?.();
    triggerSample?.();
    triggerSample?.();
    expect(statCalls).toBe(1);

    // Stop while the first stat is still in flight, then resolve the deferred stat.
    await stop();
    resolveStat?.();
    await flushMicrotasks();

    expect(samples).toHaveLength(0);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("runs resource-sample and stall-recording together under Bun singleton histogram without losing >=250 ms samples", async () => {
    const sharedSingleton = createControlledLoopMonitor({
      count: 10,
      maxMs: 320,
      p99Ms: 300,
      meanMs: 25,
    });
    let monitorCreateCalls = 0;
    const getSingleton = () => {
      monitorCreateCalls += 1;
      return sharedSingleton.monitor;
    };
    let triggerSample: (() => void) | undefined;
    let triggerStallTick: (() => void) | undefined;
    let mono = 10_000;
    const clock: StallRecordingClock = {
      monotonicMs: () => mono,
      wallMs: () => 1_750_000_000_000 + mono,
    };

    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 60_000,
      stallProfileMode: "lazy",
      ...createHealthyMemory(),
      createLoopDelayMonitor: getSingleton,
      monotonicMs: () => mono,
      statDataDir: async () => {},
      scheduleInterval: (cb) => {
        triggerSample = cb;
        return () => {};
      },
      stallRecordingOptions: {
        isBun: true,
        createDelayHistogram: getSingleton,
        clock,
        scheduleInterval: (cb) => {
          triggerStallTick = cb;
          return () => {};
        },
      },
    });
    await flushMicrotasks();

    // On Bun, stall-recording must not even acquire/reset the singleton histogram.
    expect(monitorCreateCalls).toBe(1);

    // Run 50 stall-watcher ticks (including a 320 ms moderate stall) before the
    // 60 s resource sample fires. The stall watcher must never reset the
    // resource sampler's histogram.
    mono += 420; // 320 ms excess delay
    triggerStallTick?.();
    for (let i = 0; i < 49; i += 1) {
      mono += 100;
      triggerStallTick?.();
    }
    expect(sharedSingleton.resetCalls()).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "moderate",
        runtime: "bun",
        loopDelayMaxMs: 320,
      }),
      expect.any(String),
    );

    // Now the periodic resource sample fires and still observes the 320 ms delay.
    triggerSample?.();
    await flushMicrotasks();
    expect(sharedSingleton.resetCalls()).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_resource_sample",
        loopDelayMaxMs: 320,
      }),
      expect.any(String),
    );

    await stop();
  });

  it("keeps Node resource-sample and stall-recording native histograms independent on a real stall", async () => {
    let triggerSample: (() => void) | undefined;
    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 60_000,
      stallProfileMode: "off",
      ...createHealthyMemory(),
      statDataDir: async () => {},
      scheduleInterval: (cb) => {
        triggerSample = cb;
        return () => {};
      },
      stallRecordingOptions: {
        checkIntervalMs: 50,
        warnThresholdMs: 200,
        thresholdMs: 1_000,
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 30));
      const until = performance.now() + 270;
      while (performance.now() < until) {
        // Block this test worker briefly so both native histograms record >= 250 ms.
      }
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_event_loop_stall",
            severity: "moderate",
          }),
          expect.any(String),
        );
      });

      // Even after stall-recording consumed and reset its own histogram,
      // resource-sample's independent histogram still holds the >= 250 ms stall.
      triggerSample?.();
      await vi.waitFor(() => {
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "server_resource_sample",
            loopDelayMaxMs: expect.any(Number),
          }),
          expect.any(String),
        );
      });
      const sampleWarn = logger.warn.mock.calls.find(
        ([record]) => record.event === "server_resource_sample",
      );
      expect(sampleWarn?.[0].loopDelayMaxMs).toBeGreaterThanOrEqual(250);
    } finally {
      await stop();
    }
  });

  it("awaits async stall-recorder teardown when stop() is called", async () => {
    let resolveProfilerStop: (() => void) | undefined;
    let stopResolved = false;

    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 0,
      stallProfileMode: "always",
      stallRecordingOptions: {
        scheduleInterval: () => () => {},
        createProfilerSession: async () => ({
          connect: () => {},
          disconnect: () => {},
          enable: async () => {},
          setSamplingInterval: async () => {},
          start: async () => {},
          stop: () =>
            new Promise<unknown>((resolve) => {
              resolveProfilerStop = () => resolve({ nodes: [], samples: [] });
            }),
        }),
      },
    });
    await flushMicrotasks();

    const stopPromise = stop().then(() => {
      stopResolved = true;
    });
    await flushMicrotasks();
    expect(stopResolved).toBe(false);

    resolveProfilerStop?.();
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  it("stops sampling and never samples when the period is zero with no explicit stall mode", async () => {
    const samples: ResourceSample[] = [];
    let stallScheduled = false;
    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 0,
      onSample: (sample) => samples.push(sample),
      stallRecordingOptions: {
        scheduleInterval: () => {
          stallScheduled = true;
          return () => {};
        },
      },
    });
    await flushMicrotasks();
    await stop();
    expect(samples).toHaveLength(0);
    expect(stallScheduled).toBe(false);
  });

  it("allows explicit stall profiling even when resource sampling interval is zero", async () => {
    const samples: ResourceSample[] = [];
    let triggerStallTick: (() => void) | undefined;
    let mono = 1_000;
    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 0,
      stallProfileMode: "lazy",
      stallRecordingOptions: {
        clock: {
          monotonicMs: () => mono,
          wallMs: () => 1_750_000_000_000 + mono,
        },
        scheduleInterval: (cb) => {
          triggerStallTick = cb;
          return () => {};
        },
      },
      onSample: (sample) => samples.push(sample),
    });
    await flushMicrotasks();

    mono += 400; // 300 ms excess delay
    triggerStallTick?.();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "moderate",
        profileMode: "lazy",
      }),
      expect.any(String),
    );
    expect(samples).toHaveLength(0);

    await stop();
  });

  it("keeps lightweight stall warnings when resource sampling is enabled and stallProfileMode is off", async () => {
    const profilerCreated = vi.fn();
    let triggerStallTick: (() => void) | undefined;
    let mono = 1_000;
    const stop = startResourceSampling({
      dataDir: tmpdir(),
      intervalMs: 60_000,
      stallProfileMode: "off",
      createLoopDelayMonitor: () => createControlledLoopMonitor().monitor,
      scheduleInterval: () => () => {},
      stallRecordingOptions: {
        clock: {
          monotonicMs: () => mono,
          wallMs: () => 1_750_000_000_000 + mono,
        },
        scheduleInterval: (cb) => {
          triggerStallTick = cb;
          return () => {};
        },
        createProfilerSession: async () => {
          profilerCreated();
          throw new Error("profiler must not start in off mode");
        },
      },
    });
    await flushMicrotasks();

    mono += 1_200; // 1,100 ms excess delay
    triggerStallTick?.();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "server_event_loop_stall",
        severity: "high",
        profileMode: "off",
        profilerArmed: false,
      }),
      expect.any(String),
    );
    expect(profilerCreated).not.toHaveBeenCalled();

    await stop();
  });

  it("creates native delay histogram and timers outside request AsyncLocalStorage context", async () => {
    const als = new AsyncLocalStorage<{ requestId: string }>();
    let observedStoreInCallback: unknown = "unset";
    let stop: (() => Promise<void>) | undefined;

    await new Promise<void>((resolve) => {
      als.run({ requestId: "req-123" }, () => {
        stop = startResourceSampling({
          dataDir: tmpdir(),
          intervalMs: 10,
          recordStalls: false,
          ...createHealthyMemory(),
          statDataDir: async () => {
            observedStoreInCallback = als.getStore();
          },
          onSample: () => {
            resolve();
          },
        });
      });
    });

    await stop?.();
    expect(observedStoreInCallback).toBeUndefined();
  });
});
