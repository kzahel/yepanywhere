import {
  loadSqliteDriver,
  type SqliteCachedStatement,
  type SqliteDatabase,
  type SqliteDriver,
  type SqliteRow,
  type SqliteStatement,
  type SqliteValue,
} from "../../../src/storage/sqlite.js";

/**
 * Metrics observable at the `SqliteDatabase` adapter boundary:
 * - `readCalls`: `.get()`/`.all()` on read statements plus read statements
 *   executed via `db.exec()` (`SELECT`, `VALUES`, `EXPLAIN`, read-only `PRAGMA`).
 * - `writeCalls`: `.run()` calls, write/DML statements executed via `.get()`/
 *   `.all()` (such as `WITH ... UPDATE ... RETURNING`), and DDL/DML statements
 *   executed via `db.exec()`.
 * - `rowsReturned`: rows returned from `.get()`/`.all()` (`db.exec()` discards
 *   result rows, so `exec("SELECT ...")` increments `readCalls` without
 *   observable `rowsReturned`).
 * - `rowsChanged`: rows modified by `.run()`, DML `RETURNING` via `.get()`/
 *   `.all()`, and DML via `db.exec()` (measured via SQLite `total_changes()`
 *   deltas for `exec`/DML-`RETURNING` without touching the live-statement
 *   ceiling).
 */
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
  /**
   * Wrap all six SqliteDatabase methods in place; idempotent per database and
   * returns a restore function that also detaches previously prepared/cached
   * statements from this counter.
   */
  attach(db: SqliteDatabase): () => void;
  /** Restore every attached database in LIFO order to its unwrapped methods. */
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

interface SqlClassification {
  isRead: boolean;
  isWrite: boolean;
  isDml: boolean;
}

const DML_VERBS = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE"]);
const DDL_VERBS = new Set(["CREATE", "DROP", "ALTER", "VACUUM", "REINDEX"]);
const READ_VERBS = new Set(["SELECT", "VALUES", "EXPLAIN"]);

