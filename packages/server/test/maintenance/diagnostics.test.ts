import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { SessionIndexService } from "../../src/indexes/index.js";
import { createMaintenanceDiagnostics } from "../../src/maintenance/diagnostics.js";
import { startMaintenanceServer } from "../../src/maintenance/server.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { ProjectWorktreeSubscriptionManager } from "../../src/projects/projectWorktreeSubscriptionManager.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { SessionQueryCheckpoint } from "../../src/services/session-query-checkpoint.js";
import { SessionCollectionSql } from "../../src/services/session-collection-sql.js";
import { ClaudeTranscriptCache } from "../../src/sessions/claude-transcript-cache.js";
import {
  closeProviderSqliteWorker,
  getProviderSqliteWorker,
} from "../../src/storage/provider-sqlite-worker-host.js";
import { EventBus } from "../../src/watcher/index.js";
import * as sharedDirectoryWatcher from "../../src/watcher/SharedDirectoryWatcher.js";
import { ProviderSessionWatcherRegistry } from "../../src/watcher/ProviderSessionWatcherRegistry.js";
import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import { openTestCatalog } from "../utils/session-catalog.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { captureWarnings, expectWithout } from "../utils/warnings.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) await run();
});
async function temporary() {
  const dataDir = await mkdtemp(join(tmpdir(), "ya-diagnostics-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  cleanup.push(closeTestDiscoveryDatabases);
  return dataDir;
}

const PROJECT = "/private-home/project";
const catalogRow = {
  catalogFamily: "claude" as const,
  storeKey: "/private-home/store",
  sessionId: "one",
  projectId: toUrlProjectId(PROJECT),
  projectPath: PROJECT,
  projectIdentityKey: PROJECT,
  updatedAt: "2026-12-01T00:00:00.000Z",
  title: "Private title",
  fidelity: "head" as const,
  sourceVersion: "fixture",
  location: { kind: "provider" as const, recordId: "one" },
};

it("serves cache, worker and catalog counters from GET /status, without paths", async () => {
  const dataDir = await temporary();
  const collections = await seedRetainedCollection(dataDir, [catalogRow]);
  cleanup.push(() => collections.dispose());
  await collections.refresh();
  await collections.read();
  const database = openTestDiscoveryDatabase(dataDir);
  cleanup.push(closeProviderSqliteWorker);
  await expect(
    getProviderSqliteWorker().run({
      op: "query",
      path: join(dataDir, "absent.db"),
      sql: "SELECT 1",
      mode: "get",
    }),
  ).rejects.toThrow("ENOENT");
  const scanner = new ProjectScanner({
    projectsDir: join(dataDir, "projects"),
    enableCodex: false,
    enableGemini: false,
  });
  cleanup.push(() => scanner.dispose());
  const eventBus = new EventBus();
  const failure = `ENOENT: no such file or directory, watch '${dataDir}'`;
  vi.spyOn(sharedDirectoryWatcher, "watchSharedDirectory").mockImplementation(
    () => {
      throw Object.assign(new Error(failure), { code: "ENOENT" });
    },
  );
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const watchers = new ProviderSessionWatcherRegistry({
    eventBus,
    specs: [{ family: "claude", provider: "claude", watchDir: dataDir }],
  });
  cleanup.push(() => watchers.stop());
  watchers.activate(["claude"]);
  expect(logged).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ message: failure }),
  );
  const worktrees = new ProjectWorktreeSubscriptionManager({ scanner });
  const maintenance = startMaintenanceServer({
    port: 0,
    mainServerPort: 3400,
    getDiagnostics: createMaintenanceDiagnostics({
      claudeTranscripts: new ClaudeTranscriptCache(),
      sessionIndex: new SessionIndexService({
        database,
        dataDir,
        projectsDir: join(dataDir, "projects"),
      }),
      sessionCatalog: collections,
      providerSessionWatchers: watchers,
      liveWorktree: worktrees,
    }),
  });
  cleanup.push(
    () => new Promise((resolve) => maintenance.server.close(resolve)),
  );
  await once(maintenance.server, "listening");
  const { port } = maintenance.server.address() as AddressInfo;

  const response = await fetch(`http://localhost:${port}/status`);
  expect(response.status).toBe(200);
  const { diagnostics } = await response.json();
  expect(diagnostics).toMatchObject({
    caches: {
      highlightCache: {
        cacheSize: expect.any(Number),
        cacheBytes: expect.any(Number),
        maxBytes: expect.any(Number),
      },
      highlightWorker: expect.any(Object),
      providerSqliteWorker: { completedJobs: 1, workersStarted: 1 },
      sessionCatalogWorkingSet: { rows: 1, rowBudget: expect.any(Number) },
      sessionIndex: { requests: 0, fullScans: 0, avgDurationMs: 0 },
    },
    sessionCatalog: { rowCount: 1, resetFailures: 0 },
    background: {
      externalSessionTracker: null,
      providerSessionWatchers: {
        families: [{ family: "claude", watching: false, error: "ENOENT" }],
      },
    },
  });
  expect(diagnostics.sessionCatalog).not.toHaveProperty("lastResetReason");
  expectWithout([diagnostics], dataDir, PROJECT, "Private title");
});

it("warns about slow and failed catalog work without paths or messages", async () => {
  const dataDir = await temporary();
  const warnings = captureWarnings();
  let time = Date.parse("2026-12-01T00:00:00.000Z");
  const scan = async () => ({ sourceVersion: "fixture", rows: [catalogRow] });
  const adapter = {
    catalogFamily: "claude" as const,
    storeKey: catalogRow.storeKey,
  };
  const catalog = openTestCatalog(dataDir, { now: () => time });
  await catalog.initialize();
  await catalog.reconcile([{ ...adapter, scan }]);
  expect(warnings.all()).toEqual([]);
  await catalog.reconcile([
    {
      ...adapter,
      scan: () => {
        time += 250;
        return scan();
      },
    },
  ]);
  expect(warnings.of("session_catalog_reconcile_slow")).toMatchObject([
    { durationMs: 250, adapterScans: 1, rowsScanned: 1, rowCount: 1 },
  ]);
  catalog.stop();

  const collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: async () => {
      throw Object.assign(new Error(`cannot open ${PROJECT}/one.jsonl`), {
        code: "EACCES",
      });
    },
  });
  await collections.refresh();
  expect(warnings.of("session_catalog_refresh_failed")).toEqual([
    {
      event: "session_catalog_refresh_failed",
      errorCode: "EACCES",
      errorName: "Error",
      scoped: false,
      retryAfterMs: 5_000,
    },
  ]);
  await collections.dispose();
  expectWithout(warnings.all(), dataDir, PROJECT, "Private title");
});

it("warns when a list checkpoint cannot be read, then rebuilds it", async () => {
  const dataDir = await temporary();
  const db = openTestDiscoveryDatabase(dataDir);
  const sql = new SessionCollectionSql(db);
  cleanup.push(() => sql.dispose());
  db.exec(
    `UPDATE collection_checkpoint SET valid=1,snapshot='{"${PROJECT}' WHERE id=1`,
  );
  const warnings = captureWarnings();
  expect(
    new SessionQueryCheckpoint(sql.db, sql.prefix).claim("signature", false),
  ).toBeUndefined();
  expect(warnings.all()).toEqual([
    {
      event: "session_query_checkpoint_unreadable",
      errorCode: "SyntaxError",
      errorName: "SyntaxError",
    },
  ]);
});
