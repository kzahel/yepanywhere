import { stat } from "node:fs/promises";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import { getLogger } from "./logger.js";
import {
  type LoopDelaySnapshot,
  type StallProfileMode,
  type StallRecordingOptions,
  boundedErrorMetadata,
  explicitStallProfileMode,
  startStallRecording,
} from "./stall-recording.js";

/**
 * Periodic process-resource line for a server that is *currently* impaired.
 * The 2026-08-04 heap-exhaustion incident and the recurring "server stopped
 * answering, restart fixed it" reports both left no in-process evidence,
 * because nothing recorded memory, CPU, or scheduling delay while the trouble
 * was happening. One bounded log line per interval survives the crash or
 * restart that a query-time metrics route cannot.
 *
 * See topics/server-performance-observability.md § Server metrics.
 */

const DEFAULT_INTERVAL_SECONDS = 60;
/** perf_hooks reports event-loop delay in nanoseconds. */
const NS_PER_MS = 1e6;

export const RESOURCE_SAMPLE_WARN_LOOP_DELAY_MS = 250;
export const RESOURCE_SAMPLE_WARN_HEAP_RATIO = 0.85;
export const RESOURCE_SAMPLE_WARN_DATA_DIR_STAT_MS = 250;

export interface ResourceSample {
  event: "server_resource_sample";
  uptimeSeconds: number;
  /** Share of one core used by this process since the previous sample. */
  cpuPercent: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  heapLimitMb: number;
  externalMb: number;
  arrayBuffersMb: number;
  /** Longest single event-loop stall observed since the previous sample. */
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
  loopDelayMeanMs: number;
  /**
   * One `stat` of the data directory. A slow value with a healthy loop delay
   * points at filesystem or libuv threadpool saturation rather than at
   * JavaScript work; the default data directory is often on network storage.
   */
  dataDirStatMs: number;
  sampleIntervalMs: number;
}

export interface LoopDelayMonitor {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  readonly count: number;
  readonly max: number;
  readonly mean: number;
  percentile(percentile: number): number;
}

const megabytes = (bytes: number): number =>
  Math.round((bytes / 1024 / 1024) * 10) / 10;

const milliseconds = (nanoseconds: number): number =>
  Number.isFinite(nanoseconds) ? Math.round(nanoseconds / NS_PER_MS) : 0;

export function shouldWarnResourceSample(sample: {
  loopDelayMaxMs: number;
  heapUsedMb: number;
  heapLimitMb: number;
  dataDirStatMs: number;
  heapUsedRatio?: number;
}): boolean {
  const heapRatio =
    sample.heapUsedRatio ??
    (sample.heapLimitMb > 0 ? sample.heapUsedMb / sample.heapLimitMb : 0);
  return (
    sample.loopDelayMaxMs >= RESOURCE_SAMPLE_WARN_LOOP_DELAY_MS ||
    heapRatio >= RESOURCE_SAMPLE_WARN_HEAP_RATIO ||
    sample.dataDirStatMs >= RESOURCE_SAMPLE_WARN_DATA_DIR_STAT_MS
  );
}

export interface ResourceSamplerOptions {
  dataDir: string;
  intervalMs?: number;
  onSample?: (sample: ResourceSample) => void;
  recordStalls?: boolean;
  stallProfileMode?: StallProfileMode;
  stallRecordingOptions?: Omit<StallRecordingOptions, "dataDir" | "mode">;
  /** Optional test seams for deterministic escalation and lifecycle checks. */
  statDataDir?: (dataDir: string) => Promise<unknown>;
  getMemoryUsage?: () => NodeJS.MemoryUsage;
  getHeapStats?: () => { heap_size_limit: number };
  createLoopDelayMonitor?: () => LoopDelayMonitor;
  scheduleInterval?: (callback: () => void, intervalMs: number) => () => void;
  monotonicMs?: () => number;
}

function defaultCreateLoopDelayMonitor(): LoopDelayMonitor {
  return runOutsideRequestContext(() =>
    monitorEventLoopDelay({ resolution: 10 }),
  );
}

function defaultScheduleInterval(
  callback: () => void,
  intervalMs: number,
): () => void {
  const timer = runOutsideRequestContext(() =>
    setInterval(callback, intervalMs),
  );
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Reads `YEP_RESOURCE_SAMPLE_SECONDS`; 0 disables resource sampling.
 */
export function resourceSampleIntervalMs(
  value: string | undefined = process.env.YEP_RESOURCE_SAMPLE_SECONDS,
): number {
  if (value === undefined || value === "")
    return DEFAULT_INTERVAL_SECONDS * 1000;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(
      "YEP_RESOURCE_SAMPLE_SECONDS must be a non-negative number of seconds",
    );
  }
  return Math.round(seconds * 1000);
}

/**
 * Starts periodic sampling (and decoupled stall watching/profiling) and
 * returns an idempotent async stop function so shutdown can await recorder
 * teardown. Intervals and the native delay histogram are created outside
 * request context and unreferenced so diagnostics never keep the process alive.
 *
 * `YEP_RESOURCE_SAMPLE_SECONDS=0` disables periodic resource sampling (and
 * omits default stall watching so quiet/Android profiles keep zero timers)
 * unless `YEP_STALL_PROFILE_MODE` explicitly opts into `"lazy"` or `"always"`.
 * `YEP_STALL_PROFILE_MODE=off` never starts V8 `Profiler` while preserving
 * lightweight stall warnings when resource sampling is enabled.
 */
