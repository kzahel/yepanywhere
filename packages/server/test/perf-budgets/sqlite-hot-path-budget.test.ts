import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { CachedSessionSummary } from "../../src/indexes/session-index-types.js";
import { SqliteSessionSummaryIndex } from "../../src/indexes/SqliteSessionSummaryIndex.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { NotificationService } from "../../src/notifications/NotificationService.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { IssueStore } from "../../src/services/issues/IssueStore.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import { SQLITE_STATEMENT_CACHE_SIZE } from "../../src/storage/sqlite.js";
import type { Supervisor } from "../../src/supervisor/Supervisor.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { explainQueryPlan } from "./helpers/query-plan.js";
import {
  createSqliteCounter,
  type SqliteCounterSnapshot,
} from "./helpers/sqlite-counter.js";

/**
 * The SQL a list poll or one session's update may cost, compared between a
 * small profile and one 25 times larger with the same 20 live sessions. One
 * connection holds everything, as in a server, so nothing goes uncounted.
 */
const SMALL = 20;
const LARGE = 500;
const LIVE = 20;
const PROJECTS = 4;
/** Below both sizes, so every list window is as full at either. */
const PAGE = 10;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(saved: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sql-hot-path-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  cleanups.push(closeTestDiscoveryDatabases);
  const database = openTestDiscoveryDatabase(root);
  const store = join(root, "native");
  const path = (n: number) => join(store, `native-${n}.jsonl`);
  const newest = Date.now() - 1_000;
  const rows = Array.from(
    { length: saved + LIVE },
    (_, n): SessionCatalogRow => {
      const project = join(root, `project-${n % PROJECTS}`);
      return {
        catalogFamily: "claude",
        storeKey: store,
        nativeStorageScope: store,
        sessionId: `native-${n}`,
        projectId: toUrlProjectId(project),
        projectPath: project,
        projectIdentityKey: project,
        provider: "claude",
        // Distinct and all inside the Inbox's newest tier.
        updatedAt: new Date(newest - n * 1_000).toISOString(),
        title: `Title ${n}`,
        fidelity: "head",
        sourceVersion: "v1",
        location: { kind: "file", path: path(n) },
      };
    },
  );

  const metadata = new SessionMetadataService({ dataDir: root, database });
  await metadata.initialize();
  cleanups.push(() => metadata.flushPendingWrites());
  metadata.identities.adoptDiscoveredBatch(
    rows.map((row) => ({
      native: nativeSessionRef(
        "claude",
        store,
        parseNativeSessionId(row.sessionId),
      ),
      provider: "claude",
      projectId: row.projectId,
      createdAt: row.updatedAt,
    })),
  );
  const notifications = new NotificationService({ dataDir: root, database });
  await notifications.initialize();

  const scan = (partial: boolean, found: readonly SessionCatalogRow[]) => ({
    adapters: [
      {
        catalogFamily: "claude" as const,
        storeKey: store,
        scan: async () => ({ sourceVersion: "fixture", partial, rows: found }),
      },
    ],
    replaceAll: !partial,
  });
  const collections = new RetainedSessionCollections({
    dataDir: root,
    database,
    projectStores: () => [{ catalogFamily: "claude", storeKey: store }],
    adapters: Object.assign(
      async (
        _rows: unknown,
        _signal: unknown,
        changed?: ReadonlySet<string>,
      ) =>
        changed
          ? scan(
              true,
              rows.filter((_, n) => changed.has(path(n))),
            )
          : scan(false, rows),
      { scoped: true },
    ),
  });
  cleanups.push(() => collections.dispose());

  const live = new Map(
    rows.slice(0, LIVE).map((row) => {
      const sessionId = metadata.identities.lookupNative(
        nativeSessionRef("claude", store, parseNativeSessionId(row.sessionId)),
      )!.sessionId;
      return [
        sessionId,
        {
          sessionId,
          state: { type: "in-turn" },
          getPendingInputRequest: () => null,
        },
      ];
    }),
  );
  const deps = {
    retainedCollections: collections,
    sessionMetadataService: metadata,
    notificationService: notifications,
    sessionAutoArchiveDays: 30,
    scanner: {
      listProjects: () => {
        throw new Error("a retained read entered project discovery");
      },
    } as unknown as ProjectScanner,
    readerFactory: () => {
      throw new Error("a retained read entered provider history");
    },
    supervisor: {
      getProcessForSession: (id: string) => live.get(id as never),
      getProviderRuntimeStatusForSession: () => null,
      getAllProcesses: () => [...live.values()],
    } as unknown as Supervisor,
  };
  const sessions = createGlobalSessionsRoutes(deps);
  const inbox = createInboxRoutes(deps);
  const get = async (routes: typeof sessions, url: string) => {
    const response = await routes.request(url);
    expect(response.status).toBe(200);
    return response.json();
  };
  const reads = {
    sidebar: () => get(sessions, `/sidebar?recentLimit=${PAGE}`),
    page: () => get(sessions, `/?summaryMode=retained&limit=${PAGE}`),
    inbox: () => get(inbox, "/?summaryMode=retained"),
    projects: () => collections.readProjects(),
    summary: async () => {
      const found = summaries.get(store, rows[0]!.projectId, "native-0", 5);
      expect(found?.title).toBe(rows[0]!.title);
    },
  };

  const summaries = new SqliteSessionSummaryIndex(database);
  const summary = (n: number): CachedSessionSummary => ({
    title: rows[n]!.title!,
    fullTitle: rows[n]!.title!,
    createdAt: rows[n]!.updatedAt,
    updatedAt: rows[n]!.updatedAt,
    messageCount: 1,
    indexedBytes: 1,
    fileMtime: 1,
    provider: "claude",
  });
  const index = {
    version: 5 as const,
    projectId: rows[0]!.projectId,
    sessions: Object.fromEntries(rows.map((r, n) => [r.sessionId, summary(n)])),
  };
  summaries.save(store, index);

  const counter = createSqliteCounter({ enabled: false });
  counter.attach(database);
  cleanups.push(() => counter.restoreAll());
  return {
    database,
    rows,
    path,
    collections,
    reads,
    measure: async (work: () => unknown) => {
      counter.reset();
      counter.setEnabled(true);
      try {
        await work();
      } finally {
        counter.setEnabled(false);
      }
      return counter.snapshot();
    },
    /** A provider append: the row's file, title and activity move. */
    append: async (n: number, sourceVersion: string) => {
      rows[n] = {
        ...rows[n]!,
        title: `Title ${n} ${sourceVersion}`,
        updatedAt: new Date().toISOString(),
        sourceVersion,
      };
      collections.invalidate(path(n));
      await collections.refresh();
      index.sessions[`native-${n}`] = summary(n);
      summaries.saveSummary(store, index, `native-${n}`);
    },
    warm: async () => {
      await collections.refresh();
      for (let pass = 0; pass < 2; pass++)
        for (const read of Object.values(reads)) await read();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function bothSizes(
  work: (f: Fixture) => Promise<Record<string, SqliteCounterSnapshot>>,
) {
  const [small, large] = await Promise.all(
    [SMALL, LARGE].map(async (saved) => {
      const f = await fixture(saved);
      await f.warm();
      return work(f);
    }),
  );
  return { small: small!, large: large! };
}
const cost = (snapshot: SqliteCounterSnapshot) => ({
  reads: snapshot.readCalls,
  rows: snapshot.rowsReturned,
  writes: snapshot.writeCalls,
  changes: snapshot.rowsChanged,
  writeTransactions: snapshot.writeTransactions,
});
const costs = (snapshots: Record<string, SqliteCounterSnapshot>) =>
  Object.fromEntries(
    Object.entries(snapshots).map(([name, value]) => [name, cost(value)]),
  );
const NO_WRITES = { writes: 0, changes: 0, writeTransactions: 0 };

it("polls unchanged lists without writing, at the same cost for 20 and 500 sessions", async () => {
  const { small, large } = await bothSizes(async (f) => {
    const measured: Record<string, SqliteCounterSnapshot> = {};
    for (const [name, read] of Object.entries(f.reads))
      measured[name] = await f.measure(read);
    // A file event that carries nothing new.
    measured.refresh = await f.measure(() => {
      f.collections.invalidate(f.path(0));
      return f.collections.refresh();
    });
    return measured;
  });
  expect(costs(large)).toEqual(costs(small));
  for (const [name, snapshot] of Object.entries(large))
    expect(cost(snapshot), name).toMatchObject(NO_WRITES);
  // Each live session is compared with its stored row, a few seeks apiece.
  for (const list of ["sidebar", "page", "inbox"])
    expect(large[list]!.readCalls, list).toBeLessThanOrEqual(LIVE * 8 + 20);
});

it("applies one session's append in a few statements, at the same cost for 20 and 500 sessions", async () => {
  const { small, large } = await bothSizes(async (f) => {
    const append = await f.measure(() => f.append(1, "v2"));
    return {
      append,
      nextList: await f.measure(f.reads.sidebar),
      settledList: await f.measure(f.reads.sidebar),
    };
  });
  expect(costs(large)).toEqual(costs(small));
  // The catalog row and its text, the catalog state, and the summary row.
  expect(large.append!.writeCalls).toBeLessThanOrEqual(4);
  expect(large.append!.writeTransactions).toBeLessThanOrEqual(1);
  // The list index's source, project, card, API and session rows.
  expect(large.nextList!.writeCalls).toBeLessThanOrEqual(7);
  expect(large.nextList!.writeTransactions).toBeLessThanOrEqual(3);
  expect(cost(large.settledList!)).toMatchObject(NO_WRITES);
});

/** One row per project or provider store, and a queue of sessions to refresh. */
const SMALL_TABLES = [
  /^collection_query_\d+_(counts|options|projects|dirty)$/,
  /^catalog_sources$/,
];

it("plans every hot-path statement as an index seek on the session tables", async () => {
  const f = await fixture(LARGE);
  await f.warm();
  const { queries } = await f.measure(async () => {
    for (const read of Object.values(f.reads)) await read();
    await f.append(1, "v2");
    for (const read of Object.values(f.reads)) await read();
  });
  const statements = [...new Set(queries)];
  for (const table of [
    "session_catalog",
    "session_summary_index",
    "_rows",
    "_sources",
  ])
    expect(statements.join("\n")).toContain(table);
  for (const sql of statements) {
    // `SCAN t USING INDEX` counts too: over sessions it also grows with history.
    const scans = explainQueryPlan(f.database, sql)
      .map(({ detail }) => detail)
      .filter((detail) => /^SCAN (?!CONSTANT ROW)/.test(detail))
      .filter((detail) => !detail.includes("VIRTUAL TABLE"))
      .map((detail) => detail.split(" ")[1]!)
      .filter((table) => !SMALL_TABLES.some((small) => small.test(table)));
    expect(scans, sql).toEqual([]);
  }
});

it("serves lists, updates, summaries and issues from one statement cache without recompiling", async () => {
  const f = await fixture(SMALL);
  await f.warm();
  const issues = new IssueStore(f.database, () => ({
    enabled: true,
    scope: "viewed",
    recentDays: 7,
    aggressiveMatching: true,
  }));
  const session = { sessionId: "native-0", projectId: f.rows[0]!.projectId };
  const round = async (version: string) => {
    await f.append(0, version);
    for (const read of Object.values(f.reads)) await read();
    issues.admitJob({
      ...session,
      sourceVersion: version,
      catalogKey: "key",
      priority: 0,
    });
    issues.capture(session, {
      id: version,
      text: "ABC-1 https://github.com/a/b/issues/7",
    });
    while (issues.processResolutions()) {
      /* Settle the references this capture queued. */
    }
    issues.markJob(session.sessionId, "indexed");
    issues.nextQueuedJobs(5);
    issues.jobStateCounts();
    const items = issues.list();
    expect(items).toHaveLength(2);
    // Pages of different sizes share one statement.
    for (const page of [items, items.slice(1)])
      issues.trackerStatuses(page.map((item) => item.id!));
    issues.evidence(items[0]!.id!);
    issues.sessions(items[0]!.id!);
  };
  await round("v2");
  await round("v3");
  const compiled = vi.spyOn(DatabaseSync.prototype, "prepare");
  const measured = await f.measure(() => round("v4"));
  expect(measured.prepareCalls).toBe(0);
  expect(compiled.mock.calls.map(([sql]) => sql)).toEqual([]);
  expect(new Set(measured.queries).size).toBeLessThan(
    SQLITE_STATEMENT_CACHE_SIZE,
  );
});
