import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CreateSchedule,
  type ScheduleRun,
  ScheduleStore,
  ScheduleStoreError,
} from "../../src/schedules/index.js";
import {
  discoveryMigrationPrefix,
  migrateDiscoveryDatabase,
  openDiscoveryDatabase,
} from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";

const now = Date.parse("2026-01-01T00:00:00Z");
const deadline = "2026-01-01T01:00:00.000Z";
const base: CreateSchedule = {
  name: "Review",
  reason: "Daily review",
  when: { kind: "once", at: deadline },
  target: {
    kind: "existing_session",
    sessionId: "session-a",
    prompt: "Review",
  },
};
const scheduledRun = (scheduleId: string, id: string): ScheduleRun => ({
  id,
  scheduleId,
  scheduleRevision: 1,
  trigger: "scheduled",
  scheduledAt: deadline,
  startedAt: deadline,
  finishedAt: null,
  status: "dispatched",
  targetSessionId: null,
  receiptId: null,
  errorCode: null,
  errorMessage: null,
});

describe("schedule persistence", () => {
  let database: SqliteDatabase;
  let store: ScheduleStore;

  beforeEach(() => {
    database = openSqliteOrThrow(":memory:");
    database.exec("PRAGMA foreign_keys = ON");
    migrateDiscoveryDatabase(database);
    store = new ScheduleStore(database, {
      now: () => now,
      maxActiveSchedules: 1,
    });
  });

  afterEach(() => {
    store.close();
    database.close();
  });

  it("enforces the active limit across stores and releases capacity on pause or delete", () => {
    const other = new ScheduleStore(database, {
      now: () => now,
      maxActiveSchedules: 1,
    });
    try {
      const first = store.create({ ...base, createdBySessionId: "origin" });
      const paused = other.create({ ...base, state: "paused" });
      expect(first).toMatchObject({
        revision: 1,
        state: "active",
        nextRunAt: deadline,
        createdBySessionId: "origin",
      });
      expect(paused).toMatchObject({
        revision: 1,
        state: "paused",
        nextRunAt: null,
      });
      for (const mutate of [
        () => other.create(base),
        () => other.resume(paused.id),
      ]) {
        expect(mutate).toThrow(ScheduleStoreError);
        expect(mutate).toThrow(
          expect.objectContaining({ code: "schedule_limit_reached" }),
        );
      }
      expect(store.pause(first.id, 1)).toMatchObject({
        revision: 2,
        state: "paused",
        nextRunAt: null,
      });
      expect(other.resume(paused.id, 1)).toMatchObject({
        revision: 2,
        state: "active",
        nextRunAt: deadline,
      });
      expect(store.delete(paused.id)).toBe(true);
      expect(store.resume(first.id, 2)).toMatchObject({
        revision: 3,
        state: "active",
      });
      expect(() => other.update(first.id, { name: "stale" }, 2)).toThrow(
        expect.objectContaining({ code: "schedule_revision_conflict" }),
      );
      expect(
        other.update(first.id, { name: "New name", projectId: "project-1" }, 3),
      ).toMatchObject({
        name: "New name",
        projectId: "project-1",
        revision: 4,
        nextRunAt: deadline,
      });
      expect(store.getNextDueActive()?.id).toBe(first.id);
      expect(store.listDueActive("2026-01-01T00:59:59.999Z")).toEqual([]);
      expect(store.listDueActive(deadline).map(({ id }) => id)).toEqual([
        first.id,
      ]);
    } finally {
      other.close();
    }
  });

  it("pages tied timestamps by ID and filters both project and state", () => {
    for (const id of ["a", "b", "c"]) {
      store.create({ ...base, id, state: "paused", projectId: "project-1" });
    }
    store.create({ ...base, id: "z", projectId: "project-1" });
    store.create({ ...base, id: "x", state: "paused" });
    const options = {
      projectId: "project-1",
      state: "paused",
      limit: 2,
    } as const;
    const first = store.list(options);
    expect(first.items.map(({ id }) => id)).toEqual(["c", "b"]);
    expect(first.nextCursor).toBe("2");
    const second = store.list({
      ...options,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.items.map(({ id }) => id)).toEqual(["a"]);
    expect(second.nextCursor).toBeNull();
    expect(store.list({ projectId: null }).items.map(({ id }) => id)).toEqual([
      "x",
    ]);
  });

  it("rejects stale ticks and rolls back schedule completion when the run insert fails", () => {
    const schedule = store.create(base);
    const run = scheduledRun(schedule.id, "run-1");
    const completed = { state: "completed", nextRunAt: null } as const;
    store.recordRun(run);
    expect(() => store.updateAfterTick(run, completed)).toThrow();
    expect(store.get(schedule.id)).toMatchObject({
      state: "active",
      revision: 1,
      nextRunAt: deadline,
    });
    expect(
      store.updateAfterTick(
        { ...run, id: "run-2", scheduleRevision: 2 },
        completed,
      ),
    ).toBeUndefined();
    expect(
      store.updateAfterTick({ ...run, id: "run-2" }, completed),
    ).toMatchObject({ state: "completed", revision: 2, nextRunAt: null });
    expect(
      store.updateAfterTick({ ...run, id: "run-3" }, completed),
    ).toBeUndefined();
    store.completeRun("run-1", { status: "failed", finishedAt: deadline });
    expect(store.get(schedule.id)?.lastRunStatus).toBe("dispatched");
    store.completeRun("run-2", {
      status: "dispatched",
      finishedAt: deadline,
      targetSessionId: "session-b",
      receiptId: "receipt",
    });
    expect(store.getLastDispatch(schedule.id)?.sessionId).toBe("session-b");
    const listed = store.listRuns(schedule.id, { limit: 1 });
    expect(listed.items).toMatchObject([
      { id: "run-2", targetSessionId: "session-b", receiptId: "receipt" },
    ]);
    const remainder = store.listRuns(schedule.id, {
      cursor: listed.nextCursor ?? undefined,
    });
    expect(remainder.items.map(({ id }) => id)).toEqual(["run-1"]);
    expect(store.pruneOldRuns(schedule.id, 1)).toBe(1);
    expect(store.listRuns(schedule.id).items.map(({ id }) => id)).toEqual([
      "run-2",
    ]);
    store.delete(schedule.id);
    expect(store.listRuns(schedule.id).items).toEqual([]);
  });

  it("reuses statements for repeated reads and writes under the runtime ceiling", () => {
    const schedule = store.create(base);
    for (let index = 0; index < 150; index++) {
      const run = {
        ...scheduledRun(schedule.id, String(index)),
        trigger: "manual" as const,
        finishedAt: deadline,
      };
      store.recordRun(run);
      store.listRuns(schedule.id);
      store.pruneOldRuns(schedule.id);
      store.getNextDueActive();
    }
    expect(store.listRuns(schedule.id, { limit: 100 }).items).toHaveLength(100);
    expect(store.listRuns(schedule.id, { limit: 100 }).nextCursor).toBeNull();
  });
});

it("upgrades a version 44 discovery database and persists schedules across reopen", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ya-schedule-store-"));
  const path = join(dataDir, "discovery.sqlite");
  try {
    const old = openSqliteOrThrow(path);
    try {
      migrateDiscoveryDatabase(old, discoveryMigrationPrefix(44));
    } finally {
      old.close();
    }
    const open = () =>
      openDiscoveryDatabase({
        dataDir,
        probeNetworkFilesystem: () => undefined,
      });
    const upgraded = open();
    try {
      const store = new ScheduleStore(upgraded, { now: () => now });
      store.create({ ...base, id: "persisted", projectId: "project-1" });
    } finally {
      upgraded.close();
    }
    const reopened = open();
    try {
      expect(new ScheduleStore(reopened).get("persisted")).toMatchObject({
        id: "persisted",
        when: base.when,
        target: base.target,
        nextRunAt: deadline,
        revision: 1,
      });
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
