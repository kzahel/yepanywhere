import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  type LimitedUserGrants,
  type InboxItem,
  type SessionInboxVisibility,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import {
  applyCollectionUpdate,
  type CollectionUpdate,
} from "@yep-anywhere/shared/collection-updates";
import type { HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionAccessResolver } from "../../src/auth/sessionAccess.js";
import { createLimitedUsersMiddleware } from "../../src/middleware/limited-users.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createActivityRoutes } from "../../src/routes/activity.js";
import { readAuthenticatedJson } from "../../src/routes/authenticated-json-read.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import type {
  InboxDeps,
  InboxResponse,
} from "../../src/services/inbox-snapshot.js";
import { retainedSessionQuery } from "../../src/services/retained-session-query.js";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import { profileSessionRelationships } from "../../src/sessions/SessionRelationshipWriter.js";
import type { ISessionReader } from "../../src/sessions/types.js";
import type {
  SqliteCachedStatement,
  SqliteDatabase,
} from "../../src/storage/sqlite.js";
import type { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { Project } from "../../src/supervisor/types.js";
import { EventBus } from "../../src/watcher/index.js";
import {
  localCreator,
  recordCreation,
} from "../utils/created-session-facts.js";
import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

const MAIN = "/fixture/main";
const OTHER = "/fixture/other";
const HOUR = 3_600_000;
/** Login cookie of a limited user who may view both projects. */
const LIMITED = { headers: { Cookie: "user=reader" } };
const grants: LimitedUserGrants = {
  ...EMPTY_LIMITED_USER_GRANTS,
  viewProjects: [toUrlProjectId(MAIN), toUrlProjectId(OTHER)],
};
const cleanups: Array<() => unknown> = [];
const folders: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  // Every fixture's owners must be gone before any database closes.
  closeTestDiscoveryDatabases();
  for (const dir of folders.splice(0))
    await rm(dir, { recursive: true, force: true });
});

interface Row {
  id: string;
  /** Where the provider's history places it. */
  path?: string;
  /** Where metadata files it. */
  workingPath?: string;
  creator?: string;
  active?: boolean;
  archived?: boolean;
  visibility?: SessionInboxVisibility;
  /** Idle rows default to read and older than every tier window. */
  ageMs?: number;
  /** A YA recap is newer than the provider's last update. */
  recapAgeMs?: number;
}

