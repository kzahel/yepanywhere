import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import { getLogger } from "./logger.js";
import { writeFileAtomically } from "../utils/writeFileAtomically.js";

/**
 * Event-loop stall watcher and V8 CPU profile recorder.
 *
 * Operational semantics:
 * - **Modes (`YEP_STALL_PROFILE_MODE`)**: `"lazy"` (default), `"always"`, or
 *   `"off"`. Unarmed `"lazy"` mode runs only the lightweight delay check with
 *   zero V8 `Profiler` overhead and zero 30 s synchronous rotation pauses.
 * - **First-stall trade-off**: `"lazy"` arms V8 profiling only after detecting
 *   a `>= 1 s` stall, so CPU stacks are captured starting from a follow-up
 *   stall within the bounded arm window (default 5 minutes). One recording
 *   runs for the whole arm window, and a capture keeps only its last window of
 *   samples: `Profiler.start` walks every compiled function, about 0.2 s on
 *   the main thread of a large server, so restarting it each window would
 *   itself be a stall. A follow-up capture or expiry disarms profiling back to
 *   zero-overhead watch mode. Operators investigating a first-occurrence stall
 *   must opt into `"always"`, which pays that restart every window.
 * - **Node vs. Bun**: Node supports in-process V8 `inspector` CPU profiles
 *   (with no network listener) and uses an independent 10 ms
 *   `monitorEventLoopDelay()` histogram (reset only after stall consumption or
 *   profiler IPC so timer phase does not drop or misclassify `>= 1 s` blocks).
 *   Bun does not implement the Node V8 CPU profiler contract and returns a
 *   process-wide singleton from `monitorEventLoopDelay()`, so Bun runs
 *   monotonic timer-lateness warnings without allocating a second histogram or
 *   starting V8 `Profiler`.
 * - **Stalls `>= 1 s`**: always emit a high-severity `warn`
 *   `server_event_loop_stall` event with duration and loop metrics, and write
 *   a `.cpuprofile` whenever profiling is armed (`"lazy"` follow-up before
 *   expiry) or explicitly enabled (`"always"`).
 */

export type StallProfileMode = "lazy" | "always" | "off";

const VALID_STALL_PROFILE_MODES: readonly StallProfileMode[] = [
  "lazy",
  "always",
  "off",
];

const NS_PER_MS = 1e6;
const NODE_HISTOGRAM_RESOLUTION_MS = 10;
const SAFE_ERROR_TOKEN_RE = /^[A-Za-z0-9_.-]{1,40}$/;

export const STALL_WINDOW_MS = 30_000;
export const STALL_WARN_THRESHOLD_MS = 250;
export const STALL_PROFILE_THRESHOLD_MS = 1_000;
const STALL_WARN_COOLDOWN_MS = 10_000;
export const STALL_LAZY_ARM_DURATION_MS = 5 * 60_000;
const DEFAULT_SAMPLING_INTERVAL_US = 10_000;
const DEFAULT_MAX_PROFILE_BYTES = 8 * 1024 * 1024;

export interface StallProfilerSession {
  connect(): void;
  disconnect(): void;
  enable(): Promise<void>;
  setSamplingInterval(intervalUs: number): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<unknown>;
}

export interface StallRecordingClock {
  /** Monotonic milliseconds used for delay, cooldown, rotation, and expiry. */
  monotonicMs(): number;
  /** Wall-clock milliseconds used only for ISO timestamps in saved profiles. */
  wallMs(): number;
}

export interface LoopDelaySnapshot {
  loopDelayP99Ms: number;
  loopDelayMeanMs: number;
}

interface StallDelayHistogram {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  readonly count: number;
  readonly max: number;
}

