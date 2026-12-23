import { setTimeout as delay } from "node:timers/promises";
import { getLogger } from "../logging/logger.js";
import {
  getActiveProviderHostId,
  getSessionProviderHostId,
  isSessionOnDrainingProviderHost,
} from "../sdk/providers/provider-host-pool.js";
import {
  type AdmissionTier,
  ProviderMemoryCapacityError,
} from "../sdk/providers/provider-memory-budget.mjs";
import { isPreparingInput } from "./input-preparation.js";
import type { Process } from "./Process.js";

/** Most idle workers one refused launch may stop or wait for. */
export const MAX_RECLAIMS_PER_LAUNCH = 4;
/**
 * Waits before each retry after a stop. A host can charge a worker briefly
 * after its process exits, and memory samples are shared for one second;
 * giving up sooner would stop another worker for memory already freed.
 */
const RETRY_DELAYS_MS = [0, 300, 900];

/** The worker idle longest, at least `minIdleMs`; never one with input. */
export function longestIdleWorker(
  processes: Iterable<Process>,
  minIdleMs: number,
): Process | undefined {
  let oldest: Process | undefined;
  let oldestIdleTime = 0;
  const now = Date.now();

  for (const process of processes) {
    // Only preempt idle processes, not waiting-input
    if (process.state.type !== "idle" || isPreparingInput(process)) continue;

    const idleMs = now - process.state.since.getTime();
    if (idleMs >= minIdleMs && idleMs > oldestIdleTime) {
      oldest = process;
      oldestIdleTime = idleMs;
    }
  }

  return oldest;
}

/**
 * Whether memory pressure may stop this worker: the ordinary idle-reap
 * eligibility without its long grace, and no input of any kind waiting in YA.
 */
function isReclaimable(process: Process, minIdleMs: number): boolean {
  const since = process.viewerLifecycle.reapEligibleSince();
  if (!since || Date.now() - since.getTime() < minIdleMs) return false;
  const { queueDepth, deferredQueueDepth } = process.getLivenessSnapshot();
  return (
    queueDepth === 0 &&
    deferredQueueDepth === 0 &&
    !process.queuedCompactionBlocksInput
  );
}

/**
 * Whether stopping this worker is the better answer to `refusal`. A host's
 * operator budget counts only its own workers, so only one of those helps the
 * launching host. System memory is shared, so a draining host's worker helps
 * as much as any other and brings that host closer to its exit.
 */
function isPreferredFor(
  refusal: ProviderMemoryCapacityError,
  { sessionId }: Process,
): boolean {
  if (!refusal.message.includes("provider budget"))
    return isSessionOnDrainingProviderHost(sessionId);
  const launchingHost = getActiveProviderHostId();
  return (
    launchingHost !== undefined &&
    getSessionProviderHostId(sessionId) === launchingHost
  );
}

async function reclaim(process: Process, admissionTier: AdmissionTier) {
  const context = {
    sessionId: process.sessionId,
    processId: process.id,
    projectId: process.projectId,
    provider: process.provider,
    admissionTier,
  };
  if (!process.viewerLifecycle.reapNow()) return;
  try {
    // Joins the reap's own abort, which settles only on verified shutdown.
    await process.abort();
  } catch (error) {
    getLogger().warn(
      {
        event: "idle_worker_reclaim_unverified",
        ...context,
        error: error instanceof Error ? error.message : String(error),
      },
      "An idle worker stopped for memory could not be verified as gone",
    );
    return;
  }
  getLogger().info(
    { event: "idle_worker_reclaimed", ...context },
    "Stopped an idle, unviewed worker to free memory for a launch",
  );
  return true;
}

/**
 * Stops idle workers for launches refused for memory, one at a time for the
 * whole supervisor. Launches refused together share a stop and try again
 * before another worker is chosen, so one stop can serve them all.
 */
export class IdleWorkerReclaimer {
  private inFlight: Promise<void> | undefined;
  /** Verified stops so far. */
  private reclaimed = 0;

  constructor(
    private readonly options: {
      processes: ReadonlyMap<string, Process>;
      minIdleMs: number;
      retryDelaysMs?: readonly number[];
    },
  ) {}

  /**
   * Runs one launch's admission steps, retrying a step that is refused for
   * memory. The bound covers the whole launch, however many steps it has. An
   * auxiliary launch never stops a session or waits for one to stop.
   *
   * `step` must refuse before any effect, since it is retried unchanged.
   * `beforeRetry` runs before each retry, because the caller's authority may
   * have ended while the launch waited.
   */
  admission(launch: {
    admissionTier: AdmissionTier;
    beforeRetry?: () => void | Promise<void>;
  }): <T>(step: () => T | Promise<T>) => Promise<T> {
    const { admissionTier, beforeRetry } = launch;
    let remaining = admissionTier === "auxiliary" ? 0 : MAX_RECLAIMS_PER_LAUNCH;

    return async (step) => {
      let reclaimedBefore = this.reclaimed;
      let refusal: ProviderMemoryCapacityError;
      try {
        return await step();
      } catch (error) {
        if (!(error instanceof ProviderMemoryCapacityError)) throw error;
        refusal = error;
      }
      while (remaining > 0) {
        // Memory freed since the refused step began may already be enough.
        if (this.inFlight || this.reclaimed === reclaimedBefore) {
          const stop =
            this.inFlight ?? this.stopIdleWorker(admissionTier, refusal);
          if (!stop) break;
          await stop;
        }
        remaining--;
        if (this.reclaimed === reclaimedBefore) continue;
        for (const delayMs of this.options.retryDelaysMs ?? RETRY_DELAYS_MS) {
          if (delayMs) await delay(delayMs);
          await beforeRetry?.();
          reclaimedBefore = this.reclaimed;
          try {
            return await step();
          } catch (error) {
            if (!(error instanceof ProviderMemoryCapacityError)) throw error;
            refusal = error;
          }
        }
      }
      throw refusal;
    };
  }

  private stopIdleWorker(
    admissionTier: AdmissionTier,
    refusal: ProviderMemoryCapacityError,
  ): Promise<void> | undefined {
    const { processes, minIdleMs } = this.options;
    const reclaimable = [...processes.values()].filter((process) =>
      isReclaimable(process, minIdleMs),
    );
    const preferred = reclaimable.filter((process) =>
      isPreferredFor(refusal, process),
    );
    const candidate =
      longestIdleWorker(preferred, minIdleMs) ??
      longestIdleWorker(reclaimable, minIdleMs);
    if (!candidate) return undefined;
    // Settles after the assignment below even if the stop ends at once.
    this.inFlight = reclaim(candidate, admissionTier)
      .then((verified) => {
        if (verified) this.reclaimed++;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
}