/** Real catalog, metadata and relationship SQL; only live processes are faked. */
async function fixture(
  rows: Row[],
  mode = "retained",
  sessionAutoArchiveDays?: number,
) {
  const dir = await mkdtemp(join(tmpdir(), "ya-inbox-hierarchy-"));
  folders.push(dir);
  const now = Date.now();
  const updatedAt = ({ ageMs = 48 * HOUR }: Row) =>
    new Date(now - ageMs).toISOString();
  const retainedCollections = await seedRetainedCollection(
    dir,
    rows.map(({ id, path = MAIN, ...row }) => ({
      catalogFamily: "claude",
      storeKey: "store",
      sessionId: id,
      projectId: toUrlProjectId(path),
      projectPath: path,
      projectIdentityKey: path,
      updatedAt: updatedAt({ id, ...row }),
      title: id,
      fidelity: "head",
      sourceVersion: "v1",
      location: { kind: "provider", recordId: id },
    })),
  );
  cleanups.push(() => retainedCollections.dispose());
  const metadata = createTestSessionMetadataService(dir);
  await metadata.initialize();
  const database = openTestDiscoveryDatabase(dir);
  const writer = profileSessionRelationships(database);
  for (const row of rows) {
    if (row.archived !== undefined || row.visibility)
      await metadata.updateMetadata(row.id, {
        archived: row.archived,
        inboxVisibility: row.visibility,
      });
    if (row.recapAgeMs !== undefined)
      await metadata.addRecapMessage(row.id, {
        type: "system",
        subtype: "away_summary",
        content: "Recap",
        timestamp: updatedAt({ id: row.id, ageMs: row.recapAgeMs }),
        uuid: `recap-${row.id}`,
        id: `recap-${row.id}`,
      } as Parameters<typeof metadata.addRecapMessage>[1]);
    if (row.workingPath)
      await metadata.setWorkingProject(
        row.id,
        toUrlProjectId(row.workingPath),
        toUrlProjectId(row.path ?? MAIN),
      );
    if (row.creator)
      recordCreation(
        database,
        `receipt-${row.id}`,
        row.id,
        localCreator(database, row.creator),
      );
  }
  const relationships = new ProviderChildRelationshipService(
    database,
    writer.serverId,
    () => {},
    (error) => {
      throw error;
    },
    () => writer.index,
  );
  cleanups.push(() => relationships.close());
  const active = new Set(rows.flatMap((row) => (row.active ? [row.id] : [])));
  const bus = new EventBus();
  const deps: InboxDeps = {
    retainedCollections,
    sessionAutoArchiveDays,
    providerChildRelationships: relationships,
    // Native identity lookup needs project directories, which only the
    // compatibility walk's fake reader would have to supply.
    sessionMetadataService:
      mode === "retained"
        ? metadata
        : mode === "full"
          ? ({
              getMetadata: (id: string) => metadata.getMetadata(id),
              collectionState: () => metadata.collectionState(),
            } as SessionMetadataService)
          : undefined,
    eventBus: bus,
    supervisor: {
      getAllProcesses: () => [...active].map((sessionId) => ({ sessionId })),
      getProcessForSession: (id: string) =>
        active.has(id)
          ? { state: { type: "in-turn" }, getPendingInputRequest: () => null }
          : undefined,
      getProviderRuntimeStatusForSession: () => null,
    } as unknown as Supervisor,
    scanner: {
      listProjects: async () =>
        [MAIN, OTHER].map((path) => ({
          id: toUrlProjectId(path),
          path,
          name: path,
          sessionDir: path,
          provider: "claude",
        })),
    } as unknown as ProjectScanner,
    readerFactory: (project: Project) =>
      ({
        listSessions: async () =>
          rows
            .filter(({ path = MAIN }) => path === project.path)
            .map((row) => ({
              id: row.id,
              projectId: project.id,
              title: row.id,
              fullTitle: row.id,
              createdAt: updatedAt(row),
              updatedAt: updatedAt(row),
              messageCount: 1,
              ownership: { owner: "none" },
              provider: "claude",
            })),
      }) as unknown as ISessionReader,
  };
  // The production principal, list and stream boundaries around the route.
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.use(
    "/api/*",
    createLimitedUsersMiddleware({
      getActiveGrants: (username) => (username === "reader" ? grants : null),
      sessionAccess: {} as SessionAccessResolver,
      getSuperuserIdentity: () => null,
      getCookieSessionUsername: async (c) => getCookie(c, "user") ?? null,
      getCookieSecret: () => "secret",
    }),
  );
  app.route("/api/inbox", createInboxRoutes(deps));
  const lifetime = new AbortController();
  cleanups.push(() => lifetime.abort());
  const reads = vi.fn((...args: Parameters<typeof readAuthenticatedJson>) =>
    readAuthenticatedJson(...args),
  );
  app.route(
    "/api/activity",
    createActivityRoutes({
      eventBus: bus,
      signal: lifetime.signal,
      readJson: (context, path, signal) => reads(app, context, path, signal),
    }),
  );
  return {
    bus,
    database,
    deps,
    metadata,
    reads,
    retainedCollections,
    read: async (query: string, init?: RequestInit): Promise<InboxResponse> => {
      const response = await app.request(`/api/inbox?${query}`, init);
      expect(response.status).toBe(200);
      return response.json();
    },
    /** Subscribe to the retained Inbox; each call awaits the next frame. */
    subscribe: async (init?: RequestInit) => {
      const queries = encodeURIComponent(
        JSON.stringify(["/inbox?summaryMode=retained"]),
      );
      const response = await app.request(
        `/api/activity/collections?metadata=fields&queries=${queries}`,
        init,
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      cleanups.push(() => reader.cancel());
      let view: ReturnType<typeof applyCollectionUpdate> | undefined;
      return async () => {
        const frame = new TextDecoder().decode((await reader.read()).value!);
        view = applyCollectionUpdate(
          view,
          JSON.parse(frame) as CollectionUpdate,
        );
        return { frame, body: view.body as unknown as InboxResponse };
      };
    },
    /** Change metadata and announce it as the server does. */
    update: async (
      id: string,
      changes: Parameters<SessionMetadataService["updateMetadata"]>[1],
    ) => {
      await metadata.updateMetadata(id, changes);
      bus.emit({
        type: "session-metadata-changed",
        sessionId: id,
        timestamp: new Date().toISOString(),
      });
    },
  };
}

const tierRows = (inbox: InboxResponse): InboxItem[] => [
  ...inbox.needsAttention,
  ...inbox.active,
  ...inbox.recentActivity,
  ...inbox.unread8h,
  ...inbox.unread24h,
];
const creatorsOf = (rows: InboxItem[]) =>
  Object.fromEntries(
    rows.map((row) => [row.sessionId, row.createdBySessionId]),
  );

describe.each(["retained", "full"])("Inbox lineage (%s)", (mode) => {
  const query = `summaryMode=${mode}`;

  it("lists eligible ancestors and hidden children without changing tiers", async () => {
    const { read } = await fixture(
      [
        { id: "root" },
        { id: "middle", creator: "root" },
        { id: "leaf", creator: "middle", active: true },
        { id: "done-1", creator: "middle" },
        { id: "done-2", creator: "middle" },
        { id: "done-archived", creator: "middle", archived: true },
        // Nothing above an archived creator is listed.
        { id: "above-archived" },
        { id: "archived", creator: "above-archived", archived: true },
        { id: "orphan", creator: "archived", active: true },
        { id: "elsewhere", path: OTHER },
        { id: "cross", creator: "elsewhere", active: true },
        { id: "done-elsewhere", path: OTHER, creator: "cross" },
        { id: "cycle-a", creator: "cycle-b", active: true },
        { id: "cycle-b", creator: "cycle-a" },
      ],
      mode,
    );
    const tiers = {
      leaf: "middle",
      orphan: "archived",
      cross: "elsewhere",
      "cycle-a": "cycle-b",
    };

    const inbox = await read(query);
    expect(creatorsOf(tierRows(inbox))).toEqual(tiers);
    expect(creatorsOf(Object.values(inbox.parents ?? {}))).toEqual({
      root: undefined,
      middle: "root",
      elsewhere: undefined,
      "cycle-b": "cycle-a",
    });
    expect(inbox.parents?.middle).toMatchObject({
      sessionId: "middle",
      projectId: toUrlProjectId(MAIN),
      sessionTitle: "middle",
    });
    expect(inbox.hiddenChildCounts).toEqual({
      root: 1,
      middle: 2,
      cross: 1,
      "cycle-a": 1,
    });

    // A project filter scopes ancestors and counts to that project too.
    const filtered = await read(`${query}&projectId=${toUrlProjectId(MAIN)}`);
    expect(creatorsOf(tierRows(filtered))).toEqual(tiers);
    expect(
      Object.keys(filtered.parents ?? {}).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ).toEqual(["cycle-b", "middle", "root"]);
    expect(filtered.hiddenChildCounts).toEqual({
      root: 1,
      middle: 2,
      "cycle-a": 1,
    });

    const restricted = await read(query, LIMITED);
    expect(
      tierRows(restricted)
        .map((row) => row.sessionId)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(Object.keys(tiers).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(JSON.stringify(restricted)).not.toContain("createdBySessionId");
    expect(restricted).not.toHaveProperty("parents");
    expect(restricted).not.toHaveProperty("hiddenChildCounts");
  });

  it("counts children that the tier cap leaves out", async () => {
    const { read } = await fixture(
      [
        { id: "parent" },
        ...Array.from({ length: 23 }, (_, i) => ({
          id: `child-${i}`,
          creator: "parent",
          active: true,
        })),
      ],
      mode,
    );
    const inbox = await read(query);
    expect(inbox.active).toHaveLength(20);
    expect(inbox.hiddenChildCounts).toEqual({ parent: 3 });
  });

  it("scopes and archives by the filed project and the current cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const midnight = Date.UTC(2026, 11, 20);
    vi.setSystemTime(midnight - 60_000);
    const { read } = await fixture(
      [
        // Found in one project and filed under the other.
        { id: "moved-parent", workingPath: OTHER, ageMs: 36 * HOUR },
        {
          id: "worker",
          path: OTHER,
          creator: "moved-parent",
          active: true,
          ageMs: 1,
        },
        { id: "moved-done", workingPath: OTHER, creator: "worker", ageMs: 1 },
        // The provider's time is past the cutoff, but a recap is not.
        {
          id: "recapped",
          creator: "worker",
          ageMs: 99 * HOUR,
          recapAgeMs: 2 * HOUR,
        },
      ],
      mode,
      1,
    );
    const inProject = (path: string) =>
      read(`${query}&projectId=${toUrlProjectId(path)}`);

    const before = await inProject(OTHER);
    expect(before.active.map((row) => row.sessionId)).toEqual(["worker"]);
    expect(before.recentActivity).toMatchObject([
      { sessionId: "moved-done", projectId: toUrlProjectId(OTHER) },
    ]);
    expect(Object.keys(before.parents ?? {})).toEqual(["moved-parent"]);
    expect(before).not.toHaveProperty("hiddenChildCounts");
    expect(tierRows(await inProject(MAIN))).toEqual([]);
    expect((await read(query)).hiddenChildCounts).toEqual({ worker: 1 });

    // The cutoff passes the parent at midnight, with no event to announce it.
    vi.setSystemTime(midnight + 60_000);
    const after = await inProject(OTHER);
    expect(after.active[0]?.createdBySessionId).toBe("moved-parent");
    expect(after).not.toHaveProperty("parents");
    expect((await read(query)).hiddenChildCounts).toEqual({ worker: 1 });
  });

  it("caps tied rows by session id, so the same children stay hidden", async () => {
    const ids = Array.from(
      { length: 22 },
      (_, i) => `child-${String(i).padStart(2, "0")}`,
    );
    const { read } = await fixture(
      [
        { id: "first-parent" },
        { id: "last-parent" },
        // Listed newest-id first, so arrival order would hide the wrong pair.
        ...ids.toReversed().map((id) => ({
          id,
          creator: id < "child-19" ? "first-parent" : "last-parent",
          active: true,
        })),
      ],
      mode,
    );
    const inbox = await read(query);
    expect(inbox.active.map((row) => row.sessionId)).toEqual(ids.slice(0, 20));
    expect(Object.keys(inbox.parents ?? {})).toEqual([
      "first-parent",
      "last-parent",
    ]);
    expect(inbox.hiddenChildCounts).toEqual({ "last-parent": 2 });
  });

  it("counts visibility-hidden children until includeHidden lists them", async () => {
    const { read } = await fixture(
      [
        { id: "parent", active: true },
        {
          id: "quiet",
          creator: "parent",
          visibility: "attention-only",
          ageMs: 60_000,
        },
        // Too old for any tier, so showing hidden rows does not list it.
        { id: "quiet-old", creator: "parent", visibility: "active-only" },
      ],
      mode,
    );
    const byDefault = await read(query);
    expect(tierRows(byDefault).map((row) => row.sessionId)).toEqual(["parent"]);
    expect(byDefault.hiddenChildCounts).toEqual({ parent: 2 });

    const withHidden = await read(`${query}&includeHidden=1`);
    expect(withHidden.recentActivity).toMatchObject([
      { sessionId: "quiet", createdBySessionId: "parent" },
    ]);
    expect(withHidden.hiddenChildCounts).toEqual({ parent: 1 });
  });

  it("adds no fields when no session was created by another", async () => {
    const { read } = await fixture([{ id: "alone", active: true }], mode);
    const inbox = await read(query);
    expect(tierRows(inbox)).toHaveLength(1);
    expect(inbox.active[0]).not.toHaveProperty("createdBySessionId");
    expect(inbox).not.toHaveProperty("parents");
    expect(inbox).not.toHaveProperty("hiddenChildCounts");
  });
});

it("streams lineage changes to a retained subscription", async () => {
  const { subscribe, update } = await fixture([
    { id: "parent" },
    { id: "working", creator: "parent", active: true },
    { id: "done", creator: "parent" },
  ]);
  const next = await subscribe();
  const first = (await next()).body;
  expect(first.active[0]?.createdBySessionId).toBe("parent");
  expect(Object.keys(first.parents ?? {})).toEqual(["parent"]);
  expect(first.hiddenChildCounts).toEqual({ parent: 1 });

  await update("done", { archived: true });
  const second = (await next()).body;
  expect(Object.keys(second.parents ?? {})).toEqual(["parent"]);
  expect(second).not.toHaveProperty("hiddenChildCounts");

  await update("parent", { archived: true });
  expect((await next()).body).not.toHaveProperty("parents");
});

it("withholds lineage from a limited subscriber on every authenticated reread", async () => {
  const { database, reads, subscribe, update } = await fixture([
    { id: "parent" },
    { id: "working", creator: "parent", active: true },
    { id: "done", creator: "parent" },
  ]);
  recordCreation(database, "peer-parent", "parent", {
    serverId: "peer",
    sessionId: "launcher",
    launchId: "launch",
    principal: { kind: "peer" },
    authentication: {
      credentialId: "cred",
      sessionAttribution: "source-attested",
    },
  });
  const owner = await subscribe();
  const reader = await subscribe(LIMITED);
  for (const title of [undefined, "Renamed"]) {
    if (title) await update("working", { title });
    const [full, restricted] = await Promise.all([owner(), reader()]);
    expect(full.body.active[0]?.createdBySessionId).toBe("parent");
    expect(full.body.hiddenChildCounts).toEqual({ parent: 1 });
    expect(full.body.parents?.parent?.createdByPeer).toEqual({
      serverId: "peer",
      sessionId: "launcher",
    });
    expect(restricted.body.active).toHaveLength(1);
    if (title) expect(restricted.body.active[0]?.customTitle).toBe(title);
    for (const field of [
      "createdBySessionId",
      "createdByPeer",
      "parents",
      "hiddenChildCounts",
    ])
      expect(restricted.frame).not.toContain(field);
  }
  // Both audiences were reread, each with its own credentials.
  expect(reads.mock.calls.length).toBeGreaterThanOrEqual(4);
});

/** Statement executions, rows and bound list entries on one connection. */
function recordWork(database: SqliteDatabase) {
  const executed: Array<{ sql: string; rows: number; inputs: number }> = [];
  const record = <T extends SqliteCachedStatement>(sql: string, of: T): T => {
    const note = (rows: number, parameters: unknown[]) => {
      const inputs = parameters.map((value) =>
        typeof value === "string" && value.startsWith("[")
          ? (JSON.parse(value) as unknown[]).length
          : 1,
      );
      executed.push({ sql, rows, inputs: inputs.reduce((a, b) => a + b, 0) });
    };
    return {
      ...of,
      finalize: () => (of as { finalize?: () => void }).finalize?.(),
      get: (...parameters: never[]) => {
        const row = of.get(...parameters);
        note(Number(row !== undefined), parameters);
        return row;
      },
      all: (...parameters: never[]) => {
        const rows = of.all(...parameters);
        note(rows.length, parameters);
        return rows;
      },
      run: (...parameters: never[]) => {
        const result = of.run(...parameters);
        note(result.changes, parameters);
        return result;
      },
    };
  };
  const prepare = database.prepare.bind(database);
  const cached = database.cached.bind(database);
  vi.spyOn(database, "prepare").mockImplementation((sql) =>
    record(sql, prepare(sql)),
  );
  vi.spyOn(database, "cached").mockImplementation((sql) =>
    record(sql, cached(sql)),
  );
  return {
    during: async <T>(read: () => Promise<T>) => {
      executed.length = 0;
      const result = await read();
      return { result, executed: [...executed] };
    },
    plan: (sql: string) => {
      const explain = prepare(`EXPLAIN QUERY PLAN ${sql}`);
      try {
        return explain.all<{ detail: string }>().map((row) => row.detail);
      } finally {
        explain.finalize();
      }
    },
  };
}

it("reads retained lineage with the same work however many children exist", async () => {
  const measure = async (children: number) => {
    // Without a metadata service no row awaits identity revalidation, whose
    // cost is separate from lineage; age archives the older half instead.
    const { database, read, retainedCollections } = await fixture(
      [
        { id: "parent", ageMs: 25 * HOUR },
        { id: "working", creator: "parent", active: true, ageMs: HOUR },
        { id: "late", ageMs: 25 * HOUR },
        ...Array.from({ length: children }, (_, i) => [
          { id: `done-${i}`, creator: "parent", ageMs: 25 * HOUR },
          { id: `archived-${i}`, creator: "parent", ageMs: 99 * HOUR },
        ]).flat(),
      ],
      "unmanaged",
      2,
    );
    const work = recordWork(retainedCollections.queryDatabase);
    const inbox = () => read("summaryMode=retained");
    expect((await inbox()).hiddenChildCounts).toEqual({ parent: children });
    const warm = await work.during(inbox);
    expect(warm.result.hiddenChildCounts).toEqual({ parent: children });
    recordCreation(
      database,
      "receipt-late",
      "late",
      localCreator(database, "parent"),
    );
    const changed = await work.during(inbox);
    expect(changed.result.hiddenChildCounts).toEqual({ parent: children + 1 });
    return { warm: warm.executed, changed: changed.executed, plan: work.plan };
  };
  // Both overflow the byte-bounded catalog row cache, so neither run is warmer.
  const small = await measure(150);
  const large = await measure(600);
  const shape = (work: typeof small.warm) =>
    work.map(({ sql, rows, inputs }) => ({
      sql: sql.replace(/collection_query_\d+/g, "query"),
      rows,
      inputs,
    }));
  expect(shape(large.warm)).toEqual(shape(small.warm));
  expect(shape(large.changed)).toEqual(shape(small.changed));

  // Equal results could still hide a scan, so the lineage reads must seek.
  const lineage = new Set(
    large.warm
      .map(({ sql }) => sql)
      .filter((sql) => /_creators|_child_|creator_changes/.test(sql)),
  );
  expect(lineage.size).toBe(3);
  for (const sql of lineage)
    for (const step of large.plan(sql))
      expect(step).not.toMatch(/^SCAN (?!.*VIRTUAL TABLE|selected)/);
});

it("reads unscoped child totals with the same work however many projects held children", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const midnight = Date.UTC(2026, 11, 20);
  const measure = async (projects: number) => {
    vi.setSystemTime(midnight - 60_000);
    const { read, retainedCollections } = await fixture(
      [
        { id: "parent", active: true, ageMs: 1 },
        { id: "kept", creator: "parent", ageMs: 12 * HOUR },
        ...Array.from({ length: projects }, (_, i) => ({
          id: `past-${i}`,
          path: `/fixture/past-${i}`,
          creator: "parent",
          ageMs: 36 * HOUR,
        })),
      ],
      "unmanaged",
      1,
    );
    const database = retainedCollections.queryDatabase;
    const work = recordWork(database);
    /** One warm read's child-total statements, and the entries they cover. */
    const totals = async (expected: number) => {
      const inbox = () => read("summaryMode=retained");
      await inbox();
      const { result, executed } = await work.during(inbox);
      expect(result.hiddenChildCounts).toEqual({ parent: expected });
      const reads = executed.filter(({ sql }) => /_child_/.test(sql));
      for (const { sql } of reads)
        for (const step of work.plan(sql))
          expect(step).not.toMatch(/^SCAN (?!.*VIRTUAL TABLE|selected)/);
      const prefix = /collection_query_\d+/.exec(reads[0]!.sql)![0];
      const entries = (table: string) =>
        database
          .cached(`SELECT COUNT(*) AS total FROM ${prefix}_${table}`)
          .get<{ total: number }>()!.total;
      return {
        reads: reads.map(({ sql, ...rest }) => ({
          sql: sql.replace(prefix, "query"),
          ...rest,
        })),
        creators: entries("child_totals"),
        projects: entries("child_counts"),
      };
    };
    const populated = await totals(projects + 1);
    // Midnight archives every past child, which empties its project.
    vi.setSystemTime(midnight + 60_000);
    const emptied = await totals(1);
    // An emptied project counts again once it holds an unarchived child.
    vi.setSystemTime(midnight - 60_000);
    expect(await totals(projects + 1)).toEqual(populated);
    return { populated, emptied };
  };
  const small = await measure(10);
  const large = await measure(500);
  expect(large.emptied).toEqual(small.emptied);
  expect(large.emptied).toMatchObject({ creators: 1, projects: 1 });
  // Project entries grow with populated projects; the unscoped read is one
  // seek into the creator's own entry either way.
  expect(large.populated).toEqual({ ...small.populated, projects: 501 });
  expect(large.populated.creators).toBe(1);
  expect(large.populated.reads).toEqual([
    { sql: expect.stringContaining("query_child_totals"), rows: 1, inputs: 1 },
  ]);
});

it("starts the creator index without visiting unrelated relationship edges", async () => {
  const { database, read, retainedCollections } = await fixture([
    { id: "alone", active: true },
  ]);
  database.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO session_relationship_edges(id,type,source,target,active)
    SELECT 'unrelated-'||i,CASE i%2 WHEN 0 THEN 'provider_child' ELSE 'forked_from' END,
      'source-'||i,'target-'||i,1 FROM n`);
  const work = recordWork(retainedCollections.queryDatabase);
  const { result, executed } = await work.during(() =>
    read("summaryMode=retained"),
  );
  expect(result.active).toHaveLength(1);
  const edgeReads = executed.filter(({ sql }) =>
    sql.includes("session_relationship_edges"),
  );
  expect(edgeReads).toMatchObject([{ rows: 0 }]);
  // No row returned could still hide a walk of every edge. This index holds
  // only what the read selects, so seeking it visits none of them.
  expect(work.plan(edgeReads[0]!.sql)).toEqual([
    expect.stringMatching(
      /^SEARCH .* USING COVERING INDEX session_relationship_created \(target>\?\)$/,
    ),
  ]);
  const index = retainedCollections.queryDatabase
    .cached(
      "SELECT sql FROM sqlite_master WHERE name='session_relationship_created'",
    )
    .get<{ sql: string }>()!.sql;
  const where = (sql: string) => sql.slice(sql.indexOf("WHERE "));
  expect(where(edgeReads[0]!.sql)).toContain(where(index));
});

it("follows creator facts from other connections and across a restart", async () => {
  const f = await fixture([
    { id: "parent", active: true },
    { id: "other-parent", active: true },
    { id: "done", creator: "parent" },
    { id: "late" },
    { id: "later" },
  ]);
  const counts = async () =>
    (await f.read("summaryMode=retained")).hiddenChildCounts;
  // The fixture writes facts on its own connection, not the query owner's.
  const create = (id: string, creator: string) =>
    recordCreation(
      f.database,
      `receipt-${id}-${creator}`,
      id,
      localCreator(f.database, creator),
    );
  expect(await counts()).toEqual({ parent: 1 });
  create("late", "parent");
  expect(await counts()).toEqual({ parent: 2 });
  // Two creators are ambiguous, so neither is credited.
  create("late", "other-parent");
  expect(await counts()).toEqual({ parent: 1 });

  retainedSessionQuery(f.retainedCollections, f.deps).dispose();
  create("later", "other-parent");
  const { result, executed } = await recordWork(
    f.retainedCollections.queryDatabase,
  ).during(counts);
  expect(result).toEqual({ parent: 1, "other-parent": 1 });
  // Restored creators only needed the one fact committed in between.
  expect(executed.map(({ sql }) => sql).join()).not.toContain(
    "SELECT DISTINCT target",
  );
});
