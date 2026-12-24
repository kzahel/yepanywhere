import {
  closeSync,
  createReadStream,
  lstatSync,
  openSync,
  readdirSync,
  readFile as readFileCallback,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  opendir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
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
  createSqliteCounter,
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
    const origPrepare = db.prepare;
    const origCached = db.cached;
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
    // 2 DDL statements in exec() + 2 INSERT runs.
    expect(afterWrite.writeCalls).toBe(4);
    expect(afterWrite.rowsChanged).toBe(2);

    // Reset and measure read-only cached() queries in a readTransaction.
    tracked.reset();
    const savedPrepared = db.prepare("SELECT id FROM items WHERE id = ?");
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
    expect(afterRead.prepareCalls).toBe(1);
    expect(afterRead.readCalls).toBe(2);
    expect(afterRead.writeCalls).toBe(0);
    expect(afterRead.rowsReturned).toBe(2);
    expect(afterRead.rowsChanged).toBe(0);
    expect(afterRead.queries).toEqual([
      "SELECT id, kind FROM items WHERE id = ?",
      "SELECT id, kind FROM items WHERE kind = ?",
    ]);

    // Pause / resume and restore (including detaching already-prepared statements).
    tracked.setEnabled(false);
    savedPrepared.get("a");
    expect(tracked.snapshot().readCalls).toBe(2);

    tracked.setEnabled(true);
    tracked.restore();
    expect(db.prepare).toBe(origPrepare);
    expect(db.cached).toBe(origCached);
    savedPrepared.get("a");
    db.cached("SELECT id FROM items").all();
    expect(tracked.snapshot().readCalls).toBe(2);
    savedPrepared.finalize();
  });

  it("classifies WITH ... UPDATE ... RETURNING and exec() reads/DML accurately and handles double attach", () => {
    const db = openMemoryDb();
    const origPrepare = db.prepare;
    const counter = createSqliteCounter();
    counter.attach(db);
    counter.attach(db); // idempotent double-attach

    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT NOT NULL)");
    counter.reset();

    db.exec(
      "INSERT INTO items (id, kind) VALUES ('a', 'v1'), ('b', 'v1'); SELECT id FROM items;",
    );
    const afterExec = counter.snapshot();
    expect(afterExec.execCalls).toBe(1);
    expect(afterExec.writeCalls).toBe(1);
    expect(afterExec.readCalls).toBe(1);
    expect(afterExec.rowsChanged).toBe(2);

    counter.reset();
    const returned = db
      .cached(
        "WITH targets(id) AS (VALUES ('a')) UPDATE items SET kind = 'v2' WHERE id IN (SELECT id FROM targets) RETURNING id, kind",
      )
      .all<{ id: string; kind: string }>();
    expect(returned).toEqual([{ id: "a", kind: "v2" }]);

    const afterReturning = counter.snapshot();
    expect(afterReturning.writeCalls).toBe(1);
    expect(afterReturning.readCalls).toBe(0);
    expect(afterReturning.rowsReturned).toBe(1);
    expect(afterReturning.rowsChanged).toBe(1);

    // Quoted CTE name (`WITH "targets" AS (...) UPDATE ... RETURNING`) must also
    // classify as a write with accurate returned and changed row counts.
    counter.reset();
    const quotedCte = db
      .cached(
        "WITH \"targets\" AS (VALUES ('a')) UPDATE items SET kind = 'v3' WHERE id IN (SELECT column1 FROM \"targets\") RETURNING id",
      )
      .all<{ id: string }>();
    expect(quotedCte).toEqual([{ id: "a" }]);
    const afterQuotedCte = counter.snapshot();
    expect(afterQuotedCte.writeCalls).toBe(1);
    expect(afterQuotedCte.readCalls).toBe(0);
    expect(afterQuotedCte.rowsReturned).toBe(1);
    expect(afterQuotedCte.rowsChanged).toBe(1);

    // Multi-statement `exec("BEGIN; SELECT ...; UPDATE ...; COMMIT;")` must
    // split statements rather than letting `BEGIN` swallow the rest of the batch.
    counter.reset();
    db.exec(
      "BEGIN; SELECT id FROM items; UPDATE items SET kind = 'v4'; COMMIT;",
    );
    const afterTxBatch = counter.snapshot();
    expect(afterTxBatch.execCalls).toBe(1);
    expect(afterTxBatch.readCalls).toBe(1);
    expect(afterTxBatch.writeCalls).toBe(1);
    expect(afterTxBatch.rowsChanged).toBe(2);

    counter.restoreAll();
    expect(db.prepare).toBe(origPrepare);
  });

  it("instruments openDiscoveryDatabase through the loadDriver injection seam", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "sqlite-counter-driver-"));
    tempDirs.push(dataDir);
    const trackedDriver = instrumentSqliteDriver();
    const db = openDiscoveryDatabase({
      dataDir,
      loadDriver: () => trackedDriver.driver,
      probeNetworkFilesystem: () => undefined,
    });
    openDbs.push(db);

    const afterOpen = trackedDriver.snapshot();
    expect(afterOpen.execCalls).toBeGreaterThan(0);

    trackedDriver.reset();
    db.cached("SELECT 1 AS ok").get<{ ok: number }>();
    db.close();
    openDbs.pop();

    const snap = trackedDriver.snapshot();
    expect(snap.cachedCalls).toBe(1);
    expect(snap.readCalls).toBe(1);
    expect(snap.writeCalls).toBe(0);
    expect(snap.rowsReturned).toBe(1);
    expect(snap.closeCalls).toBe(1);
  });
});

