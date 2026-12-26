import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import {
  type Principal,
  PRINCIPAL_VARIABLE,
  SUPERUSER,
} from "../../src/auth/principal.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { productionApiSources } from "../../src/core-api/production-sources.js";
import { CoreApi } from "../../src/core-api/service.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { piProvider } from "../../src/sdk/providers/pi.js";

/**
 * A published catalog that counts population reads. With `indexed` it also
 * answers native-id lookups, as the retained collections do; without, every
 * session read takes the complete path, which must give the same answers.
 */
function fixtureCatalog(
  rows: () => readonly SessionCatalogRow[],
  indexed: boolean,
) {
  const counts = { reads: 0 };
  return {
    counts,
    sessions: {
      read: async () => {
        counts.reads++;
        return {
          rows: rows(),
          catalog: {
            catalogEpoch: "fixture",
            catalogGeneration: 1,
            complete: true,
            refreshing: false,
          },
        };
      },
      ...(indexed
        ? {
            readNativeRows: async (ids: readonly string[]) =>
              rows().filter((row) => ids.includes(row.sessionId)),
          }
        : {}),
    },
  };
}

async function hidesSharedNativeStoreLocations(indexed: boolean) {
  const projectId = toUrlProjectId("/work/visible");
  const locations: SessionCatalogRow["location"][] = [
    { kind: "database", path: "/native/opencode.db", recordId: "ses_native" },
    { kind: "provider", recordId: "provider-handle" },
  ];
  const rows: SessionCatalogRow[] = locations.map((location, index) => ({
    sessionId: `session-${index}`,
    projectId,
    projectPath: "/work/visible",
    projectIdentityKey: projectId,
    catalogFamily: "opencode",
    provider: "opencode",
    storeKey: "fixture",
    sourceVersion: "fixture",
    fidelity: "head",
    updatedAt: "2026-11-14T00:00:00Z",
    location,
  }));
  // Listed under one project while its live owner names another.
  rows.push({ ...rows[0]!, sessionId: "moved" });
  const catalog = fixtureCatalog(() => rows, indexed);
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: catalog.sessions,
    ownedSessions: () => [
      {
        id: "moved",
        projectId: toUrlProjectId("/work/elsewhere"),
        provider: "opencode",
        title: null,
        updatedAt: "",
        state: "in-turn",
      },
    ],
    providers: () => [],
    hiddenProjects: async () => new Set(),
  });
  const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(new CoreApi("A", sources)));
  expect(
    JSON.stringify(await (await app.request("/v0/servers/A/sessions")).json()),
  ).not.toContain("/native/");
  expect(
    (await (await app.request("/v0/servers/A/sessions/session-0")).json())
      .backingStore,
  ).toMatchObject({
    serverId: "A",
    kind: "database",
    path: "/native/opencode.db",
    recordId: "ses_native",
    format: "sqlite",
    shared: true,
    history: "unknown",
  });
  expect(
    (await (await app.request("/v0/servers/A/sessions/session-1")).json())
      .backingStore,
  ).toMatchObject({
    serverId: "A",
    kind: "provider",
    path: null,
    recordId: "provider-handle",
    format: null,
  });
  // The list is the only population read: neither detail repeats it.
  if (indexed) expect(catalog.counts.reads).toBe(1);
  expect((await app.request("/v0/servers/A/sessions/moved")).status).toBe(404);
}

async function rejectsCrossProjectCollisions(indexed: boolean) {
  const visible = toUrlProjectId("/work/visible"),
    privateId = toUrlProjectId("/work/private");
  const rows: SessionCatalogRow[] = [visible, privateId].map(
    (projectId, index) => ({
      sessionId: "same-id",
      projectId,
      projectPath: index ? "/work/private" : "/work/visible",
      projectIdentityKey: projectId,
      title: index ? "private title" : "visible title",
      updatedAt: "2026-10-30T00:00:00Z",
      catalogFamily: "claude",
      storeKey: "fixture",
      sourceVersion: "fixture",
      fidelity: "head",
      location: { kind: "file", path: `/unused/${index}` },
    }),
  );
  const catalog = fixtureCatalog(() => rows, indexed);
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: catalog.sessions,
    metadata: { getMetadata: () => ({ workingProjectId: visible }) },
    sessionState: () => "not-running",
    ownedSessions: () => [
      {
        id: "same-id",
        projectId: visible,
        provider: "claude",
        title: "must stay hidden",
        updatedAt: "",
        state: "in-turn",
      },
      {
        id: "new-visible",
        projectId: visible,
        provider: "codex",
        title: "New owner",
        updatedAt: "",
        state: "in-turn",
      },
      {
        id: "new-private",
        projectId: privateId,
        provider: "codex",
        title: "Private owner",
        updatedAt: "",
        state: "in-turn",
      },
    ],
    providers: () => [],
    hiddenProjects: async () => new Set(),
  });
  const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, {
      kind: "limited",
      username: "reader",
      grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: [visible] },
      switched: false,
      locked: true,
      via: "direct",
    });
    await next();
  });
  app.route("/v0", createV0Routes(new CoreApi("A", sources)));
  const response = await app.request("/v0/servers/A/sessions");
  expect(response.status).toBe(200);
  expect(
    (await response.json()).items.map((item: { id: string }) => item.id),
  ).toEqual(["new-visible"]);
  expect((await app.request("/v0/servers/A/sessions/same-id")).status).toBe(
    404,
  );
  // An owner the catalog has not listed yet is found without a population
  // read, and one outside the reader's grant stays indistinguishable from
  // a missing session.
  const reads = catalog.counts.reads;
  expect((await app.request("/v0/servers/A/sessions/new-visible")).status).toBe(
    200,
  );
  if (indexed) expect(catalog.counts.reads).toBe(reads);
  expect((await app.request("/v0/servers/A/sessions/new-private")).status).toBe(
    404,
  );
}