export interface StallRecordingOptions {
  dataDir: string;
  mode?: StallProfileMode;
  windowMs?: number;
  warnThresholdMs?: number;
  thresholdMs?: number;
  warnCooldownMs?: number;
  lazyArmDurationMs?: number;
  samplingIntervalUs?: number;
  maxProfileBytes?: number;
  checkIntervalMs?: number;
  /**
   * Optional read-only loop-delay metrics snapshot owned by the resource
   * sampler. Never resets or mutates the caller's histogram.
   */
  readLoopMetrics?: () => LoopDelaySnapshot | undefined;
  /** Test seam to exercise Bun behavior without mutating `process.versions`. */
  isBun?: boolean;
  /** Test seam to observe or inject the V8 inspector profiler session. */
  createProfilerSession?: () => Promise<StallProfilerSession>;
  /**
   * Test seam to observe or inject Node's independent delay histogram. Ignored
   * on Bun so Bun's process-wide singleton histogram is never reset by the
   * stall watcher.
   */
  createDelayHistogram?: () => StallDelayHistogram;
  /** Test seam for deterministic monotonic and wall-clock control. */
  clock?: StallRecordingClock;
  /** Test seam for deterministic interval ticks. */
  scheduleInterval?: (callback: () => void, intervalMs: number) => () => void;
  /** Test seam to inject write failures without mutating fs globals. */
  writeProfileFile?: (
    directory: string,
    fileName: string,
    contents: string,
  ) => Promise<void>;
}

const DEFAULT_CLOCK: StallRecordingClock = {
  monotonicMs: () => performance.now(),
  wallMs: () => Date.now(),
};

/**
 * Extracts a privacy-safe bounded error identifier so raw filesystem paths
 * embedded in `Error.message` or `err.path` never enter structured logs.
 */
export function boundedErrorMetadata(error: unknown): {
  errorCode: string;
  errorName?: string;
} {
  if (error && typeof error === "object") {
    const rawCode =
      "code" in error && typeof error.code === "string"
        ? error.code.trim()
        : undefined;
    const rawName =
      "name" in error && typeof error.name === "string"
        ? error.name.trim()
        : undefined;
    const code =
      rawCode && SAFE_ERROR_TOKEN_RE.test(rawCode) ? rawCode : undefined;
    const name =
      rawName && SAFE_ERROR_TOKEN_RE.test(rawName) ? rawName : undefined;
    return {
      errorCode: code ?? name ?? "UNKNOWN",
      ...(name ? { errorName: name } : {}),
    };
  }
  return { errorCode: "UNKNOWN" };
}

/**
 * Parses an explicit `YEP_STALL_PROFILE_MODE` value, returning `undefined`
 * when unset or blank so callers can distinguish an omitted setting from an
 * explicit opt-in.
 */
export function explicitStallProfileMode(
  value: string | undefined = process.env.YEP_STALL_PROFILE_MODE,
): StallProfileMode | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return undefined;
  if (
    normalized === "lazy" ||
    normalized === "always" ||
    normalized === "off"
  ) {
    return normalized;
  }
  throw new Error(
    `YEP_STALL_PROFILE_MODE must be one of: ${VALID_STALL_PROFILE_MODES.join(", ")}`,
  );
}

/** Reads `YEP_STALL_PROFILE_MODE`; defaults to `"lazy"` when unset. */
export function stallProfileMode(
  value: string | undefined = process.env.YEP_STALL_PROFILE_MODE,
): StallProfileMode {
  return explicitStallProfileMode(value) ?? "lazy";
}

export async function createNodeProfilerSession(): Promise<StallProfilerSession> {
  const { Session } = await import("node:inspector/promises");
  const session = new Session();
  return {
    connect: () => session.connect(),
    disconnect: () => session.disconnect(),
    enable: async () => {
      await session.post("Profiler.enable");
    },
    setSamplingInterval: async (intervalUs: number) => {
      await session.post("Profiler.setSamplingInterval", {
        interval: intervalUs,
      });
    },
    start: async () => {
      await session.post("Profiler.start");
    },
    stop: async () => {
      const { profile } = await session.post("Profiler.stop");
      return profile;
    },
  };
}

interface CpuProfileNode {
  id: number;
  children?: number[];
  hitCount?: number;
  positionTicks?: unknown;
}

/**
 * The last `keepUs` of a V8 CPU profile, with only the stacks sampled in it.
 * Anything that is not a sampled profile is returned unchanged.
 */
