import { randomUUID } from "node:crypto";
import type { SqliteDatabase, SqliteStatement } from "../storage/sqlite.js";
import {
  MAX_LATE_MS,
  nextCronRun,
  parseScheduleAt,
  validateScheduleWhen,
} from "./cron.js";
import type { Schedule, ScheduleRun, ScheduleState } from "./types.js";

const MAX_ACTIVE_SCHEDULES = 50;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

export interface ScheduleStoreOptions {
  now?: () => number;
  maxActiveSchedules?: number;
  maxLateMs?: number;
}

export type CreateSchedule = Pick<
  Schedule,
  "name" | "reason" | "when" | "target"
> &
  Partial<Pick<Schedule, "id" | "projectId" | "createdBySessionId">> & {
    state?: "active" | "paused";
  };

export type UpdateSchedule = Partial<
  Pick<Schedule, "name" | "reason" | "when" | "target" | "projectId">
>;

export interface SchedulePageOptions {
  limit?: number;
  cursor?: string;
}

export interface ScheduleListOptions extends SchedulePageOptions {
  projectId?: string | null;
  /** Restricts the list to these projects before paging. */
  projectIds?: readonly string[];
  state?: ScheduleState;
}

export interface SchedulePage<T> {
  items: T[];
  nextCursor: string | null;
}

export type ScheduleRunOutcome = Partial<
  Pick<
    ScheduleRun,
    "targetSessionId" | "receiptId" | "errorCode" | "errorMessage"
  >
> & { status: ScheduleRun["status"]; finishedAt: string };

export class ScheduleStoreError extends Error {
  constructor(
    readonly code:
      | "schedule_limit_reached"
      | "schedule_not_found"
      | "schedule_revision_conflict"
      | "schedule_completed",
    message: string,
  ) {
    super(message);
    this.name = "ScheduleStoreError";
  }
}

const SCHEDULE_COLUMNS = `
  id, name, reason, state, when_json AS whenJson, target_json AS targetJson,
  project_id AS projectId, next_run_at AS nextRunAt, last_run_at AS lastRunAt,
  last_run_status AS lastRunStatus, created_by_session_id AS createdBySessionId,
  created_at AS createdAt, updated_at AS updatedAt, revision`;
const RUN_COLUMNS = `
  id, schedule_id AS scheduleId, schedule_revision AS scheduleRevision,
  trigger, scheduled_at AS scheduledAt, started_at AS startedAt,
  finished_at AS finishedAt, status, target_session_id AS targetSessionId,
  receipt_id AS receiptId, error_code AS errorCode, error_message AS errorMessage`;
type ScheduleRow = Omit<Schedule, "when" | "target"> & {
  whenJson: string;
  targetJson: string;
};

function decodeSchedule({
  whenJson,
  targetJson,
  ...row
}: ScheduleRow): Schedule {
  return {
    ...row,
    when: JSON.parse(whenJson) as Schedule["when"],
    target: JSON.parse(targetJson) as Schedule["target"],
  };
}

function readPage({
  limit = DEFAULT_PAGE_SIZE,
  cursor = "0",
}: SchedulePageOptions) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError("Schedule page limit must be a positive integer");
  }
  if (!/^(0|[1-9][0-9]{0,8})$/.test(cursor)) {
    throw new RangeError("Invalid schedule cursor");
  }
  return { limit: Math.min(limit, MAX_PAGE_SIZE), offset: Number(cursor) };
}