async function rejectsCollisionsBetweenWorktrees(indexed: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "ya-v0-worktrees-"));
  try {
    const metadata = createTestSessionMetadataService(dir);
    await metadata.initialize();
    const main = toUrlProjectId("/work/main");
    for (const folder of ["/work/one", "/work/two"])
      await metadata.worktreeLinks.record(folder, "/work/main", () => true);
    const row = (sessionId: string, folder: string): SessionCatalogRow => ({
      sessionId,
      projectId: toUrlProjectId(folder),
      projectPath: folder,
      projectIdentityKey: folder,
      title: `from ${folder}`,
      updatedAt: "2026-10-30T00:00:00Z",
      catalogFamily: "claude",
      storeKey: folder,
      sourceVersion: "fixture",
      fidelity: "head",
      location: { kind: "file", path: `/unused${folder}/${sessionId}` },
    });
    const rows = [
      row("same-id", "/work/one"),
      row("same-id", "/work/two"),
      row("only-one", "/work/one"),
      row("only-main", "/work/main"),
    ];
    const sources = productionApiSources({
      scanner: {
        readRetainedProjects: async () => ({
          projects: [],
          complete: true,
          refreshing: false,
        }),
      },
      sessions: fixtureCatalog(() => rows, indexed).sessions,
      metadata,
      sessionState: () => "not-running",
      ownedSessions: () => [
        {
          id: "same-id",
          projectId: main,
          provider: "claude",
          title: "must stay hidden",
          updatedAt: "",
          state: "in-turn",
        },
      ],
      providers: () => [],
      hiddenProjects: async () => new Set(),
    });
    const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE, SUPERUSER);
      await next();
    });
    app.route("/v0", createV0Routes(new CoreApi("A", sources)));
    const listed = await (await app.request("/v0/servers/A/sessions")).json();
    // Both are listed under one project, which does not make them one session.
    expect(
      Object.fromEntries(
        listed.items.map((item: { id: string; projectId: string }) => [
          item.id,
          item.projectId,
        ]),
      ),
    ).toEqual({ "only-one": main, "only-main": main });
    expect((await app.request("/v0/servers/A/sessions/same-id")).status).toBe(
      404,
    );
    expect((await app.request("/v0/servers/A/sessions/only-one")).status).toBe(
      200,
    );
  } finally {
    closeTestDiscoveryDatabases();
    await rm(dir, { recursive: true });
  }
}

