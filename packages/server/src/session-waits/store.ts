import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { SqliteDatabase, SqliteStatement } from "../storage/sqlite.js";
import type {
  SessionWait,
  SessionWaitLiveness,
  SessionWaitResolution,
  SessionWaitStatus,
} from "./types.js";

const MAX_PENDING_SESSION_WAITS = 64;
const MAX_SETTLED_SESSION_WAITS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXPIRY_MS = DAY_MS;
const MAX_EXPIRY_MS = 30 * DAY_MS;
/** Of one listed page; the launch transport refuses a reply of 2 MiB. */
const MAX_PAGE_BYTES = 1024 * 1024;

export class SessionWaitStoreError extends Error {
  constructor(
    readonly code:
      | "wait_not_found"
      | "wait_limit_reached"
      | "wait_already_resolved",
    message: string,
  ) {
    super(message);
    this.name = "SessionWaitStoreError";
  }
}

type PutSessionWait = Pick<SessionWait, "source" | "label"> &
  Partial<
    Pick<
      SessionWait,
      | "waitId"
      | "summary"
      | "expectedAt"
      | "expiresAt"
      | "resources"
      | "liveness"
      | "inspect"
      | "keepAlive"
    >
  >;
type UpdateSessionWait = Partial<Omit<PutSessionWait, "waitId">>;

export interface SessionWaitStoreOptions {
  now?: () => number;
  /**
   * Runs after a session's waits changed, including by expiry found on a read.
   * It must not throw.
   */
  onChange?: (sessionId: string) => void;
  hostname?: () => string;
  /** Signal 0 to a local process; throws as `process.kill` does. */
  probe?: (pid: number) => void;
}

const COLUMNS = `
  wait_id AS waitId, source, label, summary, status, outcome,
  created_at AS createdAt, updated_at AS updatedAt, resolved_at AS resolvedAt,
  expected_at AS expectedAt, expires_at AS expiresAt,
  resolved_by_input_id AS resolvedByInputId, resources_json AS resourcesJson,
  liveness_json AS livenessJson, inspect_json AS inspectJson,
  keep_alive AS keepAlive`;
// Pending first by what is due soonest, then settled from the latest.
const ORDER = `
  status <> 'pending',
  CASE WHEN status = 'pending' THEN COALESCE(expected_at, expires_at) END,
  resolved_at DESC, created_at DESC, wait_id`;

type WaitRow = {
  [Key in
    | "summary"
    | "outcome"
    | "resolvedAt"
    | "expectedAt"
    | "resolvedByInputId"
    | "resourcesJson"
    | "livenessJson"
    | "inspectJson"]: string | null;
} & { keepAlive: number } & Pick<
    SessionWait,
    | "waitId"
    | "source"
    | "label"
    | "status"
    | "createdAt"
    | "updatedAt"
    | "expiresAt"
  >;

const toIso = (ms: number) => new Date(ms).toISOString();
/** Stored times share one spelling, so SQLite can compare them as text. */
const normalized = (time: string | undefined) =>
  time === undefined ? undefined : toIso(Date.parse(time));
/** What a wait adds to a page once the launch transport quotes its JSON. */
const transportBytes = (wait: SessionWait) =>
  Buffer.byteLength(JSON.stringify(JSON.stringify(wait)));
const json = (value: unknown) =>
  value === undefined ? null : JSON.stringify(value);

/** Durable waits, settled lazily: nothing here runs on a timer. */
export class SessionWaitStore {
  // Only the fixed SQL strings in this class enter the cache. The store owns
  // their lifetime, while the profile owns the shared SQLite connection.
  private readonly statements = new Map<string, SqliteStatement>();
  private closed = false;
  private readonly now: () => number;
  private readonly hostname: () => string;
  private readonly probe: (pid: number) => void;

  constructor(
    private readonly database: SqliteDatabase,
    private readonly options: SessionWaitStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.hostname = options.hostname ?? hostname;
    this.probe = options.probe ?? ((pid) => void process.kill(pid, 0));
  }

  close(): void {
    this.closed = true;
    for (const statement of this.statements.values()) statement.finalize();
    this.statements.clear();
  }

