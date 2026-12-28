import type {
  DevDependencyDrift,
  DevReloadFailure,
  SafeRestartBlocker,
  SafeRestartChangedEvent,
  SafeRestartPreservedWork,
  SafeRestartState,
  SafeRestartStatus,
} from "@yep-anywhere/shared/safe-restart";
import {
  getDevDependencyDriftAsync,
  getLatestDevDependencyDrift,
  readDevDependencyDrift,
  staleDependenciesFailure,
} from "../dev-reload-dependencies.js";
import { DevReloadRejected } from "../dev-wrapper-client.js";
import type { EventBus } from "../watcher/EventBus.js";

export interface SafeRestartWorkerActivity {
  activeWorkers: number;
  interruptibleSessionCount?: number;
  queueLength: number;
  queuedSessionMessageCount?: number;
  hasActiveWork: boolean;
}

export interface SafeRestartServiceOptions {
  eventBus: EventBus;
  getWorkerActivity: () => SafeRestartWorkerActivity;
  getPreservedWork?: () => SafeRestartPreservedWork[];
  preparePreservedWork?: () => Promise<void> | void;
  cancelPreservedWork?: () => void;
  restart: (
    canCommit: () => boolean,
  ) => Promise<boolean> | Promise<void> | boolean | void;
  pauseProjectQueueDispatch?: () => Promise<boolean> | boolean;
  resumeProjectQueueDispatch?: () => Promise<void>;
  now?: () => Date;
}

const RELEVANT_EVENT_TYPES = new Set([
  "worker-activity-changed",
  "queue-request-added",
  "queue-request-removed",
  "queue-position-changed",
  "session-queue-persistence-changed",
]);
/** One pass over a schedule's blockers. Events during it can call for another. */
interface Evaluation {
  done: Promise<void>;
  reevaluate: boolean;
  inputsChanged: boolean;
}

const HANDOFF_RETRY_BASE_MS = 1_000;
const MAX_HANDOFF_RETRIES = 5;

export class SafeRestartService {
  private readonly eventBus: EventBus;
  private readonly getWorkerActivity: () => SafeRestartWorkerActivity;
  private readonly getPreservedWorkSnapshot:
    | (() => SafeRestartPreservedWork[])
    | undefined;
  private readonly preparePreservedWork?: () => Promise<void> | void;
  private readonly cancelPreservedWork?: () => void;
  private readonly restart: SafeRestartServiceOptions["restart"];
  private readonly pauseProjectQueueDispatch?: () => Promise<boolean> | boolean;
  private readonly resumeProjectQueueDispatch?: () => Promise<void>;
  private readonly now: () => Date;
  private readonly unsubscribe: () => void;

  private status: SafeRestartStatus = "idle";
  private scheduledAt: string | undefined;
  private updatedAt: string;
  private restartTriggered = false;
  private projectQueuePausedBySchedule = false;
  /** Identifies the current schedule; cancelling or disposing aborts it. */
  private activeSchedule: AbortController | undefined;
  /** Belongs to `activeSchedule`. */
  private evaluation: Evaluation | undefined;
  private queueWork: Promise<unknown> = Promise.resolve();
  private handoffRetries = 0;
  private handoffRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private preflightFailure?: DevReloadFailure;

  constructor(options: SafeRestartServiceOptions) {
    this.eventBus = options.eventBus;
    this.getWorkerActivity = options.getWorkerActivity;
    this.getPreservedWorkSnapshot = options.getPreservedWork;
    this.preparePreservedWork = options.preparePreservedWork;
    this.cancelPreservedWork = options.cancelPreservedWork;
    this.restart = options.restart;
    this.pauseProjectQueueDispatch = options.pauseProjectQueueDispatch;
    this.resumeProjectQueueDispatch = options.resumeProjectQueueDispatch;
    this.now = options.now ?? (() => new Date());
    this.updatedAt = this.timestamp();
    this.unsubscribe = this.eventBus.subscribe((event) => {
      if (event.type === "source-change") {
        if (event.target !== "backend" && !this.preflightFailure) return;
        if (this.evaluation) this.evaluation.inputsChanged = true;
        this.preflightFailure = undefined;
        this.handoffRetries = 0;
        if (this.status === "idle" && event.dependencyDrift !== undefined) {
          this.updatedAt = this.timestamp();
          this.emitChange();
          return;
        }
      } else if (!RELEVANT_EVENT_TYPES.has(event.type)) return;
      if (this.evaluation) this.evaluation.reevaluate = true;
      else void this.evaluateAndMaybeRestart();
    });
  }