function trimCpuProfile(profile: unknown, keepUs: number): unknown {
  const { nodes, samples, timeDeltas, startTime, endTime } = (profile ??
    {}) as {
    nodes?: CpuProfileNode[];
    samples?: number[];
    timeDeltas?: number[];
    startTime?: number;
    endTime?: number;
  };
  if (
    !nodes ||
    !samples ||
    !timeDeltas ||
    startTime === undefined ||
    endTime === undefined
  )
    return profile;
  let first = 0;
  let firstAt = startTime;
  while (
    first < samples.length &&
    firstAt + timeDeltas[first]! < endTime - keepUs
  ) {
    firstAt += timeDeltas[first]!;
    first += 1;
  }
  if (first === 0) return profile;
  const kept = samples.slice(first);
  const hits = new Map<number, number>();
  for (const id of kept) hits.set(id, (hits.get(id) ?? 0) + 1);
  const parents = new Map<number, number>();
  for (const node of nodes)
    for (const child of node.children ?? []) parents.set(child, node.id);
  const used = new Set<number>();
  for (let id of hits.keys())
    for (;;) {
      if (used.has(id)) break;
      used.add(id);
      const parent = parents.get(id);
      if (parent === undefined) break;
      id = parent;
    }
  return {
    ...(profile as object),
    startTime: firstAt,
    samples: kept,
    timeDeltas: timeDeltas.slice(first),
    // Line ticks cover the dropped samples too, so they are left out.
    nodes: nodes
      .filter((node) => used.has(node.id))
      .map(({ positionTicks: _ticks, children, ...node }) => ({
        ...node,
        hitCount: hits.get(node.id) ?? 0,
        ...(children
          ? { children: children.filter((child) => used.has(child)) }
          : {}),
      })),
  };
}

async function writeProfileFileAtomic(
  directory: string,
  fileName: string,
  contents: string,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomically(join(directory, fileName), contents);
}

function defaultCreateNodeDelayHistogram(): StallDelayHistogram {
  return runOutsideRequestContext(() =>
    monitorEventLoopDelay({ resolution: NODE_HISTOGRAM_RESOLUTION_MS }),
  );
}

function defaultScheduleInterval(
  callback: () => void,
  intervalMs: number,
): () => void {
  const timer = runOutsideRequestContext(() =>
    setInterval(callback, intervalMs),
  );
  timer.unref();
  return () => clearInterval(timer);
}

