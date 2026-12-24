import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import { SqliteStatementCeilingError } from "../../src/storage/sqlite.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

/**
 * The ceiling once broke a catalog write, and the only symptom was a session
 * missing from a list. These leak real statements through a real reconcile and
 * require every later read to fail instead of answering without the lost rows.
 */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PROJECT = toUrlProjectId("/fixture/project");
const row: SessionCatalogRow = {
  catalogFamily: "claude",
  storeKey: "store",
  sessionId: "saved",
  projectId: PROJECT,
  projectPath: "/fixture/project",
  projectIdentityKey: "/fixture/project",
  // Recent enough for the Inbox to list it.
  updatedAt: new Date().toISOString(),
  title: "Saved",
  fidelity: "head",
  sourceVersion: "v1",
  location: { kind: "provider", recordId: "saved" },
};
const LEAKED = "SELECT title FROM session_catalog WHERE native_id = ?";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ceiling-loud-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  cleanups.push(closeTestDiscoveryDatabases);
  const database = openTestDiscoveryDatabase(root);
  let scan = () => {};
  let resolveId = () => {};
  const eventBus = new EventBus();
  /** Prepare per call until the suite's own ceiling refuses. */
  const leak = () => {
    for (;;) database.prepare(LEAKED);
  };
  const collections = new RetainedSessionCollections({
    dataDir: root,
    database,
    eventBus,
    createdSessionGraceMs: 0,
    nativeSessionId: (id) => {
      resolveId();
      return id;
    },
    projectStores: () => [{ catalogFamily: "claude", storeKey: "store" }],
    adapters: async () => [
      {
        catalogFamily: "claude",
        storeKey: "store",
        scan: async () => {
          scan();
          return { sourceVersion: "v1", rows: [row] };
        },
      },
    ],
  });
  cleanups.push(() => collections.dispose());
  const deps = {
    retainedCollections: collections,
    scanner: {} as ProjectScanner,
    readerFactory: () => {
      throw new Error("a retained read entered provider history");
    },
  };
  const lists = [
    ["sessions", createGlobalSessionsRoutes(deps)],
    ["Inbox", createInboxRoutes(deps)],
  ] as const;
  for (const [, routes] of lists)
    routes.onError((error, c) => c.json({ error: error.name }, 500));
  return {
    collections,
    leak: () => {
      scan = leak;
    },
    leakConfirmingCreated: () => {
      resolveId = leak;
      eventBus.emit({
        type: "session-created",
        session: { id: "created" },
      } as Parameters<EventBus["emit"]>[0]);
    },
    fail: () => {
      scan = () => {
        throw new Error("Provider unavailable");
      };
    },
    lists: () =>
      Promise.all(
        lists.map(async ([name, routes]) => {
          const response = await routes.request("/?summaryMode=retained");
          const { error, sessions, recentActivity } = await response.json();
          return {
            name,
            status: response.status,
            error,
            rows: (sessions ?? recentActivity)?.length,
          };
        }),
      ),
  };
}

async function expectRefusal(collections: RetainedSessionCollections) {
  const reads: Record<string, () => Promise<unknown>> = {
    refresh: () => collections.refresh(),
    read: () => collections.read(),
    readState: () => collections.readState(),
    readChanges: () => collections.readChanges(),
    readProjects: () => collections.readProjects(),
    readPublishedRows: () => collections.readPublishedRows(),
    readPublishedProjectRows: () =>
      collections.readPublishedProjectRows(PROJECT),
    readNativeRows: () => collections.readNativeRows(["saved"]),
    readRow: () =>
      collections.readRow(JSON.stringify(["claude", "store", "saved"])),
  };
  for (const [name, read] of Object.entries(reads))
    await expect(read(), name).rejects.toThrow(SqliteStatementCeilingError);
}

it("fails every read after a breach in the first discovery", async () => {
  const f = await fixture();
  const logged = vi.spyOn(getLogger(), "error").mockImplementation(() => {});
  const warned = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  f.leak();
  await expect(f.collections.refresh()).rejects.toThrow(LEAKED);
  await expectRefusal(f.collections);
  expect(await f.lists()).toEqual(
    ["sessions", "Inbox"].map((name) => ({
      name,
      status: 500,
      error: "SqliteStatementCeilingError",
      rows: undefined,
    })),
  );
  // Synchronous status keeps answering, and says why.
  expect(f.collections.getState()).toMatchObject({
    complete: false,
    refreshing: false,
    refreshError: expect.stringContaining(LEAKED),
  });
  expect(f.collections.peekProjects()).toMatchObject({
    projects: [],
    complete: false,
    refreshError: expect.stringContaining(LEAKED),
  });
  // One defect, one report, however many reads it refuses.
  expect(logged).toHaveBeenCalledTimes(1);
  // Nothing is kept or retried, so nothing may say so.
  expect(warned).not.toHaveBeenCalledWith(
    expect.objectContaining({ event: "session_catalog_refresh_failed" }),
    expect.anything(),
  );
});

it("reports the cause of a breach found while confirming a created session", async () => {
  const f = await fixture();
  vi.spyOn(getLogger(), "error").mockImplementation(() => {});
  await f.collections.refresh();
  f.leakConfirmingCreated();
  const cause = { refreshError: expect.stringContaining(LEAKED) };
  await vi.waitFor(() => expect(f.collections.getState()).toMatchObject(cause));
  expect(f.collections.peekProjects()).toMatchObject(cause);
  await expectRefusal(f.collections);
});

it("does not serve the rows published before a breach, or retry past it", async () => {
  const f = await fixture();
  vi.spyOn(getLogger(), "error").mockImplementation(() => {});
  await f.collections.refresh();
  expect((await f.lists()).map((list) => list.rows)).toEqual([1, 1]);
  f.leak();
  f.collections.invalidate();
  // The scheduled refresh has no caller to reject to; the next read has.
  await vi.waitFor(
    () =>
      expect(f.collections.read()).rejects.toThrow(SqliteStatementCeilingError),
    { timeout: 5_000 },
  );
  await expectRefusal(f.collections);
});

it("keeps serving accepted rows after an ordinary provider failure", async () => {
  const f = await fixture();
  await f.collections.refresh();
  f.fail();
  f.collections.invalidate();
  await f.collections.refresh();
  expect(f.collections.getState().refreshError).toBe("Provider unavailable");
  expect((await f.lists()).map(({ status, rows }) => [status, rows])).toEqual([
    [200, 1],
    [200, 1],
  ]);
});
