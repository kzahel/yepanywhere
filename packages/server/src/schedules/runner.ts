import { randomUUID } from "node:crypto";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import { getLogger } from "../logging/logger.js";
import { MAX_LATE_MS, nextCronRun } from "./cron.js";
import {
  ScheduleStoreError,
  type ScheduleRunOutcome,
  type ScheduleStore,
} from "./store.js";
import type { Schedule, ScheduleDispatcher, ScheduleRun } from "./types.js";

export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface ScheduleRunnerOptions {
  store: ScheduleStore;
  dispatcher: ScheduleDispatcher;
  now?: () => number;
  scheduleTimeout?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  clearScheduleTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  isRunActive?: (dispatch: {
    sessionId: string | null;
    receiptId: string | null;
  }) => Promise<boolean> | boolean;
  maxLateMs?: number;
}

export class ScheduleRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  // Entries live only for the overlap probe and dispatch they own.
  private readonly inFlight = new Map<string, Promise<ScheduleRun>>();
  private running = false;
  private generation = 0;
  private readonly now: () => number;
  private readonly scheduleTimeout: NonNullable<
    ScheduleRunnerOptions["scheduleTimeout"]
  >;
  private readonly clearScheduleTimeout: NonNullable<
    ScheduleRunnerOptions["clearScheduleTimeout"]
  >;
  private readonly maxLateMs: number;
  private readonly store: ScheduleStore;

  constructor(private readonly options: ScheduleRunnerOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.scheduleTimeout =
      options.scheduleTimeout ??
      ((callback, delayMs) =>
        runOutsideRequestContext(() => setTimeout(callback, delayMs)));
    this.clearScheduleTimeout = options.clearScheduleTimeout ?? clearTimeout;
    this.maxLateMs = options.maxLateMs ?? MAX_LATE_MS;
    if (!Number.isSafeInteger(this.maxLateMs) || this.maxLateMs < 0) {
      throw new RangeError(
        "Schedule lateness limit must be a nonnegative integer",
      );
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    try {
      await this.reconcile(generation);
    } catch (error) {
      if (this.generation === generation) this.stop();
      throw error;
    }
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.clearTimer();
  }

  async idle(): Promise<void> {
    await Promise.allSettled(this.inFlight.values());
  }

  /** Call after committing schedule CRUD to recompute the single deadline. */
  reschedule(): void {
    this.clearTimer();
    if (!this.running) return;
    const dueAt = this.store.getNextDueActive()?.nextRunAt;
    if (dueAt === null || dueAt === undefined) return;

    const delayMs = Date.parse(dueAt) - this.now();
    const generation = this.generation;
    const timer = this.scheduleTimeout(
      () => {
        if (this.generation !== generation || this.timer !== timer) return;
        this.timer = null;
        void this.reconcile(generation).catch((error: unknown) => {
          if (this.generation === generation) this.stop();
          getLogger().error(
            { err: error },
            "Schedule runner reconciliation failed",
          );
        });
      },
      Math.max(1, Math.min(delayMs, MAX_TIMEOUT_MS)),
    );
    this.timer = timer;
  }

  async runNow(scheduleId: string): Promise<ScheduleRun> {
    if (!this.running) throw new Error("Schedule runner is stopped");
    const schedule = this.store.get(scheduleId);
    if (!schedule)
      throw new ScheduleStoreError("schedule_not_found", "Schedule not found");
    const at = new Date(this.now()).toISOString();
    const run = this.makeRun(schedule, "manual", at, at);
    if (this.inFlight.has(schedule.id)) {
      const skipped = this.store.recordRun({
        ...run,
        status: "skipped_overlap",
        finishedAt: at,
      });
      this.store.pruneOldRuns(schedule.id);
      return skipped;
    }
    this.store.recordRun(run);
    return this.dispatch(schedule, run, this.generation);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.clearScheduleTimeout(this.timer);
    this.timer = null;
  }

  private async reconcile(generation: number): Promise<void> {
    const due = this.store.listDueActive(new Date(this.now()).toISOString());
    const runs = due.map((schedule) => this.runScheduled(schedule, generation));
    if (this.generation === generation) this.reschedule();
    await Promise.all(runs);
  }

  private async runScheduled(
    schedule: Schedule,
    generation: number,
  ): Promise<void> {
    if (this.generation !== generation || schedule.nextRunAt === null) return;
    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    const dueMs = Date.parse(schedule.nextRunAt);
    if (dueMs > nowMs) return;
    const run = this.makeRun(schedule, "scheduled", schedule.nextRunAt, at);
    if (nowMs - dueMs > this.maxLateMs) {
      run.status = "missed";
      run.finishedAt = at;
      run.errorCode = "missed_deadline";
      run.errorMessage = `Scheduled time passed while server was offline or delayed beyond ${this.maxLateMs / 1_000}s`;
    } else if (this.inFlight.has(schedule.id)) {
      run.status = "skipped_overlap";
      run.finishedAt = at;
    }

    const when = schedule.when;
    const next =
      when.kind === "cron"
        ? nextCronRun(when.expression, when.timezone, Math.max(nowMs, dueMs))
        : null;
    const claimed = this.store.updateAfterTick(run, {
      nextRunAt: next === null ? null : new Date(next).toISOString(),
      state: next === null ? "completed" : "active",
    });
    if (!claimed) return;
    if (run.finishedAt === null) await this.dispatch(schedule, run, generation);
    else this.store.pruneOldRuns(schedule.id);
  }

  private dispatch(
    schedule: Schedule,
    run: ScheduleRun,
    generation: number,
  ): Promise<ScheduleRun> {
    const pending = this.dispatchOutcome(schedule, run, generation)
      .then((outcome) => {
        const result = this.store.completeRun(run.id, outcome) ?? {
          ...run,
          ...outcome,
        };
        this.store.pruneOldRuns(schedule.id);
        return result;
      })
      .finally(() => this.inFlight.delete(schedule.id));
    this.inFlight.set(schedule.id, pending);
    return pending;
  }

  private async dispatchOutcome(
    schedule: Schedule,
    run: ScheduleRun,
    generation: number,
  ): Promise<ScheduleRunOutcome> {
    const finishedAt = () => new Date(this.now()).toISOString();
    try {
      const isRunActive = this.options.isRunActive;
      if (isRunActive) {
        const previous = this.store.getLastDispatch(schedule.id);
        if (previous && (await isRunActive(previous))) {
          return { status: "skipped_overlap", finishedAt: finishedAt() };
        }
      }
      if (this.generation !== generation) {
        return {
          status: "failed",
          finishedAt: finishedAt(),
          errorCode: "scheduler_stopped",
          errorMessage: "The schedule runner stopped before dispatch",
        };
      }
      const { sessionId, receiptId } = await this.options.dispatcher(
        schedule,
        run,
      );
      return {
        status: "dispatched",
        finishedAt: finishedAt(),
        targetSessionId: sessionId ?? null,
        receiptId: receiptId ?? null,
      };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      return {
        status: "failed",
        finishedAt: finishedAt(),
        errorCode:
          typeof code === "string" && /^[a-z_]{1,64}$/.test(code)
            ? code
            : "dispatch_failed",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private makeRun(
    schedule: Schedule,
    trigger: ScheduleRun["trigger"],
    scheduledAt: string,
    startedAt: string,
  ): ScheduleRun {
    return {
      id: randomUUID(),
      scheduleId: schedule.id,
      scheduleRevision: schedule.revision,
      trigger,
      scheduledAt,
      startedAt,
      finishedAt: null,
      status: "dispatched",
      targetSessionId: null,
      receiptId: null,
      errorCode: null,
      errorMessage: null,
    };
  }
}