describe("fs-counter helper", () => {
  it("counts async, sync, handle, encoding, symlink, and delayed-stream fs calls without double-counting", async () => {
    const trackedRoot = await mkdtemp(join(tmpdir(), "fs-counter-tracked-"));
    const outsideRoot = await mkdtemp(join(tmpdir(), "fs-counter-outside-"));
    tempDirs.push(trackedRoot, outsideRoot);

    const trackedFile = join(trackedRoot, "sample.bin");
    const outsideFile = join(outsideRoot, "ignored.txt");
    const symlinkAlias = join(outsideRoot, "link-to-tracked.bin");
    const payload = Buffer.from([
      0, 1, 2, 3, 4, 5, 6, 7, 255, 254, 253, 252, 10, 11, 12, 13,
    ]); // 16 arbitrary binary bytes
    await writeFile(trackedFile, payload);
    await writeFile(outsideFile, "outside-payload", "utf8");
    await symlink(trackedFile, symlinkAlias);

    let openedHandle: Awaited<ReturnType<typeof open>> | undefined;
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
      await (await opendir(trackedRoot)).close();
      const hexText = await readFile(trackedFile, "hex");
      expect(Buffer.from(hexText, "hex")).toEqual(payload);

      // Binary readFileSync must NOT double-count via internal openSync/readSync.
      const binBuf = readFileSync(trackedFile);
      expect(binBuf).toEqual(payload);

      // Symlink alias from outsideRoot pointing into trackedRoot must be counted.
      const viaLink = await readFile(symlinkAlias);
      expect(viaLink).toEqual(payload);

      // FileHandle open + read (also kept open to verify cleanup after scope exit).
      openedHandle = await open(trackedFile, "r");
      const buf = Buffer.alloc(6);
      await openedHandle.read(buf, 0, 6, 0);

      // Delayed ReadStream consumer: stream must stay paused until consumed.
      const stream = createReadStream(trackedFile);
      expect(stream.readableFlowing).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stream.readableFlowing).toBeNull();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks)).toEqual(payload);

      // Explicit sync calls.
      statSync(trackedFile);
      lstatSync(trackedFile);
      readdirSync(trackedRoot);
      const fd = openSync(trackedFile, "r");
      try {
        const syncBuf = Buffer.alloc(4);
        readSync(fd, syncBuf, 0, 4, 0);
      } finally {
        closeSync(fd);
      }
    });

    // Opened handle must stop recording and have its original methods restored.
    try {
      const afterBuf = Buffer.alloc(4);
      await openedHandle!.read(afterBuf, 0, 4, 0);
    } finally {
      await openedHandle!.close();
    }

    expect(counts.stat).toBe(2);
    expect(counts.lstat).toBe(2);
    expect(counts.readdir).toBe(3);
    expect(counts.readFile).toBe(3); // fsp.readFile(hex) + readFileSync(bin) + fsp.readFile(symlink)
    expect(counts.open).toBe(3); // fsp.open + createReadStream + openSync (not readFileSync!)
    expect(counts.read).toBeGreaterThanOrEqual(3); // handle.read + stream chunk + readSync
    expect(counts.bytesRead).toBe(16 + 16 + 16 + 6 + 16 + 4);
  });

  it("handles overlapping scopes and throws without clobbering or leaking hooks", async () => {
    const rootA = await mkdtemp(join(tmpdir(), "fs-counter-overlap-a-"));
    const rootB = await mkdtemp(join(tmpdir(), "fs-counter-overlap-b-"));
    tempDirs.push(rootA, rootB);
    const fileA = join(rootA, "a.txt");
    const fileB = join(rootB, "b.txt");
    await writeFile(fileA, "aaaa");
    await writeFile(fileB, "bbbbbb");

    let releaseA!: () => void;
    let enteredB!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const waitB = new Promise<void>((resolve) => {
      enteredB = resolve;
    });

    const scopeA = withFsCounters({ root: rootA }, async () => {
      await readFile(fileA);
      await gateA;
      throw new Error("boom in A");
    });

    const scopeB = withFsCounters({ root: rootB }, async () => {
      enteredB();
      await readFile(fileB);
      // Exit A while B is still active!
      releaseA();
      await expect(scopeA).rejects.toThrow("boom in A");
      // B must STILL have active hooks and count this read!
      await readFile(fileB);
    });

    await waitB;
    const resultB = await scopeB;
    expect(resultB.counts.readFile).toBe(2);
    expect(resultB.counts.bytesRead).toBe(12);
  });

  it("reports exact raw bytes independent of encoding even for invalid UTF-8 binary data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fs-counter-raw-bytes-"));
    tempDirs.push(dir);
    const binFile = join(dir, "invalid-utf8.bin");
    // 10 raw bytes containing invalid UTF-8 sequences (0xff, 0xfe, 0xfd, 0x80, 0xc0, 0xaf)
    // which inflate to >20 bytes when reconstructed from decoded UTF-8 text.
    const raw = Buffer.from([
      0xff, 0xfe, 0xfd, 0x80, 0x41, 0x42, 0xc0, 0xaf, 0xe0, 0x80,
    ]);
    await writeFile(binFile, raw);

    const { counts } = await withFsCounters({ root: dir }, async () => {
      // 1. fs/promises readFile with "utf8"
      const textAsync = await readFile(binFile, "utf8");
      expect(textAsync).toBe(raw.toString("utf8"));

      // 2. fs.readFileSync with "utf8"
      const textSync = readFileSync(binFile, "utf8");
      expect(textSync).toBe(raw.toString("utf8"));

      // 3. callback fs.readFile with "utf8"
      const textCb = await new Promise<string>((resolve, reject) => {
        readFileCallback(binFile, "utf8", (err, data) => {
          if (err) reject(err);
          else resolve(data);
        });
      });
      expect(textCb).toBe(raw.toString("utf8"));

      // 4. FileHandle.readFile with "utf8"
      const handle = await open(binFile, "r");
      try {
        const textHandle = await handle.readFile("utf8");
        expect(textHandle).toBe(raw.toString("utf8"));
      } finally {
        await handle.close();
      }

      // 5. createReadStream with { encoding: "utf8" }
      const stream = createReadStream(binFile, { encoding: "utf8" });
      let streamed = "";
      for await (const chunk of stream) streamed += chunk;
      expect(streamed).toBe(raw.toString("utf8"));
    });

    expect(counts.readFile).toBe(4);
    expect(counts.bytesRead).toBe(raw.byteLength * 5);
  });
});

