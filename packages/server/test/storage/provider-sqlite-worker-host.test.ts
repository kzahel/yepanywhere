import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProviderSqliteWorkerHost,
  type ProviderSqliteQueryResult,
} from "../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";

describe("ProviderSqliteWorkerHost", () => {
  const dirs: string[] = [];
  const hosts: ProviderSqliteWorkerHost[] = [];

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDb(): string {
    const dir = mkdtempSync(join(tmpdir(), "ya-provider-worker-"));
    dirs.push(dir);
    const dbPath = join(dir, "provider.sqlite");
    const db = openSqliteOrThrow(dbPath);
    try {
      db.exec(
        "PRAGMA journal_mode = WAL; CREATE TABLE items (id TEXT PRIMARY KEY, val INTEGER)",
      );
      db.cached("INSERT INTO items VALUES (?, ?)").run("a", 42);
    } finally {
      db.close();
    }
    return dbPath;
  }

  it("runs slow SQLite queries off the main event loop without stalling timers", async () => {
    const dbPath = makeDb();
    const host = new ProviderSqliteWorkerHost();
    hosts.push(host);

    // Warm up worker spawn before measuring loop responsiveness.
    const warm = await host.run<ProviderSqliteQueryResult<{ val: number }>>({
      op: "query",
      path: dbPath,
      sql: "SELECT val FROM items WHERE id = ?",
      params: ["a"],
      mode: "get",
    });
    expect(warm.unavailable).toBe(false);
    expect(warm.value).toEqual({ val: 42 });

    // Run a CPU-heavy SQLite CTE inside the worker while counting 5ms ticks on the main loop.
    let ticks = 0;
    const h = monitorEventLoopDelay({ resolution: 1 });
    h.enable();
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    let result: ProviderSqliteQueryResult<{ total: number }>;
    try {
      result = await host.run<ProviderSqliteQueryResult<{ total: number }>>({
        op: "query",
        path: dbPath,
        sql: "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 250000) SELECT sum(x) AS total FROM cnt",
        mode: "get",
      });
    } finally {
      clearInterval(timer);
      h.disable();
    }

    expect(result.unavailable).toBe(false);
    expect(result.value?.total).toBe((250000 * 250001) / 2);
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(host.getStats().completedJobs).toBe(2);
  });

  it("evicts a cached batch connection when rollback fails", async () => {
    const path = makeDb();
    const worker = new URL(
      "../../src/storage/provider-sqlite-worker.mjs",
      import.meta.url,
    );
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import ${JSON.stringify(worker.href)};
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === "ROLLBACK") throw new Error("simulated rollback failure");
        return exec.call(this, sql);
      };
    `;
    const host = new ProviderSqliteWorkerHost({
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    });
    hosts.push(host);
    const batch = (sql: string) =>
      host.run({
        op: "batchQuery",
        path,
        keepOpen: true,
        transactional: true,
        steps: [{ mode: "get", sql }],
      });
    await expect(batch("SELECT * FROM missing")).rejects.toThrow(
      "no such table: missing",
    );
    // Reusing the failed transaction would make the next BEGIN fail.
    expect(await batch("SELECT val FROM items")).toMatchObject({
      results: [{ val: 42 }],
    });
    expect(host.getStats().workersStarted).toBe(1);
  });

  it("enforces read-only access and recycles the worker after a stall timeout", async () => {
    const dbPath = makeDb();
    const worker = new URL(
      "../../src/storage/provider-sqlite-worker.mjs",
      import.meta.url,
    );
    // Blocks forever on one marked query, so the stall does not depend on how
    // long a slow query takes.
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import ${JSON.stringify(worker.href)};
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function(sql, ...rest) {
        if (sql.includes("stall-worker"))
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        return prepare.call(this, sql, ...rest);
      };
    `;
    // The ceiling also covers starting a replacement worker, which passed
    // 250ms in CI 50989126969. Allow 4x that observed limit.
    const host = new ProviderSqliteWorkerHost({
      stallMs: 1_000,
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    });
    hosts.push(host);

    await expect(
      host.run({
        op: "query",
        path: dbPath,
        sql: "INSERT INTO items VALUES ('x', 1)",
        mode: "get",
      }),
    ).rejects.toThrow(/readonly|read-only/i);

    // Exceed the stall ceiling, then verify a fresh worker serves the next query.
    await expect(
      host.run({
        op: "query",
        path: dbPath,
        sql: "SELECT 1 /* stall-worker */",
        mode: "get",
      }),
    ).rejects.toThrow("Provider SQLite worker stalled");
    expect(host.getStats().workersFailed).toBe(1);

    const recovered = await host.run<
      ProviderSqliteQueryResult<{ val: number }>
    >({
      op: "query",
      path: dbPath,
      sql: "SELECT val FROM items WHERE id = ?",
      params: ["a"],
      mode: "get",
    });
    expect(recovered.value).toEqual({ val: 42 });
    expect(host.getStats().workersStarted).toBe(2);
    await host.closePath(dbPath);
  });
});
