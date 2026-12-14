import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_LATE_MS,
  MAX_TIMEOUT_MS,
  type ScheduleDispatcher,
  ScheduleRunner,
  type ScheduleRunnerOptions,
  ScheduleStore,
  type ScheduleWhen,
} from "../../src/schedules/index.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";

const origin = Date.parse("2026-03-01T00:00:00Z");
const minute = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const once = (ms: number): ScheduleWhen => ({ kind: "once", at: iso(ms) });
const cron: ScheduleWhen = {
  kind: "cron",
  expression: "*/5 * * * *",
  timezone: "UTC",
};

describe("ScheduleRunner with durable storage", () => {
  let database: SqliteDatabase;
  let store: ScheduleStore;
  let runner: ScheduleRunner;
  let dispatcher: ReturnType<typeof vi.fn<ScheduleDispatcher>>;

  function create(
    id: string,
    when: ScheduleWhen,
    state: "active" | "paused" = "active",
  ) {
    return store.create({
      id,
      name: id,
      reason: "Routine",
      when,
      state,
      target: {
        kind: "new_session",
        projectId: "project-1",
        provider: "codex",
        prompt: "Review",
        permissionMode: "default",
      },
    });
  }

  function newRunner(options: Partial<ScheduleRunnerOptions> = {}) {
    runner = new ScheduleRunner({ store, dispatcher, ...options });
    return runner;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: origin });
    database = openSqliteOrThrow(":memory:");
    database.exec("PRAGMA foreign_keys = ON");
    migrateDiscoveryDatabase(database);
    store = new ScheduleStore(database);
    dispatcher = vi.fn<ScheduleDispatcher>().mockResolvedValue({
      sessionId: "session",
      receiptId: "receipt",
    });
    newRunner();
  });

  afterEach(() => {
    runner.stop();
    store.close();
    database.close();
    vi.useRealTimers();
  });

  it("reconciles startup deadlines once, without late dispatch or recurring backfill", async () => {
    create("once", once(origin + minute));
    create("cron", cron);
    vi.setSystemTime(origin + 17 * minute);
    await runner.start();
    expect(dispatcher).not.toHaveBeenCalled();
    expect(store.get("once")).toMatchObject({
      state: "completed",
      nextRunAt: null,
      lastRunStatus: "missed",
      revision: 2,
    });
    expect(store.listRuns("once").items).toMatchObject([
      {
        trigger: "scheduled",
        status: "missed",
        scheduledAt: iso(origin + minute),
        startedAt: iso(origin + 17 * minute),
        finishedAt: iso(origin + 17 * minute),
        errorCode: "missed_deadline",
        errorMessage:
          "Scheduled time passed while server was offline or delayed beyond 60s",
      },
    ]);
    expect(store.get("cron")).toMatchObject({
      state: "active",
      nextRunAt: iso(origin + 20 * minute),
      lastRunStatus: "missed",
    });
    expect(store.listRuns("cron").items).toMatchObject([
      {
        status: "missed",
        scheduledAt: iso(origin + 5 * minute),
      },
    ]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * minute);
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(store.listRuns("cron").items[0]).toMatchObject({
      status: "dispatched",
      targetSessionId: "session",
      receiptId: "receipt",
      scheduleRevision: 2,
      scheduledAt: iso(origin + 20 * minute),
    });
  });

  it("arms one bounded timer, replaces it for CRUD, and clears it on stop", async () => {
    const scheduleTimeout = vi.fn(setTimeout);
    newRunner({ scheduleTimeout });
    create("far", once(origin + MAX_TIMEOUT_MS + minute));
    await runner.start();
    expect(scheduleTimeout.mock.lastCall?.[1]).toBe(MAX_TIMEOUT_MS);
    const near = create("near", once(origin));
    runner.reschedule();
    expect(scheduleTimeout.mock.lastCall?.[1]).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    store.pause(near.id);
    runner.reschedule();
    expect(scheduleTimeout.mock.lastCall?.[1]).toBe(MAX_TIMEOUT_MS);
    store.resume(near.id);
    runner.reschedule();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatcher.mock.calls[0]?.[0].id).toBe(near.id);
    runner.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS + minute);
    expect(dispatcher).toHaveBeenCalledTimes(1);
    await expect(runner.runNow(near.id)).rejects.toThrow(/stopped/);
  });

  it("dispatches at the exact late limit and persists dispatch failure", async () => {
    dispatcher.mockRejectedValueOnce(new Error("provider unavailable"));
    create("one", once(origin + minute));
    vi.setSystemTime(origin + minute + MAX_LATE_MS);
    await runner.start();
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(store.get("one")).toMatchObject({
      state: "completed",
      lastRunStatus: "failed",
    });
    expect(store.listRuns("one").items).toMatchObject([
      {
        status: "failed",
        errorCode: "dispatch_failed",
        errorMessage: "provider unavailable",
      },
    ]);
  });

  it("skips scheduled and manual overlaps without blocking other deadlines", async () => {
    create("recurring", cron);
    create("other", once(origin + 6 * minute));
    const delayed = Promise.withResolvers<{ sessionId: string }>();
    dispatcher.mockReturnValueOnce(delayed.promise);
    await runner.start();
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(store.get("recurring")?.nextRunAt).toBe(iso(origin + 10 * minute));
    expect(store.listRuns("recurring").items[0]).toMatchObject({
      finishedAt: null,
    });
    await expect(runner.runNow("recurring")).resolves.toMatchObject({
      trigger: "manual",
      status: "skipped_overlap",
    });
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(dispatcher.mock.calls.map(([schedule]) => schedule.id)).toEqual([
      "recurring",
      "other",
    ]);
    expect(store.listRuns("recurring").items[0]).toMatchObject({
      status: "skipped_overlap",
      trigger: "scheduled",
    });
    delayed.resolve({ sessionId: "first-session" });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getLastDispatch("recurring")?.sessionId).toBe("first-session");
    expect(store.get("recurring")?.lastRunStatus).toBe("skipped_overlap");
  });

  it("uses the last dispatched session after restarts and across skipped ticks", async () => {
    const isRunActive = vi
      .fn<NonNullable<ScheduleRunnerOptions["isRunActive"]>>()
      .mockReturnValue(true);
    newRunner({ isRunActive });
    create("recurring", cron);
    await runner.start();
    const deadline = store.get("recurring")?.nextRunAt;
    await expect(runner.runNow("recurring")).resolves.toMatchObject({
      status: "dispatched",
      trigger: "manual",
      targetSessionId: "session",
    });
    expect(store.get("recurring")?.nextRunAt).toBe(deadline);
    await expect(runner.runNow("recurring")).resolves.toMatchObject({
      status: "skipped_overlap",
      trigger: "manual",
    });
    isRunActive.mockClear();
    runner.stop();
    newRunner({ isRunActive });
    await runner.start();
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(isRunActive.mock.calls).toEqual([
      [{ sessionId: "session", receiptId: "receipt" }],
      [{ sessionId: "session", receiptId: "receipt" }],
    ]);
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(store.get("recurring")).toMatchObject({
      nextRunAt: iso(origin + 15 * minute),
      lastRunStatus: "skipped_overlap",
    });
  });

  it("materializes manual runs for paused and completed one-shots", async () => {
    create("paused", once(origin + minute), "paused");
    create("completed", once(origin + minute));
    vi.setSystemTime(origin + 10 * minute);
    await runner.start();
    for (const state of ["paused", "completed"]) {
      const before = store.get(state);
      const result = await runner.runNow(state);
      expect(result).toMatchObject({
        status: "dispatched",
        trigger: "manual",
        finishedAt: iso(origin + 10 * minute),
      });
      expect(store.get(state)).toMatchObject({
        state,
        nextRunAt: null,
        revision: before?.revision,
      });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prevents a pending overlap probe from dispatching after stop and restart", async () => {
    const probe = Promise.withResolvers<boolean>();
    const isRunActive = vi.fn(() => probe.promise);
    newRunner({ isRunActive });
    create("one", once(origin + minute));
    await runner.start();
    await runner.runNow("one");
    await vi.advanceTimersByTimeAsync(minute);
    expect(isRunActive).toHaveBeenCalledTimes(1);
    runner.stop();
    await runner.start();
    probe.resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher).toHaveBeenCalledTimes(1);
    expect(store.listRuns("one").items[0]).toMatchObject({
      status: "failed",
      errorCode: "scheduler_stopped",
      trigger: "scheduled",
    });
  });
});