  dispose(): void {
    this.disposed = true;
    this.activeSchedule?.abort();
    this.unsubscribe();
    this.cancelHandoffRetry();
  }

  async readState(): Promise<SafeRestartState> {
    await readDevDependencyDrift();
    return this.getState();
  }

  /** State from the latest finished dependency check. */
  getState(): SafeRestartState {
    const drift = getLatestDevDependencyDrift();
    const blockers = this.getBlockers(drift);
    const preserved = this.getPreservedWork();
    const state: SafeRestartState = {
      status: this.status,
      blockers,
      reloadFailure: drift
        ? staleDependenciesFailure(drift)
        : this.preflightFailure,
      canRestartNow: blockers.length === 0,
      updatedAt: this.updatedAt,
    };
    if (preserved.length > 0) {
      state.preserved = preserved;
    }
    if (this.scheduledAt) {
      state.scheduledAt = this.scheduledAt;
    }
    return state;
  }

  async schedule(): Promise<SafeRestartState> {
    if (this.disposed) return this.getState();
    this.preflightFailure = undefined;
    this.handoffRetries = 0;
    if (this.status === "idle") {
      this.activeSchedule = new AbortController();
      const { signal } = this.activeSchedule;
      this.status = "scheduled";
      this.scheduledAt = this.timestamp();
      this.updatedAt = this.scheduledAt;
      await this.inQueueOrder(async () => {
        if (signal.aborted) return;
        this.projectQueuePausedBySchedule =
          (await this.pauseProjectQueueDispatch?.()) ?? false;
      });
      if (signal.aborted) return this.getState();
      this.emitChange();
    }

    await this.evaluateAndMaybeRestart();
    return this.getState();
  }

  async cancel(): Promise<SafeRestartState> {
    if (this.status !== "scheduled") {
      return this.readState();
    }

    this.activeSchedule?.abort();
    this.activeSchedule = undefined;
    this.evaluation = undefined;
    this.status = "idle";
    this.preflightFailure = undefined;
    this.scheduledAt = undefined;
    this.updatedAt = this.timestamp();
    this.restartTriggered = false;
    this.cancelHandoffRetry();
    await this.inQueueOrder(async () => {
      if (this.projectQueuePausedBySchedule) {
        await this.resumeProjectQueueDispatch?.();
      }
      this.projectQueuePausedBySchedule = false;
      this.cancelPreservedWork?.();
    });
    this.emitChange();
    return this.getState();
  }

