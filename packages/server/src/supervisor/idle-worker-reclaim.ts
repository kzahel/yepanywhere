import { setTimeout as delay } from "node:timers/promises";
import { getLogger } from "../logging/logger.js";
import {
  type AdmissionTier,
  ProviderMemoryCapacityError,
} from "../sdk/providers/provider-memory-budget.mjs";
import type { Process } from "./Process.js";

/** Most idle workers one refused launch may stop. */
export const MAX_RECLAIMS_PER_LAUNCH = 4;
/**
 * Waits before each retry after a stop. A host can charge a worker briefly
 * after its process exits, and memory samples are shared for one second;
 * giving up sooner would stop another worker for memory already freed.
 */
const RETRY_DELAYS_MS = [0, 300, 900];

/** The worker idle longest, at least `minIdleMs`; never one awaiting input. */
export function longestIdleWorker(
  processes: Iterable<Process>,
  minIdleMs: number,
): Process | undefined {
  let oldest: Process | undefined;
  let oldestIdleTime = 0;
  const now = Date.now();

  for (const process of processes) {
    // Only preempt idle processes, not waiting-input
    if (process.state.type !== "idle") continue;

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

async function reclaim(process: Process, admissionTier: AdmissionTier) {
  const context = {
    sessionId: process.sessionId,
    processId: process.id,
    projectId: process.projectId,
    provider: process.provider,
    admissionTier,
  };
  if (!process.viewerLifecycle.reapNow()) return false;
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
    return false;
  }
  getLogger().info(
    { event: "idle_worker_reclaimed", ...context },
    "Stopped an idle, unviewed worker to free memory for a launch",
  );
  return true;
}

/**
 * Runs one launch's admission steps, stopping idle workers when a step is
 * refused for memory. The bound covers the whole launch, however many steps
 * it has. An auxiliary launch never stops a session.
 *
 * `step` must refuse before any effect, since it is retried unchanged.
 */
export function memoryReclaimingAdmission(options: {
  processes: ReadonlyMap<string, Process>;
  admissionTier: AdmissionTier;
  minIdleMs: number;
  retryDelaysMs?: readonly number[];
}): <T>(step: () => T | Promise<T>) => Promise<T> {
  const { processes, admissionTier, minIdleMs } = options;
  const retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  let remaining = admissionTier === "auxiliary" ? 0 : MAX_RECLAIMS_PER_LAUNCH;

  return async (step) => {
    let refusal: ProviderMemoryCapacityError;
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof ProviderMemoryCapacityError)) throw error;
      refusal = error;
    }
    while (remaining > 0) {
      const candidate = longestIdleWorker(
        [...processes.values()].filter((process) =>
          isReclaimable(process, minIdleMs),
        ),
        minIdleMs,
      );
      if (!candidate) break;
      remaining--;
      if (!(await reclaim(candidate, admissionTier))) continue;
      for (const delayMs of retryDelaysMs) {
        if (delayMs) await delay(delayMs);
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
