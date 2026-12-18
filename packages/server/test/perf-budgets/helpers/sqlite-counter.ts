import {
  loadSqliteDriver,
  type SqliteCachedStatement,
  type SqliteDatabase,
  type SqliteDriver,
  type SqliteRow,
  type SqliteStatement,
  type SqliteValue,
} from "../../../src/storage/sqlite.js";

export interface SqliteCounterSnapshot {
  readCalls: number;
  writeCalls: number;
  execCalls: number;
  writeTransactions: number;
  readTransactions: number;
  prepareCalls: number;
  cachedCalls: number;
  closeCalls: number;
  rowsReturned: number;
  rowsChanged: number;
  queries: string[];
}

export interface SqliteCounter {
  snapshot(): SqliteCounterSnapshot;
  reset(): void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** Wrap all six SqliteDatabase methods in place; returns a restore function. */
  attach(db: SqliteDatabase): () => void;
  /** Restore every attached database to its original unwrapped methods. */
  restoreAll(): void;
}

export interface InstrumentedSqliteDatabase {
  db: SqliteDatabase;
  counter: SqliteCounter;
  snapshot(): SqliteCounterSnapshot;
  reset(): void;
  setEnabled(enabled: boolean): void;
  restore(): void;
}

export interface InstrumentedSqliteDriver {
  driver: SqliteDriver;
  counter: SqliteCounter;
  snapshot(): SqliteCounterSnapshot;
  reset(): void;
  setEnabled(enabled: boolean): void;
  restoreAll(): void;
}

const WRITE_SQL_RE =
  /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX)\b/i;

export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function isWriteSql(normalizedSql: string): boolean {
  if (WRITE_SQL_RE.test(normalizedSql)) return true;
  // Multi-statement exec() strings may start with PRAGMA/comment before DML/DDL.
  if (normalizedSql.includes(";")) {
    return normalizedSql
      .split(";")
      .some((part) => WRITE_SQL_RE.test(part.trim()));
  }
  return false;
}

function emptyCounts(): Omit<SqliteCounterSnapshot, "queries"> {
  return {
    readCalls: 0,
    writeCalls: 0,
    execCalls: 0,
    writeTransactions: 0,
    readTransactions: 0,
    prepareCalls: 0,
    cachedCalls: 0,
    closeCalls: 0,
    rowsReturned: 0,
    rowsChanged: 0,
  };
}