export async function startStallRecording(
  options: StallRecordingOptions,
): Promise<() => Promise<void>> {
  const {
    dataDir,
    mode = stallProfileMode(),
    windowMs = STALL_WINDOW_MS,
    warnThresholdMs = STALL_WARN_THRESHOLD_MS,
    thresholdMs = STALL_PROFILE_THRESHOLD_MS,
    warnCooldownMs = STALL_WARN_COOLDOWN_MS,
    lazyArmDurationMs = STALL_LAZY_ARM_DURATION_MS,
    samplingIntervalUs = DEFAULT_SAMPLING_INTERVAL_US,
    maxProfileBytes = DEFAULT_MAX_PROFILE_BYTES,
    readLoopMetrics,
    isBun = Boolean(process.versions.bun),
    createProfilerSession = createNodeProfilerSession,
    clock = DEFAULT_CLOCK,
    scheduleInterval = defaultScheduleInterval,
    writeProfileFile = writeProfileFileAtomic,
  } = options;

  const checkIntervalMs = Math.max(
    1,
    options.checkIntervalMs ?? Math.min(100, windowMs),
  );
  const effectiveWarnThresholdMs = Math.min(warnThresholdMs, thresholdMs);
  const runtime: "bun" | "node" = isBun ? "bun" : "node";
  const canProfile = !isBun && mode !== "off";

  // On Node, an independent 10 ms ELDHistogram avoids 100 ms timer-phase
  // undercounting without colliding with resource-sample.ts. On Bun 1.3.14,
  // monitorEventLoopDelay() is a process-wide singleton, so never create or
  // reset one here (and skip the native histogram when a deterministic test
  // clock is injected without an explicit histogram seam).
  const nodeHistogram: StallDelayHistogram | null = isBun
    ? null
    : options.createDelayHistogram
      ? options.createDelayHistogram()
      : options.clock
        ? null
        : defaultCreateNodeDelayHistogram();
  nodeHistogram?.enable();

  let stopped = false;
  let profilingDisabled = false;
  let session: StallProfilerSession | null = null;
  let profiling = false;
  let armedUntilMonoMs: number | null = null;
  let inFlight: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  let slot = 0;
  let previousCpu = process.cpuUsage();
  let previousWindowMonoMs = clock.monotonicMs();
  let previousWindowWallMs = clock.wallMs();
  let lastCaptureMonoMs = Number.NEGATIVE_INFINITY;
  let lastModerateWarnMonoMs = Number.NEGATIVE_INFINITY;
  let suppressedModerateCount = 0;
  let previousTickMonoMs = clock.monotonicMs();
  let windowMaxDelayMs = 0;
  // Delay incurred inside our own V8 profiler start/stop/rotate IPC must never
  // be classified as a fresh stall or rearm lazy profiling.
  let profilerWorkInProgress = false;

  const runProfilerIpc = async <T>(fn: () => Promise<T>): Promise<T> => {
    profilerWorkInProgress = true;
    try {
      return await fn();
    } finally {
      profilerWorkInProgress = false;
      previousTickMonoMs = clock.monotonicMs();
      nodeHistogram?.reset();
    }
  };

  /** Start a new evidence window; the recording itself keeps running. */
  const beginWindow = (): void => {
    previousWindowMonoMs = clock.monotonicMs();
    previousWindowWallMs = clock.wallMs();
    previousCpu = process.cpuUsage();
    windowMaxDelayMs = 0;
  };

  const startProfilerSession = async (): Promise<void> => {
    const created = await runProfilerIpc(async () => {
      const next = await createProfilerSession();
      if (stopped) return null;
      try {
        next.connect();
        await next.enable();
        if (stopped) {
          next.disconnect();
          return null;
        }
        await next.setSamplingInterval(samplingIntervalUs);
        if (stopped) {
          next.disconnect();
          return null;
        }
        await next.start();
        if (stopped) {
          try {
            await next.stop();
          } finally {
            next.disconnect();
          }
          return null;
        }
      } catch (error) {
        try {
          next.disconnect();
        } catch {
          // Ignore disconnect error during failed setup.
        }
        throw error;
      }
      return next;
    });
    if (!created || stopped) return;
    session = created;
    profiling = true;
    beginWindow();
  };

  const disarmProfilerSession = async (): Promise<void> => {
    armedUntilMonoMs = null;
    const activeSession = session;
    const wasProfiling = profiling;
    session = null;
    profiling = false;
    windowMaxDelayMs = 0;
    if (!activeSession) return;
    await runProfilerIpc(async () => {
      try {
        if (wasProfiling) {
          await activeSession.stop();
        }
      } finally {
        activeSession.disconnect();
      }
    });
  };

  if (canProfile && mode === "always") {
    try {
      await startProfilerSession();
    } catch (error) {
      profilingDisabled = true;
      getLogger().warn(
        {
          event: "server_stall_recording_failed",
          ...boundedErrorMetadata(error),
        },
        "STALL: V8 profiling could not start; continuing with lightweight stall warnings",
      );
    }
  }

  const writeProfile = async (
    profile: unknown,
    evidence: {
      startedAt: string;
      endedAt: string;
      pid: number;
      nodeVersion: string;
      loopDelayMaxMs: number;
      cpuUserMs: number;
      cpuSystemMs: number;
    },
  ): Promise<void> => {
    const serialized = JSON.stringify({
      ...(typeof profile === "object" && profile !== null
        ? profile
        : { profile }),
      yepStall: evidence,
    });
    const bytes = Buffer.byteLength(serialized);
    if (bytes > maxProfileBytes) {
      getLogger().warn(
        { event: "server_stall_profile_too_large", ...evidence, bytes },
        "STALL: profile exceeds retention byte limit",
      );
      return;
    }

    const directory = join(dataDir, "logs", "stalls");
    const currentSlot = slot;
    const fileName = `event-loop-stall-${currentSlot}.cpuprofile`;
    await writeProfileFile(directory, fileName, serialized);
    lastCaptureMonoMs = clock.monotonicMs();
    slot = (currentSlot + 1) % 3;
    getLogger().warn(
      {
        event: "server_stall_profile",
        ...evidence,
        fileName,
        slot: currentSlot,
        bytes,
      },
      `STALL: ${evidence.loopDelayMaxMs}ms event-loop delay; profile saved to ${fileName}`,
    );
  };

  const captureWindow = async (disarmAfter: boolean): Promise<void> => {
    const activeSession = session;
    if (!activeSession || !profiling) return;

    const endedMonoMs = clock.monotonicMs();
    const endedWallMs = clock.wallMs();
    const loopDelayMaxMs = Math.round(windowMaxDelayMs);
    const cpu = process.cpuUsage(previousCpu);
    const startedWallMs = previousWindowWallMs;
    const windowElapsedMs = endedMonoMs - previousWindowMonoMs;
    beginWindow();

    const profile = await runProfilerIpc(async () => {
      const captured = await activeSession.stop();
      profiling = false;
      if (stopped || disarmAfter) {
        armedUntilMonoMs = null;
        session = null;
        activeSession.disconnect();
      } else {
        await activeSession.start();
        profiling = true;
      }
      return captured;
    });

    if (stopped || loopDelayMaxMs < thresholdMs) return;

    const keepUs = (windowElapsedMs + clock.monotonicMs() - endedMonoMs) * 1000;
    await writeProfile(trimCpuProfile(profile, keepUs), {
      startedAt: new Date(startedWallMs).toISOString(),
      endedAt: new Date(endedWallMs).toISOString(),
      pid: process.pid,
      nodeVersion: process.versions.node,
      loopDelayMaxMs,
      cpuUserMs: Math.round(cpu.user / 1000),
      cpuSystemMs: Math.round(cpu.system / 1000),
    });
  };

  const runProfilerOp = (op: () => Promise<void>): void => {
    inFlight = op()
      .catch((error: unknown) => {
        profilingDisabled = true;
        profiling = false;
        armedUntilMonoMs = null;
        const activeSession = session;
        session = null;
        if (activeSession) {
          try {
            activeSession.disconnect();
          } catch {
            // Ignore disconnect errors during failure recovery.
          }
        }
        getLogger().warn(
          {
            event: "server_stall_recording_failed",
            ...boundedErrorMetadata(error),
          },
          "STALL: V8 profiling disabled after a capture failure",
        );
      })
      .finally(() => {
        inFlight = undefined;
      });
  };

  /**
   * The stall this tick reports, or null while the histogram has yet to record
   * one that the timer already shows.
   */
  const observeDelay = (latenessMs: number): number | null => {
    if (!nodeHistogram) return latenessMs;
    const hasSamples = nodeHistogram.count > 0;
    const histogramDelayMs = hasSamples
      ? Math.max(
          0,
          Math.round(
            nodeHistogram.max / NS_PER_MS - NODE_HISTOGRAM_RESOLUTION_MS,
          ),
        )
      : 0;
    if (histogramDelayMs >= effectiveWarnThresholdMs) {
      // Reset only after consuming a stall so healthy ticks keep a warm
      // baseline across all timer phases.
      nodeHistogram.reset();
      return histogramDelayMs;
    }
    if (!hasSamples) return latenessMs;
    // setInterval fired before ELDHistogram recorded this stall; wait one
    // tick for the exact histogram sample before rotating or resetting.
    return latenessMs >= effectiveWarnThresholdMs ? null : 0;
  };

  const warnModerateStall = (
    observedDelayMs: number,
    tickMonoMs: number,
  ): void => {
    if (tickMonoMs - lastModerateWarnMonoMs >= warnCooldownMs) {
      const suppressed = suppressedModerateCount;
      lastModerateWarnMonoMs = tickMonoMs;
      suppressedModerateCount = 0;
      const loopMetrics = readLoopMetrics?.();
      getLogger().warn(
        {
          event: "server_event_loop_stall",
          severity: "moderate",
          loopDelayMaxMs: observedDelayMs,
          ...(loopMetrics ?? {}),
          checkIntervalMs,
          profileMode: mode,
          profilerArmed: profiling,
          runtime,
          pid: process.pid,
          ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
        },
        `STALL: ${observedDelayMs}ms event-loop delay`,
      );
    } else {
      suppressedModerateCount += 1;
    }
  };

  const warnHighStall = (observedDelayMs: number): void => {
    const willArmLazy =
      mode === "lazy" && canProfile && !profilingDisabled && !profiling;
    const loopMetrics = readLoopMetrics?.();
    getLogger().warn(
      {
        event: "server_event_loop_stall",
        severity: "high",
        loopDelayMaxMs: observedDelayMs,
        ...(loopMetrics ?? {}),
        checkIntervalMs,
        profileMode: mode,
        profilerArmed: profiling,
        ...(willArmLazy ? { lazyProfilerArming: true } : {}),
        runtime,
        pid: process.pid,
      },
      willArmLazy
        ? `STALL: ${observedDelayMs}ms event-loop delay; arming lazy V8 CPU profiler for follow-up stalls`
        : `STALL: ${observedDelayMs}ms event-loop delay`,
    );
  };

  /** Arm on a high stall, capture a follow-up one, and disarm when none comes. */
  const advanceLazyProfiler = (
    tickMonoMs: number,
    isHighStall: boolean,
  ): void => {
    if (!profiling) {
      if (isHighStall) {
        runProfilerOp(async () => {
          await startProfilerSession();
          if (!stopped && profiling) {
            armedUntilMonoMs = clock.monotonicMs() + lazyArmDurationMs;
          }
        });
      }
      return;
    }

    if (armedUntilMonoMs !== null && tickMonoMs >= armedUntilMonoMs) {
      runProfilerOp(() => disarmProfilerSession());
      return;
    }
    if (windowMaxDelayMs >= thresholdMs) {
      runProfilerOp(() => captureWindow(true));
      return;
    }
    if (tickMonoMs - previousWindowMonoMs >= windowMs) beginWindow();
  };

  const stopTimer = scheduleInterval(() => {
    const tickMonoMs = clock.monotonicMs();
    if (profilerWorkInProgress) {
      previousTickMonoMs = tickMonoMs;
      return;
    }

    const elapsedMs = tickMonoMs - previousTickMonoMs;
    previousTickMonoMs = tickMonoMs;
    const latenessMs = Math.max(0, Math.round(elapsedMs - checkIntervalMs));

    const observedDelayMs = observeDelay(latenessMs);
    if (observedDelayMs === null) return;

    if (profiling) {
      windowMaxDelayMs = Math.max(windowMaxDelayMs, observedDelayMs);
    }
    if (stopped) return;

    const isHighStall = observedDelayMs >= thresholdMs;
    const isModerateStall =
      !isHighStall && observedDelayMs >= effectiveWarnThresholdMs;

    if (isModerateStall) {
      warnModerateStall(observedDelayMs, tickMonoMs);
    } else if (isHighStall) {
      warnHighStall(observedDelayMs);
    }

    if (!canProfile || profilingDisabled || inFlight !== undefined) return;

    if (mode === "lazy") {
      advanceLazyProfiler(tickMonoMs, isHighStall);
      return;
    }

    if (!profiling) return;
    const stalled = windowMaxDelayMs >= thresholdMs;
    if (
      tickMonoMs - previousWindowMonoMs < windowMs &&
      (!stalled || tickMonoMs - lastCaptureMonoMs < windowMs)
    ) {
      return;
    }
    runProfilerOp(() => captureWindow(false));
  }, checkIntervalMs);

  return () => {
    shutdown ??= (async () => {
      stopped = true;
      stopTimer();
      nodeHistogram?.disable();
      await inFlight;
      await disarmProfilerSession();
    })();
    return shutdown;
  };
}
