import {
  createReadStream,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  closeSync,
} from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadSqliteDriver,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";
import { withFsCounters } from "./helpers/fs-counter.js";
import {
  assertNoFullTableScan,
  explainQueryPlan,
} from "./helpers/query-plan.js";
import {
  instrumentSqliteDatabase,
  instrumentSqliteDriver,
} from "./helpers/sqlite-counter.js";

const openDbs: SqliteDatabase[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function openMemoryDb(): SqliteDatabase {
  const driver = loadSqliteDriver();
  if (!driver) throw new Error("SQLite driver unavailable");
  const db = driver.open(":memory:");
  openDbs.push(db);
  return db;
}

describe("sqlite-counter helper", () => {
  it("tracks all six SqliteDatabase methods including db.cached() and restores cleanly", () => {
    const db = openMemoryDb();
    const tracked = instrumentSqliteDatabase(db);

    db.exec(
      "CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL); CREATE INDEX idx_items_kind ON items(kind);",
    );
    db.transaction(() => {
      const insert = db.prepare("INSERT INTO items (id, kind) VALUES (?, ?)");
      insert.run("a", "alpha");
      insert.run("b", "beta");
      insert.finalize();
    });

    const afterWrite = tracked.snapshot();
    expect(afterWrite.execCalls).toBe(1);
    expect(afterWrite.writeTransactions).toBe(1);
    expect(afterWrite.readTransactions).toBe(0);
    expect(afterWrite.prepareCalls).toBe(1);
    expect(afterWrite.writeCalls).toBe(3); // 1 CREATE TABLE exec + 2 INSERT runs
    expect(afterWrite.rowsChanged).toBe(2);

    // Reset and measure read-only cached() queries in a readTransaction.
    tracked.reset();
    const rows = db.readTransaction(() => {
      const one = db
        .cached("SELECT id, kind FROM items WHERE id = ?")
        .get<{ id: string; kind: string }>("a");
      const all = db
        .cached("SELECT id, kind FROM items WHERE kind = ?")
        .all<{ id: string; kind: string }>("beta");
      return { one, all };
    });

    expect(rows.one?.id).toBe("a");
    expect(rows.all).toHaveLength(1);

    const afterRead = tracked.snapshot();
    expect(afterRead.readTransactions).toBe(1);
    expect(afterRead.writeTransactions).toBe(0);
    expect(afterRead.cachedCalls).toBe(2);
    expect(afterRead.prepareCalls).toBe(0);
    expect(afterRead.readCalls).toBe(2);
    expect(afterRead.writeCalls).toBe(0);
    expect(afterRead.rowsReturned).toBe(2);
    expect(afterRead.rowsChanged).toBe(0);
    expect(afterRead.queries).toEqual([
      "SELECT id, kind FROM items WHERE id = ?",
      "SELECT id, kind FROM items WHERE kind = ?",
    ]);

    // Pause / resume and restore.
    tracked.setEnabled(false);
    db.cached("SELECT id FROM items").all();
    expect(tracked.snapshot().readCalls).toBe(2);

    tracked.setEnabled(true);
    tracked.restore();
    db.cached("SELECT id FROM items").all();
    expect(tracked.snapshot().readCalls).toBe(2);
  });

  it("wraps driver.open() via loadDriver injection and tracks close()", () => {
    const trackedDriver = instrumentSqliteDriver();
    const db = trackedDriver.driver.open(":memory:");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.cached("INSERT INTO t (id) VALUES (?)").run(1);
    db.cached("SELECT id FROM t WHERE id = ?").get(1);
    db.close();

    const snap = trackedDriver.snapshot();
    expect(snap.execCalls).toBe(1);
    expect(snap.cachedCalls).toBe(2);
    expect(snap.writeCalls).toBe(2);
    expect(snap.readCalls).toBe(1);
    expect(snap.rowsReturned).toBe(1);
    expect(snap.rowsChanged).toBe(1);
    expect(snap.closeCalls).toBe(1);
  });
});

describe("fs-counter helper", () => {
  it("counts async, sync, handle, and stream fs calls scoped to root and restores bindings", async () => {
    const trackedRoot = await mkdtemp(join(tmpdir(), "fs-counter-tracked-"));
    const outsideRoot = await mkdtemp(join(tmpdir(), "fs-counter-outside-"));
    tempDirs.push(trackedRoot, outsideRoot);

    const trackedFile = join(trackedRoot, "sample.txt");
    const outsideFile = join(outsideRoot, "ignored.txt");
    const payload = "0123456789abcdef"; // 16 bytes
    await writeFile(trackedFile, payload, "utf8");
    await writeFile(outsideFile, "outside-payload", "utf8");

    const { counts } = await withFsCounters({ root: trackedRoot }, async () => {
      // Outside root must be ignored completely.
      await stat(outsideFile);
      await readFile(outsideFile, "utf8");
      statSync(outsideFile);
      readFileSync(outsideFile, "utf8");

      // Async named imports from node:fs/promises (exercising syncBuiltinESMExports).
      await stat(trackedFile);
      await lstat(trackedFile);
      await readdir(trackedRoot);
      const text = await readFile(trackedFile, "utf8");
      expect(text).toBe(payload);

      // FileHandle open + read.
      const handle = await open(trackedFile, "r");
      try {
        const buf = Buffer.alloc(6);
        await handle.read(buf, 0, 6, 0);
      } finally {
        await handle.close();
      }

      // Stream read.
      const stream = createReadStream(trackedFile);
      let streamed = 0;
      for await (const chunk of stream) {
        streamed += Buffer.byteLength(chunk);
      }
      expect(streamed).toBe(16);

      // Sync calls.
      statSync(trackedFile);
      lstatSync(trackedFile);
      readdirSync(trackedRoot);
      const fd = openSync(trackedFile, "r");
      try {
        const buf = Buffer.alloc(4);
        readSync(fd, buf, 0, 4, 0);
      } finally {
        closeSync(fd);
      }
    });

    expect(counts.stat).toBe(2);
    expect(counts.lstat).toBe(2);
    expect(counts.readdir).toBe(2);
    expect(counts.readFile).toBe(1);
    expect(counts.open).toBe(3); // fsp.open + createReadStream + openSync
    expect(counts.read).toBeGreaterThanOrEqual(3); // handle.read + stream chunk + readSync
    expect(counts.bytesRead).toBe(16 + 6 + 16 + 4);

    // Verify restoration: subsequent fs calls still work and do not throw.
    const afterText = await readFile(trackedFile, "utf8");
    expect(afterText).toBe(payload);
  });
});

describe("query-plan helper", () => {
  it("accepts indexed lookups and rejects full-table SCANs", () => {
    const db = openMemoryDb();
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL
      );
      CREATE INDEX idx_entries_project ON entries(project_id);
    `);

    const indexedPlan = assertNoFullTableScan(
      db,
      "SELECT id FROM entries WHERE project_id = ?",
      ["proj-1"],
      { requireDetail: /SEARCH entries USING (?:COVERING )?INDEX/ },
    );
    expect(indexedPlan.length).toBeGreaterThan(0);

    // Parameter-bound json_each virtual table scan + indexed lookup must pass.
    const jsonEachPlan = assertNoFullTableScan(
      db,
      "SELECT id FROM entries WHERE id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(["a", "b"])],
      { requireDetail: /SEARCH entries USING/ },
    );
    expect(jsonEachPlan.length).toBeGreaterThan(0);

    // Unindexed column filter causes a full-table SCAN and must throw.
    const badPlan = explainQueryPlan(
      db,
      "SELECT id FROM entries WHERE title = ?",
      ["hello"],
    );
    expect(badPlan.some((row) => /^SCAN entries\b/.test(row.detail))).toBe(
      true,
    );
    expect(() =>
      assertNoFullTableScan(db, "SELECT id FROM entries WHERE title = ?", [
        "hello",
      ]),
    ).toThrow(/full-table SCAN/i);
  });
});
