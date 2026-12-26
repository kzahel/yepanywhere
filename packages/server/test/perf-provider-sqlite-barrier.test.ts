import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPerfProviderSqliteBarrierWorker } from "../src/perf-provider-sqlite-barrier.js";
import { ProviderSqliteWorkerHost } from "../src/storage/provider-sqlite-worker-host.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ya-sqlite-barrier-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const PERF_RUN_ID = "ya-perf-suite-unit";

describe("the provider SQLite barrier", () => {
  it("is absent unless asked for, and refused outside a suite run", () => {
    const YA_PERF_PROVIDER_SQLITE_BARRIER = root;
    expect(readPerfProviderSqliteBarrierWorker({})).toBeUndefined();
    expect(
      readPerfProviderSqliteBarrierWorker({ PERF_RUN_ID }),
    ).toBeUndefined();
    for (const env of [
      { YA_PERF_PROVIDER_SQLITE_BARRIER },
      { YA_PERF_PROVIDER_SQLITE_BARRIER, PERF_RUN_ID: "" },
      { YA_PERF_PROVIDER_SQLITE_BARRIER, PERF_RUN_ID: "my-run" },
    ])
      expect(() => readPerfProviderSqliteBarrierWorker(env)).toThrow(
        /requires a tracked performance-suite run/,
      );
    for (const directory of ["relative", join(root, "missing"), ""])
      expect(() =>
        readPerfProviderSqliteBarrierWorker({
          PERF_RUN_ID,
          YA_PERF_PROVIDER_SQLITE_BARRIER: directory,
        }),
      ).toThrow(/existing absolute directory/);
  });

  it("holds queued jobs off the event loop until it is lifted", async () => {
    const path = join(root, "provider.db");
    const database = new DatabaseSync(path);
    database.exec(
      "CREATE TABLE items(val INTEGER); INSERT INTO items VALUES (42)",
    );
    database.close();
    vi.stubEnv("PERF_RUN_ID", PERF_RUN_ID);
    vi.stubEnv("YA_PERF_PROVIDER_SQLITE_BARRIER", root);
    const host = new ProviderSqliteWorkerHost({
      workerUrl: readPerfProviderSqliteBarrierWorker(),
    });
    const read = () =>
      host.run({
        op: "query",
        path,
        sql: "SELECT val FROM items",
        mode: "get",
      });
    try {
      expect(await read()).toMatchObject({ value: { val: 42 } });

      const hold = join(root, "hold");
      await writeFile(hold, "");
      let settled = 0;
      const reads = [read(), read()].map((result) =>
        result.finally(() => {
          settled += 1;
        }),
      );
      const held = () => readFile(join(root, "held"), "utf8");
      await vi.waitFor(async () => expect(await held()).toBe("query\n"));
      expect(host.getStats()).toMatchObject({ pendingJobs: 2 });
      expect(settled).toBe(0);

      await rm(hold);
      expect(await Promise.all(reads)).toMatchObject([
        { value: { val: 42 } },
        { value: { val: 42 } },
      ]);
      expect(await held()).toBe("query\n");
      expect(host.getStats()).toMatchObject({
        completedJobs: 3,
        workersFailed: 0,
        workersStarted: 1,
      });
    } finally {
      await host.close();
    }
  });
});