describe("query-plan helper", () => {
  it("accepts indexed SEARCH and covering-index SCAN while rejecting unindexed and aliased table SCANs", () => {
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

    // Covering-index ORDER BY ... LIMIT 1 uses `SCAN entries USING COVERING INDEX` and must pass.
    const coveringPlan = assertNoFullTableScan(
      db,
      "SELECT project_id FROM entries ORDER BY project_id LIMIT 1",
      [],
      { requireDetail: /USING COVERING INDEX idx_entries_project/ },
    );
    expect(coveringPlan.length).toBeGreaterThan(0);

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

    // Aliased table scans (`FROM entries AS a`, `FROM entries a`, and comma-joins
    // `FROM other, entries AS a`) must all be caught when `targetTables: ["entries"]`
    // is specified.
    db.exec("CREATE TABLE other (id TEXT PRIMARY KEY);");
    expect(() =>
      assertNoFullTableScan(
        db,
        "SELECT a.id FROM entries AS a WHERE a.title = ?",
        ["hello"],
        { targetTables: ["entries"] },
      ),
    ).toThrow(/full-table SCAN/i);
    expect(() =>
      assertNoFullTableScan(
        db,
        "SELECT a.id FROM entries a WHERE a.title = ?",
        ["hello"],
        { targetTables: ["entries"] },
      ),
    ).toThrow(/full-table SCAN/i);
    expect(() =>
      assertNoFullTableScan(db, "SELECT * FROM other, entries AS a", [], {
        targetTables: ["entries"],
      }),
    ).toThrow(/full-table SCAN/i);
    // Non-targeted table scans in the same comma-join should not fail when
    // `targetTables` explicitly scopes to an unrelated table.
    expect(
      assertNoFullTableScan(db, "SELECT * FROM other, entries AS a", [], {
        targetTables: ["unrelated"],
      }).length,
    ).toBeGreaterThan(0);
  });
});