export function createSqliteCounter(options?: {
  enabled?: boolean;
}): SqliteCounter {
  let enabled = options?.enabled ?? true;
  let counts = emptyCounts();
  let queries: string[] = [];
  const restores: Array<() => void> = [];

  const recordGet = (normalized: string, hasRow: boolean) => {
    if (!enabled) return;
    if (isWriteSql(normalized)) counts.writeCalls += 1;
    else counts.readCalls += 1;
    if (hasRow) counts.rowsReturned += 1;
    queries.push(normalized);
  };

  const recordAll = (normalized: string, rowCount: number) => {
    if (!enabled) return;
    if (isWriteSql(normalized)) counts.writeCalls += 1;
    else counts.readCalls += 1;
    counts.rowsReturned += rowCount;
    queries.push(normalized);
  };

  const recordRun = (normalized: string, changes: number) => {
    if (!enabled) return;
    counts.writeCalls += 1;
    counts.rowsChanged += changes;
    queries.push(normalized);
  };

  const wrapCachedStatement = (
    statement: SqliteCachedStatement,
    normalized: string,
  ): SqliteCachedStatement => ({
    get<Row = SqliteRow>(...parameters: SqliteValue[]): Row | undefined {
      const row = statement.get<Row>(...parameters);
      recordGet(normalized, row !== undefined);
      return row;
    },
    all<Row = SqliteRow>(...parameters: SqliteValue[]): Row[] {
      const rows = statement.all<Row>(...parameters);
      recordAll(normalized, rows.length);
      return rows;
    },
    run(...parameters: SqliteValue[]) {
      const result = statement.run(...parameters);
      recordRun(normalized, result.changes);
      return result;
    },
  });

  const wrapPreparedStatement = (
    statement: SqliteStatement,
    normalized: string,
  ): SqliteStatement => ({
    ...wrapCachedStatement(statement, normalized),
    finalize() {
      statement.finalize();
    },
  });

  const attach = (db: SqliteDatabase): (() => void) => {
    const origExec = db.exec;
    const origPrepare = db.prepare;
    const origCached = db.cached;
    const origTransaction = db.transaction;
    const origReadTransaction = db.readTransaction;
    const origClose = db.close;

    let restored = false;

    db.exec = (sql: string) => {
      const normalized = normalizeSql(sql);
      origExec.call(db, sql);
      if (enabled) {
        counts.execCalls += 1;
        if (isWriteSql(normalized)) counts.writeCalls += 1;
        queries.push(normalized);
      }
    };

    db.prepare = (sql: string) => {
      const normalized = normalizeSql(sql);
      const statement = origPrepare.call(db, sql);
      if (enabled) counts.prepareCalls += 1;
      return wrapPreparedStatement(statement, normalized);
    };

    db.cached = (sql: string) => {
      const normalized = normalizeSql(sql);
      const statement = origCached.call(db, sql);
      if (enabled) counts.cachedCalls += 1;
      return wrapCachedStatement(statement, normalized);
    };

    db.transaction = <T>(operation: () => T): T => {
      if (enabled) counts.writeTransactions += 1;
      return origTransaction.call(db, operation) as T;
    };

    db.readTransaction = <T>(operation: () => T): T => {
      if (enabled) counts.readTransactions += 1;
      return origReadTransaction.call(db, operation) as T;
    };

    db.close = () => {
      if (enabled) counts.closeCalls += 1;
      origClose.call(db);
    };

    const restore = () => {
      if (restored) return;
      restored = true;
      db.exec = origExec;
      db.prepare = origPrepare;
      db.cached = origCached;
      db.transaction = origTransaction;
      db.readTransaction = origReadTransaction;
      db.close = origClose;
    };

    restores.push(restore);
    return restore;
  };

  return {
    snapshot(): SqliteCounterSnapshot {
      return {
        ...counts,
        queries: [...queries],
      };
    },
    reset() {
      counts = emptyCounts();
      queries = [];
    },
    setEnabled(next: boolean) {
      enabled = next;
    },
    isEnabled() {
      return enabled;
    },
    attach,
    restoreAll() {
      for (const restore of restores.splice(0)) restore();
    },
  };
}

/**
 * Instrument a single `SqliteDatabase` in place across all six methods
 * (`exec`, `prepare`, `cached`, `transaction`, `readTransaction`, `close`).
 */
export function instrumentSqliteDatabase(
  db: SqliteDatabase,
  options?: { enabled?: boolean },
): InstrumentedSqliteDatabase {
  const counter = createSqliteCounter(options);
  const restore = counter.attach(db);
  return {
    db,
    counter,
    snapshot: () => counter.snapshot(),
    reset: () => counter.reset(),
    setEnabled: (enabled: boolean) => counter.setEnabled(enabled),
    restore,
  };
}

/**
 * Wrap a `SqliteDriver` (defaulting to `loadSqliteDriver()`) so every database
 * opened through `loadDriver` injection is instrumented into one shared counter.
 */
export function instrumentSqliteDriver(
  baseDriver?: SqliteDriver,
  options?: { enabled?: boolean },
): InstrumentedSqliteDriver {
  const resolvedDriver = baseDriver ?? loadSqliteDriver();
  if (!resolvedDriver) {
    throw new Error("Built-in SQLite driver is unavailable in this runtime");
  }
  const counter = createSqliteCounter(options);
  const driver: SqliteDriver = {
    open(filePath, openOptions) {
      const db = resolvedDriver.open(filePath, openOptions);
      counter.attach(db);
      return db;
    },
  };
  return {
    driver,
    counter,
    snapshot: () => counter.snapshot(),
    reset: () => counter.reset(),
    setEnabled: (enabled: boolean) => counter.setEnabled(enabled),
    restoreAll: () => counter.restoreAll(),
  };
}