export function startResourceSampling(
  options: ResourceSamplerOptions,
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? resourceSampleIntervalMs();
  const explicitMode = options.stallProfileMode ?? explicitStallProfileMode();
  const effectiveMode: StallProfileMode = explicitMode ?? "lazy";

  const runResourceSampler = intervalMs > 0;
  const runStallWatcher =
    options.recordStalls !== false &&
    (runResourceSampler ||
      options.recordStalls === true ||
      (explicitMode !== undefined && explicitMode !== "off"));

  if (!runResourceSampler && !runStallWatcher) return async () => {};

  let readLoopMetrics: (() => LoopDelaySnapshot | undefined) | undefined;
  let stopSampler: (() => void) | undefined;

  if (runResourceSampler) {
    const statDataDir = options.statDataDir ?? stat;
    const getMemoryUsage = options.getMemoryUsage ?? process.memoryUsage;
    const getHeapStats = options.getHeapStats ?? getHeapStatistics;
    const createMonitor =
      options.createLoopDelayMonitor ?? defaultCreateLoopDelayMonitor;
    const scheduleInterval =
      options.scheduleInterval ?? defaultScheduleInterval;
    const monotonicMs = options.monotonicMs ?? (() => performance.now());

    // This sampler is the sole owner of `monitorEventLoopDelay()` (which is a
    // process-wide singleton on Bun 1.3.14); stall-recording never resets it.
    const histogram = createMonitor();
    histogram.enable();
    let previousCpu = process.cpuUsage();
    let previousMonoMs = monotonicMs();
    let sampling = false;
    let samplerStopped = false;

    readLoopMetrics = () => {
      if (samplerStopped || histogram.count <= 0) return undefined;
      return {
        loopDelayP99Ms: milliseconds(histogram.percentile(99)),
        loopDelayMeanMs: milliseconds(histogram.mean),
      };
    };

    const sample = async (): Promise<void> => {
      if (sampling || samplerStopped) return;
      sampling = true;
      try {
        const nowMonoMs = monotonicMs();
        const elapsedMs = Math.max(1, Math.round(nowMonoMs - previousMonoMs));
        const cpu = process.cpuUsage(previousCpu);
        previousCpu = process.cpuUsage();
        previousMonoMs = nowMonoMs;

        const statStartMs = monotonicMs();
        try {
          await statDataDir(options.dataDir);
        } catch {
          // A missing or unreachable data directory is itself worth timing; the
          // failure is already visible to every service that needs to read it.
        }
        if (samplerStopped) return;
        const statMs = Math.max(0, monotonicMs() - statStartMs);

        const memory = getMemoryUsage();
        const heap = getHeapStats();
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const hasSamples = histogram.count > 0;
        const record: ResourceSample = {
          event: "server_resource_sample",
          uptimeSeconds: Math.round(process.uptime()),
          cpuPercent: Math.round((cpuMs / elapsedMs) * 1000) / 10,
          cpuUserMs: Math.round(cpu.user / 1000),
          cpuSystemMs: Math.round(cpu.system / 1000),
          rssMb: megabytes(memory.rss),
          heapUsedMb: megabytes(memory.heapUsed),
          heapTotalMb: megabytes(memory.heapTotal),
          heapLimitMb: megabytes(heap.heap_size_limit),
          externalMb: megabytes(memory.external),
          arrayBuffersMb: megabytes(memory.arrayBuffers),
          loopDelayMaxMs: hasSamples ? milliseconds(histogram.max) : 0,
          loopDelayP99Ms: hasSamples
            ? milliseconds(histogram.percentile(99))
            : 0,
          loopDelayMeanMs: hasSamples ? milliseconds(histogram.mean) : 0,
          dataDirStatMs: Math.round(statMs * 10) / 10,
          sampleIntervalMs: elapsedMs,
        };
        histogram.reset();

        const heapUsedRatio =
          heap.heap_size_limit > 0 ? memory.heapUsed / heap.heap_size_limit : 0;
        const message =
          `RESOURCE: rss ${record.rssMb}MB, heap ${record.heapUsedMb}/${record.heapLimitMb}MB, ` +
          `cpu ${record.cpuPercent}%, loop delay max ${record.loopDelayMaxMs}ms, ` +
          `data dir stat ${record.dataDirStatMs}ms`;
        if (
          shouldWarnResourceSample({
            loopDelayMaxMs: record.loopDelayMaxMs,
            heapUsedMb: record.heapUsedMb,
            heapLimitMb: record.heapLimitMb,
            dataDirStatMs: record.dataDirStatMs,
            heapUsedRatio,
          })
        ) {
          getLogger().warn(record, message);
        } else {
          getLogger().info(record, message);
        }
        options.onSample?.(record);
      } finally {
        sampling = false;
      }
    };

    const stopTimer = scheduleInterval(() => {
      void sample();
    }, intervalMs);

    stopSampler = () => {
      samplerStopped = true;
      stopTimer();
      histogram.disable();
    };
  }

  const stopStallRecording = runStallWatcher
    ? startStallRecording({
        readLoopMetrics,
        ...options.stallRecordingOptions,
        dataDir: options.dataDir,
        mode: effectiveMode,
      }).catch((error: unknown) => {
        getLogger().warn(
          {
            event: "server_stall_recording_failed",
            ...boundedErrorMetadata(error),
          },
          "STALL: recording could not start",
        );
      })
    : undefined;

  let shutdown: Promise<void> | undefined;
  return () => {
    shutdown ??= (async () => {
      stopSampler?.();
      if (!stopStallRecording) return;
      try {
        const stop = await stopStallRecording;
        await stop?.();
      } catch (error: unknown) {
        getLogger().warn(
          {
            event: "server_stall_recording_failed",
            ...boundedErrorMetadata(error),
          },
          "STALL: recording could not stop cleanly",
        );
      }
    })();
    return shutdown;
  };
}