function makePage<T>(
  rows: T[],
  limit: number,
  offset: number,
): SchedulePage<T> {
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? String(offset + limit) : null,
  };
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export class ScheduleStore {
  // Only the fixed SQL strings in this class enter the cache. The store owns
  // their lifetime, while the profile owns the shared SQLite connection.
  private readonly statements = new Map<string, SqliteStatement>();
  private closed = false;
  private readonly now: () => number;
  private readonly maxActiveSchedules: number;
  private readonly maxLateMs: number;

  constructor(
    private readonly database: SqliteDatabase,
    options: ScheduleStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.maxActiveSchedules =
      options.maxActiveSchedules ?? MAX_ACTIVE_SCHEDULES;
    this.maxLateMs = options.maxLateMs ?? MAX_LATE_MS;
    if (
      !Number.isSafeInteger(this.maxActiveSchedules) ||
      this.maxActiveSchedules < 0
    ) {
      throw new RangeError(
        "Active schedule limit must be a nonnegative integer",
      );
    }
  }

  close(): void {
    this.closed = true;
    for (const statement of this.statements.values()) statement.finalize();
    this.statements.clear();
  }

  create(input: CreateSchedule): Schedule {
    const now = this.now();
    const next = validateScheduleWhen(input.when, now);
    const schedule: Schedule = {
      id: input.id ?? randomUUID(),
      name: input.name,
      reason: input.reason,
      state: input.state ?? "active",
      when: input.when,
      target: input.target,
      projectId:
        input.projectId === undefined && input.target.kind === "new_session"
          ? input.target.projectId
          : (input.projectId ?? null),
      nextRunAt: input.state === "paused" ? null : toIso(next),
      lastRunAt: null,
      lastRunStatus: null,
      createdBySessionId: input.createdBySessionId ?? null,
      createdAt: toIso(now),
      updatedAt: toIso(now),
      revision: 1,
    };
    return this.database.transaction(() => {
      if (schedule.state === "active") this.assertActiveCapacity();
      this.statement(`
        INSERT INTO schedules (
          id, name, reason, state, when_kind, when_json, target_kind,
          target_json, project_id, next_run_at, created_by_session_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        schedule.id,
        schedule.name,
        schedule.reason,
        schedule.state,
        schedule.when.kind,
        JSON.stringify(schedule.when),
        schedule.target.kind,
        JSON.stringify(schedule.target),
        schedule.projectId,
        schedule.nextRunAt,
        schedule.createdBySessionId,
        schedule.createdAt,
        schedule.updatedAt,
      );
      return this.requireSchedule(schedule.id);
    });
  }

  get(id: string): Schedule | undefined {
    const row = this.statement(
      `SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE id = ?`,
    ).get<ScheduleRow>(id);
    return row && decodeSchedule(row);
  }

  list({
    projectId,
    projectIds,
    state,
    ...options
  }: ScheduleListOptions = {}): SchedulePage<Schedule> {
    const { limit, offset } = readPage(options);
    const rows = this.statement(`
      SELECT ${SCHEDULE_COLUMNS},
        CASE WHEN ? IS NULL OR last_run_id IN (
          SELECT id FROM schedule_runs WHERE id = last_run_id AND project_id = schedules.project_id
        ) THEN 1 ELSE 0 END AS lastRunVisible
      FROM schedules
      WHERE (? = 0 OR project_id IS ?)
        AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?)))
        AND (? IS NULL OR state = ?)
      ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all<ScheduleRow & { lastRunVisible: 0 | 1 }>(
      projectIds ? 1 : null,
      projectId === undefined ? 0 : 1,
      projectId ?? null,
      projectIds ? 1 : null,
      JSON.stringify(projectIds ?? []),
      state ?? null,
      state ?? null,
      limit + 1,
      offset,
    );
    const page = makePage(rows, limit, offset);
    return {
      items: page.items.map(({ lastRunVisible, ...row }) =>
        decodeSchedule(
          lastRunVisible
            ? row
            : { ...row, lastRunAt: null, lastRunStatus: null },
        ),
      ),
      nextCursor: page.nextCursor,
    };
  }

  update(
    id: string,
    patch: UpdateSchedule,
    expectedRevision?: number,
  ): Schedule {
    return this.database.transaction(() => {
      const current = this.requireSchedule(id, expectedRevision);
      const now = this.now();
      const when = patch.when ?? current.when;
      const target = patch.target ?? current.target;
      let nextRunAt = current.nextRunAt;
      let projectId = current.projectId;
      if (patch.target?.kind === "new_session")
        projectId = patch.target.projectId;
      if (patch.projectId !== undefined) projectId = patch.projectId;
      if (patch.when !== undefined) {
        const next = validateScheduleWhen(when, now);
        if (current.state === "active") nextRunAt = toIso(next);
      }
      this.statement(`
        UPDATE schedules SET name = ?, reason = ?, when_kind = ?, when_json = ?,
          target_kind = ?, target_json = ?, project_id = ?, next_run_at = ?,
          last_dispatched_session_id = CASE WHEN project_id IS ? THEN last_dispatched_session_id END,
          last_dispatched_receipt_id = CASE WHEN project_id IS ? THEN last_dispatched_receipt_id END,
          updated_at = ?, revision = revision + 1 WHERE id = ?
      `).run(
        patch.name ?? current.name,
        patch.reason ?? current.reason,
        when.kind,
        JSON.stringify(when),
        target.kind,
        JSON.stringify(target),
        projectId,
        nextRunAt,
        projectId,
        projectId,
        toIso(now),
        id,
      );
      return this.requireSchedule(id);
    });
  }

  pause(id: string, expectedRevision?: number): Schedule {
    return this.database.transaction(() => {
      const schedule = this.requireSchedule(id, expectedRevision);
      if (schedule.state !== "active") return schedule;
      return this.setState(id, "paused", null, this.now());
    });
  }

  /**
   * A paused one-shot already past its lateness limit is recorded missed and
   * completes here, so a resume never reports it active.
   */
  resume(id: string, expectedRevision?: number): Schedule {
    return this.database.transaction(() => {
      const schedule = this.requireSchedule(id, expectedRevision);
      if (schedule.state === "active") return schedule;
      const now = this.now();
      const when = schedule.when;
      const next =
        when.kind === "once"
          ? parseScheduleAt(when.at)
          : nextCronRun(when.expression, when.timezone, now);
      if (next === null)
        throw new RangeError("Cron has no upcoming occurrence");
      if (schedule.state === "completed" && next <= now) {
        throw new ScheduleStoreError(
          "schedule_completed",
          "Set a future time before resuming a completed schedule",
        );
      }
      if (now - next > this.maxLateMs) {
        const at = toIso(now);
        const run: ScheduleRun = {
          id: randomUUID(),
          scheduleId: id,
          scheduleRevision: schedule.revision,
          trigger: "scheduled",
          scheduledAt: toIso(next),
          startedAt: at,
          finishedAt: at,
          status: "missed",
          targetSessionId: null,
          receiptId: null,
          errorCode: "missed_deadline",
          errorMessage: `Scheduled time passed more than ${this.maxLateMs / 1_000}s before the schedule was resumed`,
        };
        this.insertRun(run, schedule.projectId);
        this.statement(`
          UPDATE schedules SET last_run_id = ?, last_run_at = ?, last_run_status = ?
          WHERE id = ?
        `).run(run.id, run.startedAt, run.status, id);
        this.pruneOldRuns(id);
        return this.setState(id, "completed", null, now);
      }
      this.assertActiveCapacity();
      return this.setState(id, "active", toIso(next), now);
    });
  }

  delete(id: string): boolean {
    return (
      this.statement("DELETE FROM schedules WHERE id = ?").run(id).changes !== 0
    );
  }

  getNextDueActive(): Schedule | undefined {
    const row = this.statement(`
      SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE state = 'active'
      ORDER BY next_run_at, id LIMIT 1
    `).get<ScheduleRow>();
    return row && decodeSchedule(row);
  }

  listDueActive(nowIso: string): Schedule[] {
    return this.statement(`
      SELECT ${SCHEDULE_COLUMNS} FROM schedules
      WHERE state = 'active' AND next_run_at <= ? ORDER BY next_run_at, id
    `)
      .all<ScheduleRow>(nowIso)
      .map(decodeSchedule);
  }

  recordRun(run: ScheduleRun): ScheduleRun {
    return this.database.transaction(() => {
      this.insertRun(run, this.requireSchedule(run.scheduleId).projectId);
      this.statement(`
        UPDATE schedules SET last_run_id = ?, last_run_at = ?, last_run_status = ?
        WHERE id = ?
      `).run(run.id, run.startedAt, run.status, run.scheduleId);
      this.rememberDispatch(run);
      return run;
    });
  }

  completeRun(
    id: string,
    outcome: ScheduleRunOutcome,
  ): ScheduleRun | undefined {
    return this.database.transaction(() => {
      const run = this.statement(`
        UPDATE schedule_runs SET finished_at = ?, status = ?, target_session_id = ?,
          receipt_id = ?, error_code = ?, error_message = ?
        WHERE id = ? AND finished_at IS NULL RETURNING ${RUN_COLUMNS}
      `).get<ScheduleRun>(
        outcome.finishedAt,
        outcome.status,
        outcome.targetSessionId ?? null,
        outcome.receiptId ?? null,
        outcome.errorCode ?? null,
        outcome.errorMessage ?? null,
        id,
      );
      if (!run) return undefined;
      this.statement(
        "UPDATE schedules SET last_run_status = ? WHERE id = ? AND last_run_id = ?",
      ).run(run.status, run.scheduleId, id);
      this.rememberDispatch(run);
      return run;
    });
  }

  listRuns(
    scheduleId: string,
    options: SchedulePageOptions & { projectId?: string } = {},
  ): SchedulePage<ScheduleRun> {
    const { limit, offset } = readPage(options);
    const rows = this.statement(`
      SELECT ${RUN_COLUMNS} FROM schedule_runs
      WHERE schedule_id = ? AND (? IS NULL OR project_id = ?)
      ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?
    `).all<ScheduleRun>(
      scheduleId,
      options.projectId ?? null,
      options.projectId ?? null,
      limit + 1,
      offset,
    );
    return makePage(rows, limit, offset);
  }

  /** An unsettled run stays available for its dispatcher to complete. */
  pruneOldRuns(scheduleId: string, keep = 100): number {
    if (!Number.isSafeInteger(keep) || keep < 0) {
      throw new RangeError("Run retention must be a nonnegative integer");
    }
    return this.statement(`
      DELETE FROM schedule_runs WHERE id IN (
        SELECT id FROM schedule_runs WHERE schedule_id = ?
        AND finished_at IS NOT NULL
        ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?
      )
    `).run(scheduleId, keep).changes;
  }

  getLastDispatch(scheduleId: string) {
    return this.statement(`
      SELECT last_dispatched_session_id AS sessionId, last_dispatched_receipt_id AS receiptId
      FROM schedules WHERE id = ?
        AND (last_dispatched_session_id IS NOT NULL OR last_dispatched_receipt_id IS NOT NULL)
    `).get<{ sessionId: string | null; receiptId: string | null }>(scheduleId);
  }

  /** Claim the exact active revision and deadline before dispatching any work. */
  updateAfterTick(
    run: ScheduleRun,
    next: { state: "active" | "completed"; nextRunAt: string | null },
  ): Schedule | undefined {
    return this.database.transaction(() => {
      const { changes } = this.statement(`
        UPDATE schedules SET last_run_id = ?, last_run_at = ?, last_run_status = ?,
          next_run_at = ?, state = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND state = 'active' AND revision = ? AND next_run_at = ?
      `).run(
        run.id,
        run.startedAt,
        run.status,
        next.nextRunAt,
        next.state,
        run.startedAt,
        run.scheduleId,
        run.scheduleRevision,
        run.scheduledAt,
      );
      if (changes === 0) return undefined;
      this.insertRun(run, this.requireSchedule(run.scheduleId).projectId);
      this.rememberDispatch(run);
      return this.requireSchedule(run.scheduleId);
    });
  }

  private insertRun(run: ScheduleRun, projectId: string | null): void {
    this.statement(`
      INSERT INTO schedule_runs (
        id, schedule_id, schedule_revision, trigger, scheduled_at, started_at,
        finished_at, status, target_session_id, receipt_id, error_code, error_message, project_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.id,
      run.scheduleId,
      run.scheduleRevision,
      run.trigger,
      run.scheduledAt,
      run.startedAt,
      run.finishedAt,
      run.status,
      run.targetSessionId,
      run.receiptId,
      run.errorCode,
      run.errorMessage,
      projectId,
    );
  }

  private rememberDispatch(run: ScheduleRun): void {
    if (run.status !== "dispatched" || (!run.targetSessionId && !run.receiptId))
      return;
    this.statement(`
      UPDATE schedules SET last_dispatched_session_id = ?, last_dispatched_receipt_id = ?
      WHERE id = ? AND project_id IS (SELECT project_id FROM schedule_runs WHERE id = ?)
    `).run(run.targetSessionId, run.receiptId, run.scheduleId, run.id);
  }

  private setState(
    id: string,
    state: ScheduleState,
    nextRunAt: string | null,
    now: number,
  ) {
    this.statement(`
      UPDATE schedules SET state = ?, next_run_at = ?, updated_at = ?, revision = revision + 1
      WHERE id = ?
    `).run(state, nextRunAt, toIso(now), id);
    return this.requireSchedule(id);
  }

  private requireSchedule(id: string, revision?: number): Schedule {
    const schedule = this.get(id);
    if (!schedule)
      throw new ScheduleStoreError("schedule_not_found", "Schedule not found");
    if (revision !== undefined && schedule.revision !== revision) {
      throw new ScheduleStoreError(
        "schedule_revision_conflict",
        "Schedule revision changed",
      );
    }
    return schedule;
  }

  private assertActiveCapacity(): void {
    const row = this.statement(
      "SELECT count(*) AS count FROM schedules WHERE state = 'active'",
    ).get<{ count: number }>();
    if (row && row.count >= this.maxActiveSchedules) {
      throw new ScheduleStoreError(
        "schedule_limit_reached",
        `Active schedule limit of ${this.maxActiveSchedules} reached`,
      );
    }
  }

  private statement(sql: string): SqliteStatement {
    if (this.closed) throw new Error("Schedule store is closed");
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
}
