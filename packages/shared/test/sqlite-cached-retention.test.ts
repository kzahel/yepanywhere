import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSqliteOrThrow,
  SQLITE_STATEMENT_CACHE_SIZE,
  SqliteStatementCeilingError,
} from "../src/sqlite.js";

/**
 * `cached()` statements bypass YEP_SQLITE_STATEMENT_CEILING, so their retention
 * needs its own bound. Node's StatementSync has no finalize and hides the
 * count; giving each one the finalize Bun has makes the adapter release them
 * the way it does there, and lets these tests count what is still held.
 */
function trackNativeStatements() {
  const held = new Set<StatementSync>();
  const prepared = new Map<string, number>();
  let peak = 0;
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    const statement = prepare.call(this, sql);
    held.add(statement);
    peak = Math.max(peak, held.size);
    prepared.set(sql, (prepared.get(sql) ?? 0) + 1);
    return Object.assign(statement, {
      finalize: () => {
        // A second finalize would be a use after release on Bun.
        expect(held.delete(statement)).toBe(true);
      },
    });
  });
  return { held, prepared, peak: () => peak };
}

describe("cached SQLite statement retention", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("holds at most the cache size however many distinct statements run", () => {
    const native = trackNativeStatements();
    const db = openSqliteOrThrow(":memory:");
    db.exec("CREATE TABLE t (n INTEGER)");
    const hot = "SELECT COUNT(*) AS c FROM t";
    const insert = db.cached("INSERT INTO t VALUES (?)");
    insert.run(0);
    for (let i = 1; i <= SQLITE_STATEMENT_CACHE_SIZE * 4; i++) {
      expect(db.cached(`SELECT ${i} AS v`).get()).toEqual({ v: i });
      expect(db.cached(hot).get()).toEqual({ c: 1 });
    }
    expect(native.peak()).toBe(SQLITE_STATEMENT_CACHE_SIZE);
    // Eviction is by recency, so a statement in steady use is compiled once.
    expect(native.prepared.get(hot)).toBe(1);
    // A handle kept across its statement's eviction compiles it again.
    expect(insert.run(1).changes).toBe(1);
    expect(native.prepared.get("INSERT INTO t VALUES (?)")).toBe(2);
    expect(native.held.size).toBe(SQLITE_STATEMENT_CACHE_SIZE);
    db.close();
    expect(native.held.size).toBe(0);
  });

  it("compiles a statement once for any number of calls", () => {
    const native = trackNativeStatements();
    const db = openSqliteOrThrow(":memory:");
    for (let i = 0; i < 1_000; i++) db.cached("SELECT ? AS v").get(i);
    expect(native.prepared.get("SELECT ? AS v")).toBe(1);
    expect(native.held.size).toBe(1);
    db.close();
  });

  it("neither spends nor hides the live-statement ceiling", () => {
    vi.stubEnv("YEP_SQLITE_STATEMENT_CEILING", "3");
    const db = openSqliteOrThrow(":memory:");
    try {
      const cache = () => {
        for (let i = 0; i < 20; i++) db.cached(`SELECT ${i} AS v`).get();
      };
      cache();
      const leak = () => db.prepare("SELECT 'leaked'");
      for (let i = 0; i < 3; i++) leak();
      cache();
      expect(leak).toThrow(SqliteStatementCeilingError);
      expect(leak).toThrow(/SELECT 'leaked'/);
    } finally {
      db.close();
    }
  });
});