  /**
   * Keeps a cancelled schedule's queue pause, preservation and their undoing
   * from interleaving with those of the schedule that replaces it.
   */
  private inQueueOrder<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queueWork.then(work);
    this.queueWork = result.catch(() => {});
    return result;
  }

  private getBlockers(
    drift: DevDependencyDrift | undefined,
  ): SafeRestartBlocker[] {
    const activity = this.getWorkerActivity();
    const interruptibleSessionCount =
      typeof activity.interruptibleSessionCount === "number" &&
      Number.isFinite(activity.interruptibleSessionCount)
        ? Math.max(0, activity.interruptibleSessionCount)
        : activity.hasActiveWork
          ? Math.max(0, activity.activeWorkers)
          : 0;
    const queuedSessionMessageCount = Math.max(
      0,
      activity.queuedSessionMessageCount ?? activity.queueLength,
    );
    const blockers: SafeRestartBlocker[] = [];
    if (interruptibleSessionCount > 0) {
      blockers.push({
        type: "active-sessions",
        count: interruptibleSessionCount,
      });
    }
    if (queuedSessionMessageCount > 0) {
      blockers.push({
        type: "session-queue",
        count: queuedSessionMessageCount,
      });
    }
    if (drift)
      blockers.push({ type: "stale-dependencies", count: drift.issues.length });
    else if (this.preflightFailure)
      blockers.push({ type: "reload-preflight", count: 1 });
    return blockers;
  }

  private getPreservedWork(): SafeRestartPreservedWork[] {
    if (!this.getPreservedWorkSnapshot) return [];
    try {
      return this.getPreservedWorkSnapshot()
        .map((item) => ({
          type: item.type,
          count:
            typeof item.count === "number" && Number.isFinite(item.count)
              ? Math.max(0, item.count)
              : 0,
        }))
        .filter((item) => item.count > 0);
    } catch (error) {
      console.warn(
        "[SafeRestartService] Failed to read preserved restart work:",
        error,
      );
      return [];
    }
  }

  private evaluateAndMaybeRestart(): Promise<void> {
    const signal = this.activeSchedule?.signal;
    if (!signal || signal.aborted) return Promise.resolve();
    if (this.evaluation) return this.evaluation.done;
    const evaluation: Evaluation = {
      done: Promise.resolve(),
      reevaluate: false,
      inputsChanged: false,
    };
    this.evaluation = evaluation;
    evaluation.done = this.evaluateAndMaybeRestartOnce(
      evaluation,
      signal,
    ).finally(() => {
      // A cancelled evaluation can outlast the start of its replacement.
      if (this.evaluation !== evaluation) return;
      this.evaluation = undefined;
      if (evaluation.reevaluate && this.status === "scheduled")
        void this.evaluateAndMaybeRestart();
    });
    return evaluation.done;
  }

  /** After each await, an aborted `signal` means the schedule is gone. */
  private async evaluateAndMaybeRestartOnce(
    evaluation: Evaluation,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.status !== "scheduled" || this.restartTriggered) return;
    this.cancelHandoffRetry();

    this.updatedAt = this.timestamp();
    if (this.preflightFailure || (await this.checkDependencies(signal))) {
      if (!signal.aborted) this.emitChange();
      return;
    }
    if (signal.aborted) return;
    await this.inQueueOrder(async () => {
      if (signal.aborted) return;
      try {
        await this.preparePreservedWork?.();
      } catch (error) {
        console.warn(
          "[SafeRestartService] Failed to prepare preserved restart work:",
          error,
        );
      }
    });
    if (signal.aborted) return;
    const blockers = this.getBlockers(getLatestDevDependencyDrift());
    if (blockers.length > 0) {
      this.emitChange();
      return;
    }

    this.status = "restarting";
    this.restartTriggered = true;
    this.updatedAt = this.timestamp();
    this.emitChange();
    try {
      const committed = await this.restart(
        // The write fence allows no await here. The wrapper checks the
        // current files itself before it asks.
        () =>
          !signal.aborted &&
          this.getBlockers(getLatestDevDependencyDrift()).length === 0,
      );
      if (committed !== false) return;
    } catch (error) {
      this.recordHandoffFailure(error, evaluation);
    }
    if (signal.aborted) return;
    this.status = "scheduled";
    this.restartTriggered = false;
    this.updatedAt = this.timestamp();
    this.emitChange();
    const drift = await this.checkDependencies(signal);
    if (signal.aborted) return;
    if (drift) this.emitChange();
    if (this.getBlockers(drift).length === 0) this.scheduleHandoffRetry();
  }

  /** The current files' drift, or nothing once the schedule is gone. */
  private async checkDependencies(
    signal: AbortSignal,
  ): Promise<DevDependencyDrift | undefined> {
    try {
      return await getDevDependencyDriftAsync(signal);
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
    }
  }

  private recordHandoffFailure(error: unknown, evaluation: Evaluation): void {
    if (!(error instanceof DevReloadRejected)) {
      console.warn("[SafeRestartService] Restart handoff failed:", error);
      return;
    }
    if (
      ["backend-preflight-failed", "client-build-failed"].includes(
        error.failure.code,
      ) &&
      !evaluation.inputsChanged
    )
      this.preflightFailure = error.failure;
  }

  private scheduleHandoffRetry(): void {
    if (this.disposed || this.handoffRetries >= MAX_HANDOFF_RETRIES) return;
    const delay = HANDOFF_RETRY_BASE_MS * 2 ** this.handoffRetries++;
    this.handoffRetryTimer = setTimeout(() => {
      this.handoffRetryTimer = undefined;
      void this.evaluateAndMaybeRestart();
    }, delay);
    this.handoffRetryTimer.unref?.();
  }

  private cancelHandoffRetry(): void {
    clearTimeout(this.handoffRetryTimer);
    this.handoffRetryTimer = undefined;
  }

  private emitChange(): void {
    const event: SafeRestartChangedEvent = {
      type: "safe-restart-changed",
      state: this.getState(),
      timestamp: this.timestamp(),
    };
    this.eventBus.emit(event);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}
