import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import {
  applyCollectionUpdate,
  type CollectionUpdate,
} from "@yep-anywhere/shared/collection-updates";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
} from "../../src/auth/principal.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createCollectionUpdateStream } from "../../src/routes/collection-updates.js";
import {
  createInboxRoutes,
  type InboxItem,
  type InboxResponse,
} from "../../src/routes/inbox.js";
import { CollectionUpdates } from "../../src/services/CollectionUpdates.js";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import { profileSessionRelationships } from "../../src/sessions/SessionRelationshipWriter.js";
import type { ISessionReader } from "../../src/sessions/types.js";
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
const superuser: Principal = { kind: "superuser" };
const limited: Principal = {
  kind: "limited",
  username: "reader",
  switched: false,
  locked: true,
  via: "direct",
  grants: {
    ...EMPTY_LIMITED_USER_GRANTS,
    viewProjects: [toUrlProjectId(MAIN), toUrlProjectId(OTHER)],
  },
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Row {
  id: string;
  path?: string;
  creator?: string;
  active?: boolean;
  archived?: boolean;
}

/** Real catalog, metadata and relationship SQL; only live processes are faked. */
async function fixture(rows: Row[], mode = "retained") {
  const dir = await mkdtemp(join(tmpdir(), "ya-inbox-hierarchy-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(closeTestDiscoveryDatabases);
  // Idle rows are read and older than every tier window.
  const updatedAt = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const retainedCollections = await seedRetainedCollection(
    dir,
    rows.map(({ id, path = MAIN }) => ({
      catalogFamily: "claude",
      storeKey: "store",
      sessionId: id,
      projectId: toUrlProjectId(path),
      projectPath: path,
      projectIdentityKey: path,
      updatedAt,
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
    if (row.archived) await metadata.updateMetadata(row.id, { archived: true });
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
  const inbox = createInboxRoutes({
    retainedCollections,
    providerChildRelationships: relationships,
    // Native identity lookup needs project directories, which only the
    // compatibility walk's fake reader would have to supply.
    sessionMetadataService:
      mode === "retained"
        ? metadata
        : ({
            getMetadata: (id: string) => metadata.getMetadata(id),
          } as SessionMetadataService),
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
            .map(({ id }) => ({
              id,
              projectId: project.id,
              title: id,
              fullTitle: id,
              createdAt: updatedAt,
              updatedAt,
              messageCount: 1,
              ownership: { owner: "none" },
              provider: "claude",
            })),
      }) as unknown as ISessionReader,
  });
  const app = new Hono();
  let principal = superuser;
  app.use(async (c, next) => {
    c.set(PRINCIPAL_VARIABLE as never, principal as never);
    await next();
  });
  app.route("/api/inbox", inbox);
  return {
    app,
    bus,
    metadata,
    read: async (query: string, as = superuser): Promise<InboxResponse> => {
      principal = as;
      const response = await app.request(`/api/inbox?${query}`);
      expect(response.status).toBe(200);
      return response.json();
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
    expect(Object.keys(filtered.parents ?? {}).sort()).toEqual([
      "cycle-b",
      "middle",
      "root",
    ]);
    expect(filtered.hiddenChildCounts).toEqual({
      root: 1,
      middle: 2,
      "cycle-a": 1,
    });

    const restricted = await read(query, limited);
    expect(
      tierRows(restricted)
        .map((row) => row.sessionId)
        .sort(),
    ).toEqual(Object.keys(tiers).sort());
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
  const { app, bus, metadata } = await fixture([
    { id: "parent" },
    { id: "working", creator: "parent", active: true },
    { id: "done", creator: "parent" },
  ]);
  const owner = new CollectionUpdates(bus);
  cleanups.push(() => owner.close());
  app.get(
    "/api/activity/collections",
    createCollectionUpdateStream(owner, (_context, path, signal) =>
      Promise.resolve(app.request(path, { signal })),
    ),
  );
  const queries = encodeURIComponent(
    JSON.stringify(["/inbox?summaryMode=retained"]),
  );
  const response = await app.request(
    `/api/activity/collections?metadata=fields&queries=${queries}`,
  );
  const reader = response.body!.getReader();
  let view: ReturnType<typeof applyCollectionUpdate> | undefined;
  const nextBody = async () => {
    const text = new TextDecoder().decode((await reader.read()).value!);
    view = applyCollectionUpdate(view, JSON.parse(text) as CollectionUpdate);
    return view.body as unknown as InboxResponse;
  };
  const archive = async (id: string) => {
    await metadata.updateMetadata(id, { archived: true });
    bus.emit({
      type: "session-metadata-changed",
      sessionId: id,
      archived: true,
      timestamp: new Date().toISOString(),
    });
  };
  try {
    const first = await nextBody();
    expect(first.active[0]?.createdBySessionId).toBe("parent");
    expect(Object.keys(first.parents ?? {})).toEqual(["parent"]);
    expect(first.hiddenChildCounts).toEqual({ parent: 1 });

    await archive("done");
    const second = await nextBody();
    expect(Object.keys(second.parents ?? {})).toEqual(["parent"]);
    expect(second).not.toHaveProperty("hiddenChildCounts");

    await archive("parent");
    expect(await nextBody()).not.toHaveProperty("parents");
  } finally {
    await reader.cancel();
  }
});