async function keepsYaIdOnceOnlyNativeTranscriptRemains(indexed: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "ya-v0-identity-"));
  try {
    const database = openTestDiscoveryDatabase(dir);
    const metadata = new SessionMetadataService({ dataDir: dir, database });
    await metadata.initialize();
    const projectId = toUrlProjectId("/work/visible");
    const publicId = parseYaSessionId("11111111-1111-4111-8111-111111111111");
    // Codex names its own thread; YA binds that thread to the id it issued.
    const thread = "019a1d69-0bed-73b0-9c88-2720d31c25c8";
    database.transaction(() => {
      metadata.identities.allocateWithinTransaction({
        sessionId: publicId,
        provider: "codex",
        projectId,
        createdAt: "2026-11-13T00:00:00.000Z",
      });
      metadata.identities.bindWithinTransaction(
        publicId,
        nativeSessionRef("codex", "/store", parseNativeSessionId(thread)),
      );
    });
    const row: SessionCatalogRow = {
      sessionId: thread,
      projectId,
      projectPath: "/work/visible",
      projectIdentityKey: projectId,
      title: "Finished work",
      updatedAt: "2026-11-13T00:00:00Z",
      catalogFamily: "codex",
      storeKey: "/store",
      nativeStorageScope: "/store",
      sourceVersion: "fixture",
      fidelity: "head",
      location: { kind: "file", path: `/store/rollout-${thread}.jsonl` },
    };
    let nativeRows = [row];
    let running = true;
    const catalog = fixtureCatalog(() => nativeRows, indexed);
    const sources = productionApiSources({
      scanner: {
        readRetainedProjects: async () => ({
          projects: [],
          complete: true,
          refreshing: false,
        }),
      },
      sessions: catalog.sessions,
      metadata,
      sessionState: () => (running ? "idle" : "not-running"),
      // While its process lives, the owner lists the session by its YA id.
      ownedSessions: () =>
        running
          ? [
              {
                id: publicId,
                projectId,
                provider: "codex",
                title: "Finished work",
                updatedAt: "",
                state: "idle",
              },
            ]
          : [],
      providers: () => [],
      hiddenProjects: async () => new Set(),
    });
    const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE, SUPERUSER);
      await next();
    });
    app.route("/v0", createV0Routes(new CoreApi("A", sources)));
    for (const state of ["idle", "not-running"]) {
      running = state === "idle";
      const listed = await (await app.request("/v0/servers/A/sessions")).json();
      // One session, one id: never a second row under the native thread id.
      expect(
        listed.items.map((item: { id: string; state: string }) => [
          item.id,
          item.state,
        ]),
      ).toEqual([[publicId, state]]);
      const reads = catalog.counts.reads;
      const detail = await app.request(`/v0/servers/A/sessions/${publicId}`);
      expect(detail.status).toBe(200);
      if (indexed) expect(catalog.counts.reads).toBe(reads);
      expect((await detail.json()).backingStore).toMatchObject({
        serverId: "A",
        kind: "file",
        format: "jsonl",
        nativeSessionId: thread,
        path: `/store/rollout-${thread}.jsonl`,
        history: "unknown",
      });
      expect(
        (await app.request(`/v0/servers/A/sessions/${thread}`)).status,
      ).toBe(404);
    }
    const healthy = { ...row, sessionId: "healthy-import" };
    nativeRows = [
      {
        ...row,
        projectId: toUrlProjectId("/work/conflicting"),
        projectPath: "/work/conflicting",
      },
      healthy,
    ];
    const partial = await app.request("/v0/servers/A/sessions");
    expect(partial.status).toBe(200);
    const partialBody = await partial.json();
    expect(partialBody.items.map((item: { id: string }) => item.id)).toEqual([
      healthy.sessionId,
    ]);
    expect(partialBody.catalog.complete).toBe(false);
    const unavailable = await app.request(`/v0/servers/A/sessions/${publicId}`);
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).error.code).toBe("catalog_not_ready");
    running = true;
    const owned = await app.request(`/v0/servers/A/sessions/${publicId}`);
    expect(owned.status).toBe(200);
    expect((await owned.json()).projectId).toBe(projectId);
    running = false;
    expect(
      (await app.request(`/v0/servers/A/sessions/${healthy.sessionId}`)).status,
    ).toBe(200);
    nativeRows = [row, healthy];
    expect(
      (await app.request(`/v0/servers/A/sessions/${publicId}`)).status,
    ).toBe(200);
  } finally {
    closeTestDiscoveryDatabases();
    await rm(dir, { recursive: true });
  }
}

it("advertises Pi's instructed compaction, which stops once compacted", async () => {
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: fixtureCatalog(() => [], false).sessions,
    providers: () => [piProvider],
    hiddenProjects: async () => new Set(),
  });
  const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(new CoreApi("A", sources)));
  const response = await app.request("/v0/servers/self/providers");
  expect(response.status).toBe(200);
  expect((await response.json()).items).toEqual([
    expect.objectContaining({
      id: "pi",
      compaction: {
        supported: true,
        honorsInstructions: true,
        continuesWithInstructions: false,
      },
    }),
  ]);
});

// Each scenario must hold whether one session is found through the native-id
// index or, as fixtures without that index do, by reading the population.
describe.each([
  ["the native-id index", true],
  ["complete reads", false],
])("session reads through %s", (_, indexed) => {
  it("keeps shared native store locations out of collection summaries", () =>
    hidesSharedNativeStoreLocations(indexed));
  it("rejects native cross-project collisions before session-wide metadata can hide them", () =>
    rejectsCrossProjectCollisions(indexed));
  it("rejects collisions between two worktrees of one project", () =>
    rejectsCollisionsBetweenWorktrees(indexed));
  it("keeps a session under the YA id its creator holds once only its native transcript remains", () =>
    keepsYaIdOnceOnlyNativeTranscriptRemains(indexed));
});
