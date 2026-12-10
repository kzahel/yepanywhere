import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { getLogger } from "../logging/logger.js";
import {
  loadSqliteDriver,
  type SqliteDatabase,
  type SqliteStatement,
  type SqliteValue,
} from "../storage/sqlite.js";
import {
  getProviderSqliteWorker,
  type ProviderSqliteQueryResult,
} from "../storage/provider-sqlite-worker-host.js";
import { findCodexRolloutRepresentation } from "../utils/codexRolloutFiles.js";
import type { FileWatcherChangeHints } from "../watcher/FileWatcher.js";
import type { ProviderSessionWatcherSpec } from "../watcher/ProviderSessionWatcherRegistry.js";

/**
 * Codex's own thread index beside a conventional `sessions/` root. An explicit
 * SQLite-home override is not borrowed: it may belong to a different scope.
 */
export function codexStateDatabasePath(
  sessionsDir: string,
): string | undefined {
  return basename(sessionsDir).toLowerCase() === "sessions"
    ? join(dirname(sessionsDir), "state_5.sqlite")
    : undefined;
}

/** One finite acquisition owns this read-only connection and its statement. */
export interface CodexStateQueryLease {
  readonly query: SqliteStatement;
  /** The opened file is still the database the native path names. */
  isCurrent(): Promise<boolean>;
  close(): void;
}

/**
 * Run a one-shot read-only query against Codex's state database off the main
 * event loop, verifying canonical path and inode identity inside the worker
 * before and after the query so NFS locks never stall the request thread.
 * Returns `undefined` when unavailable, missing, replaced, or unsupported.
 */
export async function queryCodexStateOffThread<Row>(
  sessionsDir: string,
  sql: string,
  params: readonly SqliteValue[],
  mode: "get",
  databasePath?: string,
): Promise<{ found: true; value: Row | undefined } | undefined>;
export async function queryCodexStateOffThread<Row>(
  sessionsDir: string,
  sql: string,
  params: readonly SqliteValue[],
  mode: "all",
  databasePath?: string,
): Promise<{ found: true; value: Row[] } | undefined>;
export async function queryCodexStateOffThread<Row>(
  sessionsDir: string,
  sql: string,
  params: readonly SqliteValue[],
  mode: "get" | "all",
  databasePath?: string,
): Promise<{ found: true; value: Row | Row[] | undefined } | undefined> {
  const path = databasePath ?? codexStateDatabasePath(sessionsDir);
  if (!path) return undefined;
  try {
    const reply = await getProviderSqliteWorker().run<
      ProviderSqliteQueryResult<Row | Row[]>
    >({
      op: "query",
      path,
      verifyPath: path,
      sql,
      params,
      mode,
      keepOpen: false,
    });
    if (reply.unavailable) return undefined;
    return { found: true, value: reply.value };
  } catch {
    return undefined;
  }
}

/**
 * Open one read-only statement on Codex's state database. No directory
 * enumeration, native row writes, migrations, checkpoints or busy timeout: the
 * adapter is synchronous, so busy/locked fails the read and callers fall back.
 * A missing database, driver or unsupported schema (a failed prepare) returns
 * undefined. SQLite may create WAL/SHM reader sidecars on a read-only open.
 */
export async function openCodexStateQuery(
  sessionsDir: string,
  sql: string,
  databasePath?: string,
): Promise<CodexStateQueryLease | undefined> {
  // An explicit locator belongs to the caller's native profile. Never borrow
  // a process-wide CODEX_SQLITE_HOME for a different private session scope.
  const path = databasePath ?? codexStateDatabasePath(sessionsDir);
  if (!path) return undefined;
  let database: SqliteDatabase | undefined;
  let query: SqliteStatement | undefined;
  try {
    const physical = await realpath(path),
      before = await stat(physical);
    if (!before.isFile()) return undefined;
    const driver = loadSqliteDriver();
    if (!driver) return undefined;
    database = driver.open(physical, { readOnly: true });
    query = database.prepare(sql);
    const openedDatabase = database,
      openedQuery = query;
    let closed = false;
    const isCurrent = async () => {
      if (closed) return false;
      try {
        if ((await realpath(path)) !== physical) return false;
        const current = await stat(physical);
        return (
          current.isFile() &&
          current.dev === before.dev &&
          current.ino === before.ino
        );
      } catch {
        return false;
      }
    };
    if (!(await isCurrent())) {
      openedQuery.finalize();
      openedDatabase.close();
      return undefined;
    }
    return {
      query: openedQuery,
      isCurrent,
      close() {
        if (closed) return;
        closed = true;
        openedQuery.finalize();
        openedDatabase.close();
      },
    };
  } catch {
    query?.finalize();
    database?.close();
    return undefined;
  }
}

