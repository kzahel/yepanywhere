import { getLogger } from "../logging/logger.js";
import type { Process } from "./Process.js";
import type { WorkerQueue } from "./WorkerQueue.js";
import { processHasActiveWork } from "./restart-work.js";
import {
  SessionMaintenanceScheduler,
  earliestDueAt,
} from "./sessionMaintenanceSchedule.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type {
  SessionLivenessProbeStatus,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";

/**
 * Fallback cadence for patient work that cannot prove a later deadline —
 * an unverified liveness status or an entry waiting on a state change. It is the interval the deadline
 * scheduler replaced, so no situation sweeps more often than it used to.
 */
const MAINTENANCE_RECHECK_MS = 30 * 1000;
const QUIET_RESET_PROBE_STATUSES: ReadonlySet<SessionLivenessProbeStatus> =
  new Set(["active", "idle", "waiting-input"]);

function parseFiniteIsoMs(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function getQuietResetAtMs(
  liveness: SessionLivenessSnapshot,
  fallbackMs: number,
): number {
  const candidateTimes = [
    parseFiniteIsoMs(liveness.lastVerifiedIdleAt),
    parseFiniteIsoMs(liveness.lastVerifiedProgressAt),
    parseFiniteIsoMs(liveness.lastProviderMessageAt),
    parseFiniteIsoMs(liveness.lastRawProviderEventAt),
    liveness.lastLivenessProbeStatus &&
    QUIET_RESET_PROBE_STATUSES.has(liveness.lastLivenessProbeStatus)
      ? parseFiniteIsoMs(liveness.lastLivenessProbeAt)
      : null,
  ].filter((ms): ms is number => ms !== null);

  return candidateTimes.length > 0
    ? Math.max(...candidateTimes, fallbackMs)
    : fallbackMs;
}

export interface PatientQueueHost
  extends Pick<SupervisorOptions, "sessionQueuePersistenceService"> {
  processes: ReadonlyMap<string, Process>;
  workerQueue: Pick<WorkerQueue, "length">;
  isAutomationPausedUntilUserTurn(sessionId: string): boolean;
  maybeRunPatientCompactionGate(process: Process): Promise<void>;
  emitWorkerActivity(): void;
}

/**
 * Delivers patient queued messages once their session has been verifiably
 * quiet long enough. Owns the single maintenance deadline and the one-shot
 * re-check of each process that still holds patient entries.
 */
export class PatientQueueMaintenance {
  /**
   * One-shot patient-queue re-checks keyed by process id. Bounded: armed only
   * while a process holds patient deferred entries; cleared on unregister.
   */
  private readonly patientCheckTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly maintenanceScheduler: SessionMaintenanceScheduler;
  private stopped = false;

  constructor(private readonly host: PatientQueueHost) {
    this.maintenanceScheduler = new SessionMaintenanceScheduler({
      sweep: (now) => this.runMaintenanceSweep(now),
      errorRetryMs: MAINTENANCE_RECHECK_MS,
    });
  }

  /** Clear every timer, then join a sweep already running. */
  stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.patientCheckTimers.values()) clearTimeout(timer);
    this.patientCheckTimers.clear();
    return this.maintenanceScheduler.stopAndDrain();
  }

  forgetProcess(processId: string): void {
    const patientTimer = this.patientCheckTimers.get(processId);
    if (patientTimer) {
      clearTimeout(patientTimer);
      this.patientCheckTimers.delete(processId);
    }
  }

  /** Sweep within the fallback cadence, whatever the queues hold now. */
  requestFallbackSweep(): void {
    this.maintenanceScheduler.requestSweepWithin(MAINTENANCE_RECHECK_MS);
  }

  /**
   * One patient-maintenance generation. Every source reports the earliest instant it
   * could next need attention; the scheduler arms one timer for the earliest
   * of them. Returns null only when nothing on this server can become due
   * without an event, in which case no timer is armed at all.
   */
  private async runMaintenanceSweep(now: number): Promise<number | null> {
    if (this.stopped) return null;
    const log = getLogger();
    let dueAtMs: number | null = null;

    for (const process of this.host.processes.values()) {
      if (this.stopped) return null;
      if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) {
        continue;
      }
      const patient = this.queuePatientDeferredMessagesForProcess(
        process,
        now,
        log,
      );
      dueAtMs = earliestDueAt(dueAtMs, patient.dueAtMs);
    }

    return dueAtMs;
  }

  /**
   * Re-plan patient deadlines after a state or liveness change. The
   * request never asks for a sweep sooner than the fallback recheck, so event
   * churn cannot increase patient-check frequency beyond that bound.
   */
  requestMaintenanceSweep(): void {
    if (this.stopped) return;
    if (this.maintenanceScheduler.isArmedWithin(MAINTENANCE_RECHECK_MS)) return;
    if (!this.hasPatientMaintenanceWork()) return;
    this.maintenanceScheduler.requestSweepWithin(MAINTENANCE_RECHECK_MS);
  }

  private hasPatientMaintenanceWork(): boolean {
    for (const process of this.host.processes.values()) {
      if (process.hasPatientDeferredMessages()) return true;
    }
    return false;
  }

  getMaintenanceScheduleMetrics(): ReturnType<
    SessionMaintenanceScheduler["getMetrics"]
  > {
    return this.maintenanceScheduler.getMetrics();
  }

  private queuePatientDeferredMessagesForProcess(
    process: Process,
    now: number,
    log: ReturnType<typeof getLogger>,
  ): { promoted: boolean; dueAtMs: number | null } {
    if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) {
      return { promoted: false, dueAtMs: null };
    }
    if (!process.hasPatientDeferredMessages()) {
      return { promoted: false, dueAtMs: null };
    }
    // Patient entries exist but the process is not in a shape that can accept
    // them. Only a state change resolves that, so keep the fallback cadence
    // rather than inventing a deadline for it.
    const blocked = { promoted: false, dueAtMs: now + MAINTENANCE_RECHECK_MS };
    if (
      process.isTerminated ||
      process.state.type !== "idle" ||
      process.queueDepth > 0 ||
      process.isProcessAlive === false
    ) {
      return blocked;
    }

    const liveness = process.getLivenessSnapshot(new Date(now));
    if (liveness.derivedStatus !== "verified-idle") {
      return blocked;
    }

    const fallbackMs = process.state.since.getTime();
    const quietSinceMs = getQuietResetAtMs(liveness, fallbackMs);
    if (!Number.isFinite(quietSinceMs)) {
      return blocked;
    }

    // Each patient entry carries its own patience window (seconds of
    // verified quiet); promote the elapsed ones and schedule a precise
    // re-check for the shortest remaining wait.
    const { promoted, nextPatienceMsRemaining } =
      process.promoteEligiblePatientDeferredMessages({ quietSinceMs, now });

    if (nextPatienceMsRemaining !== null) {
      this.schedulePatientDeferredCheck(process, nextPatienceMsRemaining);
    }

    if (!promoted) {
      void this.host.maybeRunPatientCompactionGate(process);
      // The remaining entries own a precise one-shot re-check of their own.
      return {
        promoted: false,
        dueAtMs: nextPatienceMsRemaining === null ? blocked.dueAtMs : null,
      };
    }

    log.info(
      {
        event: "patient_deferred_messages_promoted",
        sessionId: process.sessionId,
        processId: process.id,
        projectId: process.projectId,
        quietMs: Math.max(0, now - quietSinceMs),
        quietSince: new Date(quietSinceMs).toISOString(),
        livenessStatus: liveness.derivedStatus,
      },
      `Promoted patient deferred messages for session: ${process.sessionId}`,
    );
    // Promotion put the process back in turn; its own state change and any
    // remaining patient entry's one-shot check drive what comes next.
    return { promoted: true, dueAtMs: null };
  }

  /**
   * Arm (or re-arm) the one-shot patient-queue re-check for a process. The
   * check itself re-derives eligibility and re-arms only while patient
   * entries remain, so the timer cannot become a standing poll.
   */
  schedulePatientDeferredCheck(process: Process, delayMs: number): void {
    if (this.stopped) return;
    const existing = this.patientCheckTimers.get(process.id);
    if (existing) {
      clearTimeout(existing);
    }
    const delay = Math.max(250, Math.min(delayMs, 60 * 60 * 1000));
    const timer = setTimeout(() => {
      this.patientCheckTimers.delete(process.id);
      if (!this.host.processes.has(process.id)) {
        return;
      }
      this.queuePatientDeferredMessagesForProcess(
        process,
        Date.now(),
        getLogger(),
      );
    }, delay);
    timer.unref();
    this.patientCheckTimers.set(process.id, timer);
  }

  async preserveRestartablePatientQueuesForRestart(): Promise<number> {
    if (
      !this.host.sessionQueuePersistenceService ||
      this.host.workerQueue.length > 0
    ) {
      return 0;
    }

    const processes = Array.from(this.host.processes.values()).filter(
      (process) => !process.isTerminated,
    );
    if (processes.some(processHasActiveWork)) {
      return 0;
    }
    if (
      processes.some(
        (process) =>
          process.queueDepth > 0 || process.hasVolatileDeferredMessages(),
      )
    ) {
      return 0;
    }

    let preservedCount = 0;
    for (const process of processes) {
      preservedCount +=
        await process.preservePatientDeferredMessagesForRestart();
    }
    if (preservedCount > 0) {
      this.host.emitWorkerActivity();
    }
    return preservedCount;
  }
}