export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function skipWhitespaceAndComments(sql: string, start: number): number {
  let i = start;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readWord(sql: string, start: number): { word: string; next: number } {
  const i = skipWhitespaceAndComments(sql, start);
  let end = i;
  while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end += 1;
  return { word: sql.slice(i, end).toUpperCase(), next: end };
}

function readIdentifier(
  sql: string,
  start: number,
): { ident: string; next: number } {
  const i = skipWhitespaceAndComments(sql, start);
  if (i >= sql.length) return { ident: "", next: i };
  const ch = sql[i]!;
  if (ch === '"' || ch === "`") {
    let end = i + 1;
    while (end < sql.length) {
      if (sql[end] === ch) {
        if (sql[end + 1] === ch) {
          end += 2;
          continue;
        }
        return { ident: sql.slice(i + 1, end), next: end + 1 };
      }
      end += 1;
    }
    return { ident: sql.slice(i + 1), next: end };
  }
  if (ch === "[") {
    const close = sql.indexOf("]", i + 1);
    if (close !== -1) {
      return { ident: sql.slice(i + 1, close), next: close + 1 };
    }
  }
  const { word, next } = readWord(sql, i);
  return { ident: word, next };
}

function skipBalancedParens(sql: string, start: number): number {
  let i = start;
  let depth = 0;
  let quote: string | null = null;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i += 2;
        else {
          quote = null;
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

/**
 * Find the main statement verb, skipping leading comments and `WITH [RECURSIVE]`
 * CTE definitions so `WITH cte AS (...) UPDATE ... RETURNING ...` is classified
 * as `UPDATE` rather than a read.
 */
function primaryVerb(statement: string): string {
  let cursor = skipWhitespaceAndComments(statement, 0);
  const first = readWord(statement, cursor);
  if (first.word !== "WITH") return first.word;

  cursor = skipWhitespaceAndComments(statement, first.next);
  const maybeRecursive = readWord(statement, cursor);
  if (maybeRecursive.word === "RECURSIVE") {
    cursor = maybeRecursive.next;
  }

  for (;;) {
    // Skip CTE name (quoted or unquoted) and optional column list `(col1, col2)`.
    cursor = skipWhitespaceAndComments(statement, cursor);
    const cteName = readIdentifier(statement, cursor);
    if (!cteName.ident) return "";
    cursor = skipWhitespaceAndComments(statement, cteName.next);
    if (statement[cursor] === "(") {
      cursor = skipBalancedParens(statement, cursor);
      cursor = skipWhitespaceAndComments(statement, cursor);
    }
    const asWord = readWord(statement, cursor);
    if (asWord.word !== "AS") return asWord.word;
    cursor = skipWhitespaceAndComments(statement, asWord.next);
    // Optional `[NOT] MATERIALIZED`
    const nextWord = readWord(statement, cursor);
    if (nextWord.word === "NOT") {
      cursor = readWord(statement, nextWord.next).next;
      cursor = skipWhitespaceAndComments(statement, cursor);
    } else if (nextWord.word === "MATERIALIZED") {
      cursor = skipWhitespaceAndComments(statement, nextWord.next);
    }
    if (statement[cursor] !== "(") return "";
    cursor = skipBalancedParens(statement, cursor);
    cursor = skipWhitespaceAndComments(statement, cursor);
    if (statement[cursor] === ",") {
      cursor += 1;
      continue;
    }
    return readWord(statement, cursor).word;
  }
}

function splitSqlStatements(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let beginDepth = 0;
  let stmtWords: string[] = [];
  let inTrigger = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i += 2;
        else {
          quote = null;
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end += 1;
      const word = sql.slice(i, end).toUpperCase();
      if (stmtWords.length < 3) {
        stmtWords.push(word);
        if (
          stmtWords[0] === "CREATE" &&
          (stmtWords[1] === "TRIGGER" ||
            ((stmtWords[1] === "TEMP" || stmtWords[1] === "TEMPORARY") &&
              stmtWords[2] === "TRIGGER"))
        ) {
          inTrigger = true;
        }
      }
      // Only compound `CREATE [TEMP] TRIGGER ... BEGIN ... END;` blocks contain
      // semicolons inside `BEGIN ... END`. Standalone `BEGIN; ... COMMIT;`
      // transactions split normally on `;`.
      if (inTrigger) {
        if (word === "BEGIN") beginDepth += 1;
        else if (word === "END" && beginDepth > 0) beginDepth -= 1;
      }
      i = end;
      continue;
    }
    if (ch === ";" && beginDepth === 0) {
      const chunk = sql.slice(start, i).trim();
      if (chunk) parts.push(chunk);
      start = i + 1;
      stmtWords = [];
      inTrigger = false;
    }
    i += 1;
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function classifySingleStatement(statement: string): SqlClassification {
  const verb = primaryVerb(statement);
  if (DML_VERBS.has(verb)) {
    return { isRead: false, isWrite: true, isDml: true };
  }
  if (DDL_VERBS.has(verb)) {
    return { isRead: false, isWrite: true, isDml: false };
  }
  if (READ_VERBS.has(verb)) {
    return { isRead: true, isWrite: false, isDml: false };
  }
  if (verb === "PRAGMA") {
    // `PRAGMA name = value` writes configuration; bare `PRAGMA name` reads.
    const isAssign = /\bPRAGMA\s+[\w.]+\s*=/.test(statement.toUpperCase());
    return { isRead: !isAssign, isWrite: false, isDml: false };
  }
  return { isRead: false, isWrite: false, isDml: false };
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
  const attachedByDb = new Map<SqliteDatabase, () => void>();
  const restoreStack: Array<() => void> = [];

  const attach = (db: SqliteDatabase): (() => void) => {
    const existing = attachedByDb.get(db);
    if (existing) return existing;

    const origExec = db.exec;
    const origPrepare = db.prepare;
    const origCached = db.cached;
    const origTransaction = db.transaction;
    const origReadTransaction = db.readTransaction;
    const origClose = db.close;

    let attachmentActive = true;

    const readTotalChanges = (): number | undefined => {
      try {
        const row = origCached
          .call(db, "SELECT total_changes() AS c")
          .get<{ c: number }>();
        return typeof row?.c === "number" ? row.c : undefined;
      } catch {
        return undefined;
      }
    };

    const isRecording = () => enabled && attachmentActive;

    const wrapCachedStatement = (
      statement: SqliteCachedStatement,
      normalized: string,
      classification: SqlClassification,
    ): SqliteCachedStatement => ({
      get<Row = SqliteRow>(...parameters: SqliteValue[]): Row | undefined {
        const recordNow = isRecording();
        const before =
          recordNow && classification.isDml ? readTotalChanges() : undefined;
        const row = statement.get<Row>(...parameters);
        if (recordNow) {
          if (classification.isWrite) counts.writeCalls += 1;
          else counts.readCalls += 1;
          if (row !== undefined) counts.rowsReturned += 1;
          if (before !== undefined) {
            const after = readTotalChanges();
            if (after !== undefined && after > before) {
              counts.rowsChanged += after - before;
            }
          }
          queries.push(normalized);
        }
        return row;
      },
      all<Row = SqliteRow>(...parameters: SqliteValue[]): Row[] {
        const recordNow = isRecording();
        const before =
          recordNow && classification.isDml ? readTotalChanges() : undefined;
        const rows = statement.all<Row>(...parameters);
        if (recordNow) {
          if (classification.isWrite) counts.writeCalls += 1;
          else counts.readCalls += 1;
          counts.rowsReturned += rows.length;
          if (before !== undefined) {
            const after = readTotalChanges();
            if (after !== undefined && after > before) {
              counts.rowsChanged += after - before;
            }
          }
          queries.push(normalized);
        }
        return rows;
      },
      run(...parameters: SqliteValue[]) {
        const result = statement.run(...parameters);
        if (isRecording()) {
          counts.writeCalls += 1;
          counts.rowsChanged += result.changes;
          queries.push(normalized);
        }
        return result;
      },
    });

    const wrapPreparedStatement = (
      statement: SqliteStatement,
      normalized: string,
      classification: SqlClassification,
    ): SqliteStatement => ({
      ...wrapCachedStatement(statement, normalized, classification),
      finalize() {
        statement.finalize();
      },
    });

    db.exec = (sql: string) => {
      const normalized = normalizeSql(sql);
      const recordNow = isRecording();
      const parts = recordNow ? splitSqlStatements(sql) : [];
      const classifications = parts.map(classifySingleStatement);
      const hasDml = classifications.some((c) => c.isDml);
      const before = recordNow && hasDml ? readTotalChanges() : undefined;

      origExec.call(db, sql);

      if (recordNow) {
        counts.execCalls += 1;
        for (const c of classifications) {
          if (c.isWrite) counts.writeCalls += 1;
          else if (c.isRead) counts.readCalls += 1;
        }
        if (before !== undefined) {
          const after = readTotalChanges();
          if (after !== undefined && after > before) {
            counts.rowsChanged += after - before;
          }
        }
        queries.push(normalized);
      }
    };

    db.prepare = (sql: string) => {
      const normalized = normalizeSql(sql);
      const statement = origPrepare.call(db, sql);
      if (isRecording()) counts.prepareCalls += 1;
      return wrapPreparedStatement(
        statement,
        normalized,
        classifySingleStatement(sql),
      );
    };

    db.cached = (sql: string) => {
      const normalized = normalizeSql(sql);
      const statement = origCached.call(db, sql);
      if (isRecording()) counts.cachedCalls += 1;
      return wrapCachedStatement(
        statement,
        normalized,
        classifySingleStatement(sql),
      );
    };

    db.transaction = <T>(operation: () => T): T => {
      if (isRecording()) counts.writeTransactions += 1;
      return origTransaction.call(db, operation) as T;
    };

    db.readTransaction = <T>(operation: () => T): T => {
      if (isRecording()) counts.readTransactions += 1;
      return origReadTransaction.call(db, operation) as T;
    };

    db.close = () => {
      if (isRecording()) counts.closeCalls += 1;
      origClose.call(db);
    };

    const restore = () => {
      if (!attachmentActive) return;
      attachmentActive = false;
      attachedByDb.delete(db);
      db.exec = origExec;
      db.prepare = origPrepare;
      db.cached = origCached;
      db.transaction = origTransaction;
      db.readTransaction = origReadTransaction;
      db.close = origClose;
    };

    attachedByDb.set(db, restore);
    restoreStack.push(restore);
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
      // Restore in LIFO order so chained wrappers unwind cleanly.
      while (restoreStack.length > 0) {
        const restore = restoreStack.pop();
        restore?.();
      }
      attachedByDb.clear();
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