  /**
   * The only read that probes processes, and only this session's own. A page
   * ends early, with its cursor, rather than outgrow MAX_PAGE_BYTES.
   */
  list(
    sessionId: string,
    {
      status = "pending",
      limit = 50,
      offset = 0,
    }: {
      status?: "pending" | "resolved" | "all";
      limit?: number;
      offset?: number;
    } = {},
  ): { items: SessionWait[]; nextCursor: string | null } {
    this.expireDue([sessionId]);
    this.settleOrphans(sessionId);
    const rows = this.statement(`
      SELECT ${COLUMNS} FROM session_waits
      WHERE session_id = ?
        AND (? = 'all' OR (status = 'pending') = (? = 'pending'))
      ORDER BY ${ORDER} LIMIT ? OFFSET ?
    `).all<WaitRow>(sessionId, status, status, limit + 1, offset);
    const items: SessionWait[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const wait = this.decode(row);
      bytes += transportBytes(wait);
      if (items.length && bytes > MAX_PAGE_BYTES) break;
      items.push(wait);
    }
    return {
      items,
      nextCursor:
        items.length < rows.length ? String(offset + items.length) : null,
    };
  }

  /** Pending waits in list order, without probing processes. */
  pending(sessionId: string, limit: number): SessionWait[] {
    this.expireDue([sessionId]);
    return this.statement(`
      SELECT ${COLUMNS} FROM session_waits
      WHERE session_id = ? AND status = 'pending' ORDER BY ${ORDER} LIMIT ?
    `)
      .all<WaitRow>(sessionId, limit)
      .map((row) => this.decode(row));
  }

  /**
   * Text that differs after any change to the session's pending waits,
   * including one that becomes overdue. Bounded by the pending limit.
   */
  pendingRevision(sessionId: string): string {
    this.expireDue([sessionId]);
    const rows = this.statement(`
      SELECT wait_id AS waitId, updated_at AS updatedAt,
        COALESCE(expected_at < ?, 0) AS overdue
      FROM session_waits
      WHERE session_id = ? AND status = 'pending' ORDER BY wait_id
    `).all<{ waitId: string; updatedAt: string; overdue: number }>(
      toIso(this.now()),
      sessionId,
    );
    return JSON.stringify(
      rows.map(({ waitId, updatedAt, overdue }) => [
        waitId,
        updatedAt,
        overdue,
      ]),
    );
  }

  /**
   * Whether an unexpired pending wait asks to keep the session's idle process.
   * It only reads: a wait whose time or local process ended holds nothing, and
   * is settled by the next read that lists it.
   */
  keepsAlive(sessionId: string): boolean {
    return this.statement(`
      SELECT liveness_json AS livenessJson FROM session_waits
      WHERE session_id = ? AND status = 'pending' AND keep_alive = 1
        AND expires_at > ?
    `)
      .all<{ livenessJson: string | null }>(sessionId, toIso(this.now()))
      .some(
        ({ livenessJson }) =>
          livenessJson === null ||
          !this.isDead(JSON.parse(livenessJson) as SessionWaitLiveness),
      );
  }

  /** Pending counts; a session without waits is absent. */
  pendingCounts(sessionIds: readonly string[]): Map<string, number> {
    if (!sessionIds.length) return new Map();
    this.expireDue(sessionIds);
    const rows = this.statement(`
      SELECT session_id AS sessionId, COUNT(*) AS count FROM session_waits
      WHERE status = 'pending' AND session_id IN (SELECT value FROM json_each(?))
      GROUP BY session_id
    `).all<{ sessionId: string; count: number }>(JSON.stringify(sessionIds));
    return new Map(rows.map((row) => [row.sessionId, row.count]));
  }

