import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenCodeDbReader } from "../../src/sessions/opencode-db-reader.js";
import {
  ProviderSqliteWorkerHost,
  type ProviderSqliteRequest,
} from "../../src/storage/provider-sqlite-worker-host.js";
import { captureWarnings, expectWithout } from "../utils/warnings.js";

const HOME = "/Users/someone/.private-account";

/** Answers by the SQL it is sent, quoting the path as SQLite errors can. */
const SCRIPT = `
  import { parentPort } from "node:worker_threads";
  parentPort.on("message", ({ id, ...request }) => {
    const path = request.path ?? request.databasePath ?? request.scope;
    const kind = request.sql ?? request.conversationId;
    const wait = (ms) =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    if (kind === "slow") wait(300);
    if (kind === "hang") wait(10_000);
    if (kind === "crash") throw new Error("crashed on " + path);
    parentPort.postMessage(
      kind === "fail" || kind === "absent"
        ? {
            id,
            ok: false,
            error: {
              message: "unable to open " + path + " for SELECT secret_title",
              code: kind === "fail" ? "ERR_SQLITE_ERROR" : "ENOENT",
            },
          }
        : { id, ok: true, result: path },
    );
  });
`;

const query = (name: string, sql: string): ProviderSqliteRequest => ({
  op: "query",
  path: `${HOME}/${name}`,
  sql,
  mode: "all",
});

describe("provider SQLite worker warnings", () => {
  let host: ProviderSqliteWorkerHost;
  const start = (stallMs?: number) => {
    host = new ProviderSqliteWorkerHost({
      ...(stallMs ? { stallMs } : {}),
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(SCRIPT)}`),
    });
    return host;
  };
  afterEach(async () => {
    vi.restoreAllMocks();
    await host.close();
  });

  it("names a slow query's database, and separates its time from the queue's", async () => {
    const warnings = captureWarnings();
    start();
    await Promise.all([
      host.run(query("opencode.db", "slow")),
      host.run({
        op: "antigravity.readRow",
        databasePath: `${HOME}/conversation_summaries.db`,
        conversationId: "slow",
      }),
      host.run(query("state_5.sqlite", "quick")),
    ]);

    const slow = warnings.of("provider_sqlite_worker_slow");
    expect(slow).toMatchObject([
      { op: "query", database: "opencode-db", ok: true, pendingJobs: 2 },
      {
        op: "antigravity.readRow",
        database: "antigravity-summaries",
        ok: true,
        pendingJobs: 1,
      },
    ]);
    for (const { durationMs } of slow)
      expect(durationMs).toBeGreaterThanOrEqual(250);
    // The second waited for the first; the quick one waited longest and was
    // still not slow itself.
    expect(slow[1]!.queuedMs).toBeGreaterThanOrEqual(250);
    expect(slow).toHaveLength(2);
    expectWithout(warnings.all(), HOME, "conversation_summaries");
  });

  it("reports failures without the path or SQL their errors quote", async () => {
    const warnings = captureWarnings();
    start(1_000);
    // An uninstalled provider's database is absent on every poll. Starting the
    // worker may make this first job slow on a loaded host.
    await expect(host.run(query("opencode.db", "absent"))).rejects.toThrow();
    expect(warnings.of("provider_sqlite_worker_failed")).toEqual([]);
    const failing = () => host.run(query("thread_history_1.sqlite", "fail"));
    await expect(failing()).rejects.toThrow(HOME);
    await expect(failing()).rejects.toThrow(HOME);
    await expect(
      host.run({
        op: "antigravity.latestError",
        scope: HOME,
        conversationId: "crash",
      }),
    ).rejects.toThrow(HOME);
    await expect(host.run(query("other.db", "hang"))).rejects.toThrow(
      "stalled",
    );

    const failed = warnings.of("provider_sqlite_worker_failed");
    // The repeated query error is held back; a lost worker never is.
    expect(failed).toMatchObject([
      {
        reason: "query_error",
        op: "query",
        database: "codex-thread-history",
        errorCode: "ERR_SQLITE_ERROR",
      },
      {
        reason: "crashed",
        op: "antigravity.latestError",
        database: "antigravity-conversation",
      },
      { reason: "stalled", op: "query", database: "other" },
    ]);
    expect(failed).toHaveLength(3);
    for (const { durationMs } of failed)
      expect(durationMs).toBeTypeOf("number");
    expectWithout(warnings.all(), HOME, "SELECT", "secret_title", "other.db");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "tells an OpenCode store it may not read from one that is not there",
    async () => {
      const warnings = captureWarnings();
      const dir = await mkdtemp(join(tmpdir(), "ya-opencode-denied-"));
      const store = join(dir, "store");
      const path = join(store, "opencode.db");
      host = new ProviderSqliteWorkerHost();
      const reader = new OpenCodeDbReader(path, { workerHost: host });
      try {
        await mkdir(store);
        expect(await reader.getProjectId("/work")).toBeNull();
        expect(warnings.all()).toEqual([]);

        await writeFile(path, "");
        await chmod(path, 0);
        expect(await reader.getProjectId("/work")).toBeNull();
        await chmod(store, 0);
        expect(await reader.getProjectId("/work")).toBeNull();
        expect(warnings.of("provider_sqlite_worker_failed")).toMatchObject([
          { op: "batchQuery", database: "opencode-db", reason: "query_error" },
          { database: "opencode-db", errorCode: "EACCES" },
        ]);
        expectWithout(warnings.all(), dir);
      } finally {
        await chmod(store, 0o700);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