/** Where a native row's rollout path lies relative to one configured root. */
export type CodexRolloutRowLocation =
  | { kind: "active"; path: string }
  | { kind: "missing" | "archived" | "outside" | "escaped" };

/**
 * Codex records canonical paths, so a sessions root reached through an alias
 * is matched by its real path too and mapped back under the configured root,
 * preferring the plain rollout over its `.zst` (Codex keeps naming the plain
 * rollout after compressing it). Archived rollouts lie outside the active
 * tree by design; any other outside path means the index describes a
 * different tree. A lexically contained path that is physically elsewhere
 * (a symlinked directory or file below the root) is `escaped`: enumeration
 * follows neither, so it is not a rollout of this root.
 */
export function createCodexRolloutPathMapper(
  sessionsDir: string,
): (rolloutPath: string) => Promise<CodexRolloutRowLocation> {
  let roots: Promise<{ real: string; archived: string[] }> | undefined;
  return async (rolloutPath) => {
    roots ??= realpath(sessionsDir)
      .catch(() => sessionsDir)
      .then((real) => ({
        real,
        archived: [sessionsDir, real].map((root) =>
          join(dirname(root), "archived_sessions"),
        ),
      }));
    const known = await roots;
    const suffix =
      suffixWithin(sessionsDir, rolloutPath) ??
      suffixWithin(known.real, rolloutPath);
    if (!suffix)
      return {
        kind: known.archived.some((root) => suffixWithin(root, rolloutPath))
          ? "archived"
          : "outside",
      };
    const path = await findCodexRolloutRepresentation(
      join(sessionsDir, suffix),
    );
    if (!path) return { kind: "missing" };
    // Only the canonical root plus the same suffix is inside this store; an
    // aliased configured root still resolves to exactly that path.
    const physical = await realpath(path).catch(() => undefined);
    if (!physical) return { kind: "missing" };
    return physical === join(known.real, relative(sessionsDir, path))
      ? { kind: "active", path }
      : { kind: "escaped" };
  };
}

// Pinned rust-v0.167.0 state/migrations: 0025 adds updated_at_ms, which
// triggers backfill from the indexed whole-second updated_at. Naming the index
// turns a schema change into a failed read (a full rescan), never a quiet miss.
const CHANGED_THREADS = `SELECT id, rollout_path AS rolloutPath,
  COALESCE(updated_at_ms, updated_at * 1000) AS updatedAtMs
  FROM threads INDEXED BY idx_threads_updated_at WHERE updated_at >= ?`;

/**
 * Codex writes a row's timestamp before committing it, and concurrent writers
 * can commit out of order, so each read re-covers this much history.
 */
const OVERLAP_MS = 60_000;

interface ChangedThreadRow {
  id: string;
  rolloutPath: string;
  updatedAtMs: number;
}

function suffixWithin(root: string, path: string): string | undefined {
  const suffix = relative(root, path);
  return !suffix ||
    suffix === ".." ||
    suffix.startsWith(`..${sep}`) ||
    isAbsolute(suffix)
    ? undefined
    : suffix;
}