  /** Register a wait, or change the pending one already under this id. */
  put(sessionId: string, input: PutSessionWait): SessionWait {
    this.expireDue([sessionId]);
    const { waitId = randomUUID(), ...fields } = input;
    const existing = this.find(sessionId, waitId);
    if (existing) return this.change(sessionId, existing, fields);
    const now = this.now();
    this.database.transaction(() => {
      const count =
        this.statement(`
          SELECT COUNT(*) AS count FROM session_waits
          WHERE session_id = ? AND status = 'pending'
        `).get<{ count: number }>(sessionId)?.count ?? 0;
      if (count >= MAX_PENDING_SESSION_WAITS)
        throw new SessionWaitStoreError(
          "wait_limit_reached",
          `A session can have at most ${MAX_PENDING_SESSION_WAITS} pending waits`,
        );
      this.statement(`
        INSERT INTO session_waits (
          session_id, wait_id, source, label, summary, status, created_at,
          updated_at, expected_at, expires_at, resources_json, liveness_json,
          inspect_json, keep_alive
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId,
        waitId,
        fields.source,
        fields.label,
        fields.summary ?? null,
        toIso(now),
        toIso(now),
        normalized(fields.expectedAt) ?? null,
        this.expiry(fields.expiresAt, now) ?? toIso(now + DEFAULT_EXPIRY_MS),
        json(fields.resources),
        json(fields.liveness),
        json(fields.inspect),
        Number(fields.keepAlive ?? false),
      );
    });
    return this.changed(sessionId, waitId);
  }

  update(
    sessionId: string,
    waitId: string,
    fields: UpdateSessionWait,
  ): SessionWait {
    this.expireDue([sessionId]);
    return this.change(sessionId, this.require(sessionId, waitId), fields);
  }

  resolve(
    sessionId: string,
    waitId: string,
    status: SessionWaitResolution,
    outcome?: string,
  ): SessionWait {
    this.expireDue([sessionId]);
    this.assertPending(this.require(sessionId, waitId));
    this.settle(sessionId, [waitId], status, { outcome });
    return this.changed(sessionId, waitId);
  }

  /** Complete the waits an admitted input answers. */
  resolveByInput(
    sessionId: string,
    waitIds: readonly string[],
    inputId: string,
  ): void {
    this.resolveNamed(sessionId, waitIds, "completed", { inputId });
  }

  /**
   * Settle several waits at once. An id that is unknown or already settled is
   * skipped, so a race or retry cannot fail the delivery that named it.
   */
  resolveNamed(
    sessionId: string,
    waitIds: readonly string[],
    status: SessionWaitResolution,
    result: { outcome?: string; inputId?: string } = {},
  ): void {
    this.expireDue([sessionId]);
    if (this.settle(sessionId, waitIds, status, result))
      this.options.onChange?.(sessionId);
  }

  private change(
    sessionId: string,
    existing: WaitRow,
    fields: UpdateSessionWait,
  ): SessionWait {
    this.assertPending(existing);
    // Later than the last change even within one millisecond, so that a
    // pendingRevision never repeats.
    const updatedAt = Math.max(this.now(), Date.parse(existing.updatedAt) + 1);
    this.statement(`
      UPDATE session_waits SET
        source = COALESCE(?, source), label = COALESCE(?, label),
        summary = COALESCE(?, summary),
        expected_at = COALESCE(?, expected_at),
        expires_at = COALESCE(?, expires_at),
        resources_json = COALESCE(?, resources_json),
        liveness_json = COALESCE(?, liveness_json),
        inspect_json = COALESCE(?, inspect_json),
        keep_alive = COALESCE(?, keep_alive), updated_at = ?
      WHERE session_id = ? AND wait_id = ?
    `).run(
      fields.source ?? null,
      fields.label ?? null,
      fields.summary ?? null,
      normalized(fields.expectedAt) ?? null,
      this.expiry(fields.expiresAt, Date.parse(existing.createdAt)) ?? null,
      json(fields.resources),
      json(fields.liveness),
      json(fields.inspect),
      fields.keepAlive === undefined ? null : Number(fields.keepAlive),
      toIso(updatedAt),
      sessionId,
      existing.waitId,
    );
    return this.changed(sessionId, existing.waitId);
  }

  private expiry(expiresAt: string | undefined, createdAt: number) {
    if (expiresAt === undefined) return;
    const at = Date.parse(expiresAt);
    if (at <= this.now()) throw new RangeError("expiresAt is in the past");
    return toIso(Math.min(at, createdAt + MAX_EXPIRY_MS));
  }

  /**
   * Expire what is due in these sessions only, so that a read never pays for,
   * or announces, another session's backlog. The write lock is taken only when
   * something is due.
   */
  private expireDue(sessionIds: readonly string[]): void {
    const now = toIso(this.now());
    const due = this.statement(`
      SELECT DISTINCT session_id AS sessionId FROM session_waits
      WHERE status = 'pending' AND expires_at <= ?
        AND session_id IN (SELECT value FROM json_each(?))
    `).all<{ sessionId: string }>(now, JSON.stringify(sessionIds));
    if (!due.length) return;
    this.database.transaction(() => {
      this.statement(`
        UPDATE session_waits
        SET status = 'expired', resolved_at = expires_at,
          updated_at = MAX(updated_at, ?)
        WHERE status = 'pending' AND expires_at <= ?
          AND session_id IN (SELECT value FROM json_each(?))
      `).run(now, now, JSON.stringify(due.map((row) => row.sessionId)));
      for (const { sessionId } of due) this.prune(sessionId);
    });
    for (const { sessionId } of due) this.options.onChange?.(sessionId);
  }

  private settleOrphans(sessionId: string): void {
    const dead = this.statement(`
      SELECT wait_id AS waitId, liveness_json AS livenessJson
      FROM session_waits
      WHERE session_id = ? AND status = 'pending' AND liveness_json IS NOT NULL
    `)
      .all<{ waitId: string; livenessJson: string }>(sessionId)
      .filter((row) =>
        this.isDead(JSON.parse(row.livenessJson) as SessionWaitLiveness),
      )
      .map((row) => row.waitId);
    if (dead.length && this.settle(sessionId, dead, "orphaned"))
      this.options.onChange?.(sessionId);
  }

  private isDead({ kind, pid, host }: SessionWaitLiveness): boolean {
    if (kind !== "pid" || pid === undefined) return false;
    if (host && host.toLowerCase() !== this.hostname().toLowerCase())
      return false;
    try {
      this.probe(pid);
      return false;
    } catch (error) {
      // EPERM means the process exists and belongs to another user.
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /** Whether any of these were still pending. */
  private settle(
    sessionId: string,
    waitIds: readonly string[],
    status: Exclude<SessionWaitStatus, "pending" | "expired">,
    { outcome, inputId }: { outcome?: string; inputId?: string } = {},
  ): boolean {
    const now = toIso(this.now());
    return this.database.transaction(() => {
      const { changes } = this.statement(`
        UPDATE session_waits
        SET status = ?, outcome = ?, resolved_by_input_id = ?,
          resolved_at = ?, updated_at = MAX(updated_at, ?)
        WHERE session_id = ? AND status = 'pending'
          AND wait_id IN (SELECT value FROM json_each(?))
      `).run(
        status,
        outcome ?? null,
        inputId ?? null,
        now,
        now,
        sessionId,
        JSON.stringify(waitIds),
      );
      if (!changes) return false;
      this.prune(sessionId, waitIds);
      return true;
    });
  }

  /**
   * Keep the latest settled waits. Those just settled rank first, so a tie in
   * their timestamps cannot drop one that its caller is about to be shown.
   */
  private prune(sessionId: string, settled: readonly string[] = []): void {
    this.statement(`
      DELETE FROM session_waits
      WHERE session_id = ? AND wait_id IN (
        SELECT wait_id FROM session_waits
        WHERE session_id = ? AND status <> 'pending'
        ORDER BY wait_id IN (SELECT value FROM json_each(?)) DESC,
          resolved_at DESC, updated_at DESC, wait_id
        LIMIT -1 OFFSET ${MAX_SETTLED_SESSION_WAITS}
      )
    `).run(sessionId, sessionId, JSON.stringify(settled));
  }

  private changed(sessionId: string, waitId: string): SessionWait {
    const wait = this.decode(this.require(sessionId, waitId));
    this.options.onChange?.(sessionId);
    return wait;
  }

  private assertPending(row: WaitRow): void {
    if (row.status !== "pending")
      throw new SessionWaitStoreError(
        "wait_already_resolved",
        `Wait is already ${row.status}; register new work under a new waitId`,
      );
  }

  private require(sessionId: string, waitId: string): WaitRow {
    const row = this.find(sessionId, waitId);
    if (!row)
      throw new SessionWaitStoreError("wait_not_found", "Wait not found");
    return row;
  }

  private find(sessionId: string, waitId: string): WaitRow | undefined {
    return this.statement(
      `SELECT ${COLUMNS} FROM session_waits WHERE session_id = ? AND wait_id = ?`,
    ).get<WaitRow>(sessionId, waitId);
  }

  private decode({
    resourcesJson,
    livenessJson,
    inspectJson,
    ...row
  }: WaitRow): SessionWait {
    return {
      waitId: row.waitId,
      source: row.source,
      label: row.label,
      summary: row.summary ?? undefined,
      status: row.status,
      outcome: row.outcome ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      resolvedAt: row.resolvedAt ?? undefined,
      expectedAt: row.expectedAt ?? undefined,
      expiresAt: row.expiresAt,
      overdue:
        row.status === "pending" &&
        row.expectedAt !== null &&
        row.expectedAt < toIso(this.now()),
      resolvedByInputId: row.resolvedByInputId ?? undefined,
      resources: parsed(resourcesJson),
      liveness: parsed(livenessJson),
      inspect: parsed(inspectJson),
      keepAlive: row.keepAlive ? true : undefined,
    };
  }

  private statement(sql: string): SqliteStatement {
    if (this.closed) throw new Error("Session wait store is closed");
    const existing = this.statements.get(sql);
    if (existing) return existing;
    const statement = this.database.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }
}

function parsed<T>(value: string | null): T | undefined {
  return value === null ? undefined : (JSON.parse(value) as T);
}
