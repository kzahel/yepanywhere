import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    const channel = new BroadcastChannel(randomUUID());
    channel.unref();
    const entered = new Promise<void>((resolve) => {
      channel.onmessage = () => resolve();
    });
    // Blocks forever on one marked query, so the stall does not depend on how
    // long a slow query takes.
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import { BroadcastChannel } from "node:worker_threads";
      import ${JSON.stringify(worker.href)};
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function(sql, ...rest) {
        if (sql.includes("stall-worker")) {
          const channel = new BroadcastChannel(${JSON.stringify(channel.name)});
          channel.postMessage("entered");
          channel.close();
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return prepare.call(this, sql, ...rest);
      };
    `;
    const host = new ProviderSqliteWorkerHost({
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    });
    hosts.push(host);

    try {
      await expect(
        host.run({
          op: "query",
          path: dbPath,
          sql: "INSERT INTO items VALUES ('x', 1)",
          mode: "get",
        }),
      ).rejects.toThrow(/readonly|read-only/i);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = host.run({
        op: "query",
        path: dbPath,
        sql: "SELECT 1 /* stall-worker */",
        mode: "get",
      });
      const stalled = expect(pending).rejects.toThrow(
        "Provider SQLite worker stalled",
      );
      // The main loop can process a message while the SQLite worker is held.
      await Promise.race([entered, pending]);
      expect(host.getStats().pendingJobs).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      await stalled;
    } finally {
      vi.useRealTimers();
      channel.close();
    }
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