async function fileStamp(path: string): Promise<string | null> {
  try {
    const s = await stat(path);
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Change hints from Codex's `threads` table. Codex updates a thread's row
 * whenever it persists that thread's rollout (non-metadata appends at most
 * every five seconds), so rows updated since the last read name the rollouts
 * worth re-checking. An unchanged database and WAL cost two `stat`s; a change
 * costs one short read-only connection. A missing, replaced or unreadable
 * database returns null so the watcher falls back to a full rescan.
 */
export function createCodexThreadChangeHints(
  sessionsDir: string,
  databasePath = codexStateDatabasePath(sessionsDir),
): FileWatcherChangeHints {
  let identity: string | undefined;
  let stamp: string | undefined;
  let highWaterMs: number | undefined;
  let locate = createCodexRolloutPathMapper(sessionsDir);
  const seen = new Map<string, number>();
  const reset = () => {
    identity = stamp = highWaterMs = undefined;
    locate = createCodexRolloutPathMapper(sessionsDir);
    seen.clear();
  };
  let reported: string | undefined;
  const report = (state: string, error?: unknown) => {
    if (state === reported) return;
    reported = state;
    getLogger().info(
      {
        event: "codex_thread_index_hints",
        sessionsDir,
        databasePath,
        state,
        ...(error ? { error: String(error) } : {}),
      },
      `CODEX_THREAD_INDEX: ${state}`,
    );
  };

  const readRows = async (sinceMs: number): Promise<ChangedThreadRow[]> => {
    if (!databasePath) throw new Error("SQLite unavailable");
    const reply = await getProviderSqliteWorker().run<
      ProviderSqliteQueryResult<ChangedThreadRow[]>
    >({
      op: "query",
      path: databasePath,
      sql: CHANGED_THREADS,
      params: [Math.floor(sinceMs / 1000)],
      mode: "all",
      keepOpen: false,
    });
    if (reply.unavailable || !Array.isArray(reply.value)) {
      throw new Error("Codex state database unavailable");
    }
    return reply.value;
  };

  return {
    async changedPaths() {
      if (!databasePath) return null;
      try {
        const database = await fileStamp(databasePath);
        if (!database) {
          reset();
          report("unavailable: no database beside the sessions root");
          return null;
        }
        const databaseIdentity = database.split(":").slice(0, 2).join(":");
        if (databaseIdentity !== identity) {
          reset();
          identity = databaseIdentity;
        }
        // Read before querying: a commit landing mid-read changes the stamp
        // again, so the next tick re-reads rather than skipping it.
        const next = `${database}|${await fileStamp(`${databasePath}-wal`)}`;
        if (highWaterMs !== undefined && next === stamp) return [];
        const baseline = highWaterMs === undefined;
        const sinceMs = (highWaterMs ?? Date.now()) - OVERLAP_MS;
        const rows = await readRows(sinceMs);
        let maxMs = highWaterMs ?? sinceMs;
        const changed: string[] = [];
        let foreign = false;
        for (const row of rows) {
          maxMs = Math.max(maxMs, row.updatedAtMs);
          if (seen.get(row.id) === row.updatedAtMs) continue;
          seen.set(row.id, row.updatedAtMs);
          if (!baseline) {
            const located = await locate(row.rolloutPath);
            // An escaped row names no file enumeration would visit; skip it.
            if (located.kind === "outside") foreign = true;
            else if (located.kind === "active") changed.push(located.path);
          }
        }
        // A row stamped by a fast clock must not hide later rows for as long
        // as that clock was ahead.
        highWaterMs = Math.min(maxMs, Date.now());
        for (const [id, updatedAtMs] of seen)
          if (updatedAtMs < highWaterMs - 2 * OVERLAP_MS) seen.delete(id);
        stamp = next;
        if (foreign) {
          report("unavailable: rows name rollouts outside the sessions root");
          return null;
        }
        // The first read only establishes where to resume; the interval
        // before it is covered by one full rescan.
        if (baseline) return null;
        report("active");
        return changed;
      } catch (error) {
        reset();
        report("unavailable: read failed", error);
        return null;
      }
    },
  };
}

/** The Codex sessions-tree watcher, hinted by the thread index when rescanning. */
export function codexSessionWatcherSpec(
  watchDir: string,
  periodicRescanMs: number,
): ProviderSessionWatcherSpec {
  return {
    family: "codex",
    provider: "codex",
    watchDir,
    debounceMs: 200,
    periodicRescanMs,
    ...(periodicRescanMs > 0
      ? { periodicRescanHints: () => createCodexThreadChangeHints(watchDir) }
      : {}),
  };
}
