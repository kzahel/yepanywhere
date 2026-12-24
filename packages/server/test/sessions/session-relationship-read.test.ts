import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  EMPTY_LIMITED_USER_GRANTS,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
} from "@yep-anywhere/shared";
import { SUPERUSER, type Principal } from "../../src/auth/principal.js";
import { CoreApi } from "../../src/core-api/service.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { createSessionRelationshipRoutes } from "../../src/routes/session-relationships.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { AuthorizedRelationshipSource } from "../../src/sessions/authorized-relationship-source.js";
import { isUnsupportedNativeResource } from "../../src/sessions/SessionRelationshipStore.js";
import { createSessionRelationshipRead } from "../../src/sessions/session-relationship-read.js";
import { profileSessionRelationships } from "../../src/sessions/SessionRelationshipWriter.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createApp } from "../setup/create-app.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const reader: Principal = {
  kind: "limited",
  username: "reader",
  grants: EMPTY_LIMITED_USER_GRANTS,
  switched: false,
  locked: true,
  via: "direct",
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ya-related-http-"));
  const profile = new DiscoverySqliteService({
    dataDir: root,
    probeNetworkFilesystem: () => undefined,
  });
  const db = profile.getDatabase();
  const metadata = new SessionMetadataService({ dataDir: root, database: db });
  await metadata.initialize();
  const writer = profileSessionRelationships(db);
  const source = new AuthorizedRelationshipSource(db, () => writer.index);
  const projectId = encodeProjectId(join(root, "project"));
  const native = nativeSessionRef(
    "claude",
    join(root, "DO_NOT_EXPOSE_native"),
    parseNativeSessionId("native-parent"),
  );
  const resource = (id: string) => writer.session(id);
  db.transaction(() => {
    for (const id of ["parent", "child", "other"])
      metadata.identities.allocateWithinTransaction({
        sessionId: parseYaSessionId(id),
        projectId,
        provider: "claude",
        createdAt: "2026-11-06T00:00:00Z",
      });
    metadata.identities.bindWithinTransaction(
      parseYaSessionId("parent"),
      native,
    );
  });
  writer.index.record(
    {
      producer: "DO_NOT_EXPOSE_producer",
      sourceKey: "DO_NOT_EXPOSE_source",
      sourceVersion: "DO_NOT_EXPOSE_version",
      extractorVersion: 1,
      observedAt: "2026-11-06T00:00:00Z",
    },
    [
      {
        type: "launched_harness",
        source: resource("parent"),
        target: resource("child"),
        recordKey: "private-command",
        trust: "command-observed",
        metadata: {
          title: "Worker",
          receiptId: "DO_NOT_EXPOSE_receipt",
          launchId: "DO_NOT_EXPOSE_launch",
        },
      },
      {
        type: "forked_from",
        source: resource("other"),
        target: resource("parent"),
        recordKey: "private-copy",
        trust: "local-authenticated",
        metadata: { boundaryId: "DO_NOT_EXPOSE_boundary" },
      },
      {
        type: "provider_child",
        source: { kind: "native", serverId: writer.serverId, native },
        target: {
          kind: "native",
          serverId: writer.serverId,
          native: nativeSessionRef(
            "claude",
            join(native.storageScope, "subagents"),
            parseNativeSessionId("native-child"),
          ),
        },
        recordKey: "private-spawn",
        trust: "provider-observed",
        metadata: { agentType: "Explore", toolUseId: "call-1", spawnDepth: 1 },
      },
    ],
  );
  const makeRead = () =>
    createSessionRelationshipRead({
      serverId: writer.serverId,
      source: (scope) => source.scoped(() => scope),
      identities: metadata.identities,
      metadata,
      isDeleted: (id) =>
        metadata.creations.statusForSession(parseYaSessionId(id))?.state ===
        "deleted",
    });
  const read = makeRead();
  const routes = (principal = SUPERUSER as Principal) => {
    const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
    app.use("*", async (c, next) => {
      c.set("yaPrincipal", principal);
      await next();
    });
    app.route("/api", createSessionRelationshipRoutes(read));
    return app;
  };
  cleanups.push(async () => {
    source.dispose();
    writer.dispose();
    metadata.identities.close();
    profile.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    db,
    profile,
    writer,
    metadata,
    source,
    projectId,
    read,
    makeRead,
    routes,
    path: `/api/projects/${projectId}/sessions/parent/relationships`,
  };
}

function v0Fixture(
  f: Awaited<ReturnType<typeof fixture>>,
  related: typeof f.read,
) {
  const api = new CoreApi(f.writer.serverId, {
    projects: async () => ({ items: [] }),
    providers: async () => [],
    sessions: async () => ({
      items: [
        {
          id: "parent",
          projectId: f.projectId,
          provider: "claude",
          title: "Parent",
          updatedAt: "2026-11-06T00:00:00Z",
          state: "not-running",
        },
      ],
    }),
    relationships: related,
  });
  const app = new Hono<{ Variables: { yaPrincipal: Principal } }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(api));
  const path = `/v0/servers/${f.writer.serverId}/sessions/parent/relationships`;
  return { api, app, path };
}

it("serves both canonical/native anchors with safe endpoints and independently paged incoming/outgoing evidence", async () => {
  const f = await fixture();
  const app = f.routes();
  let cursor: string | null = null;
  const rows = [];
  do {
    const response = await app.request(
      `${f.path}?limit=1${cursor ? `&cursor=${cursor}` : ""}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const page = await response.json();
    expect(JSON.stringify(page)).not.toContain("DO_NOT_EXPOSE");
    rows.push(...page.relationships);
    cursor = page.nextCursor;
  } while (cursor);
  expect(
    rows.map((row) => row.type).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  ).toEqual(["forked_from", "launched_harness", "provider_child"]);
  const child = rows.find((row) => row.type === "provider_child")!;
  expect(child.source.sessionId).toBe("parent");
  expect(child.target).toEqual({
    kind: "provider-child",
    serverId: f.writer.serverId,
    parentSessionId: "parent",
    childId: "native-child",
    projectId: f.projectId,
    provider: "claude",
  });
  const incoming = await f.read({
    sessionId: "parent",
    query: { direction: "incoming" },
  });
  expect(incoming.relationships.map((row) => row.type)).toEqual([
    "forked_from",
  ]);
  const filtered = await f.read({
    sessionId: "parent",
    query: { type: "launched_harness" },
  });
  expect(filtered.relationships).toHaveLength(1);
});

it("rejects wrong projects, unknown sessions, invalid queries and another API generation's cursor; restricted callers never reach SQL", async () => {
  const f = await fixture();
  const app = f.routes();
  const absent = await app.request(f.path.replace("/parent/", "/missing/"));
  const moved = await app.request(
    f.path.replace(f.projectId, encodeProjectId("/other")),
  );
  expect(absent.status).toBe(404);
  expect(moved.status).toBe(404);
  expect(await absent.json()).toEqual(await moved.json());
  expect((await app.request(`${f.path}?limit=0`)).status).toBe(400);
  const page = await f.read({ sessionId: "parent", query: { limit: 1 } });
  await expect(
    f.makeRead()({ sessionId: "parent", query: { cursor: page.nextCursor } }),
  ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
  const sql = vi.spyOn(f.source, "scoped");
  expect((await f.routes(reader).request(f.path)).status).toBe(403);
  expect(sql).not.toHaveBeenCalled();
});

it("adds opt-in v0 related pages without changing legacy receipt pagination or peer/limited provenance", async () => {
  const f = await fixture();
  const related = vi.fn(f.read);
  const { api, app, path } = v0Fixture(f, related);
  const legacy = await (await app.request(`${path}?cursor=0&limit=1`)).json();
  expect(legacy).toEqual({
    sessionId: "parent",
    creation: null,
    initiated: [],
    nextCursor: null,
  });
  expect(related).not.toHaveBeenCalled();
  const first = await (
    await app.request(
      `${path}?cursor=0&limit=1&includeRelated=true&relatedLimit=1`,
    )
  ).json();
  expect(first.nextCursor).toBeNull();
  expect(first.related.relationships).toHaveLength(1);
  expect(first.related.nextCursor).toBeTypeOf("string");
  const next = await app.request(
    `${path}?includeRelated=true&relatedCursor=${first.related.nextCursor}`,
  );
  expect(next.status).toBe(200);
  expect((await next.json()).related.relationships).toHaveLength(2);
  const incoming = await app.request(
    `${path}?includeRelated=true&relatedDirection=incoming&relatedType=forked_from`,
  );
  expect(incoming.status).toBe(200);
  expect((await incoming.json()).related.relationships).toEqual([
    expect.objectContaining({
      type: "forked_from",
      source: expect.objectContaining({ sessionId: "other" }),
    }),
  ]);
  for (const filter of [
    "relatedDirection=incoming",
    "relatedType=forked_from",
  ]) {
    const scopedCursor = await app.request(
      `${path}?includeRelated=true&${filter}&relatedCursor=${first.related.nextCursor}`,
    );
    expect(scopedCursor.status).toBe(400);
  }
  expect(
    (await app.request(`${path}?includeRelated=true&relatedDirection=ancestor`))
      .status,
  ).toBe(400);
  expect(
    (
      await app.request(
        `${path}?includeRelated=true&relatedType=not-a-predicate`,
      )
    ).status,
  ).toBe(400);
  const count = related.mock.calls.length;
  const peer = await api.read(
    "relationships",
    {
      kind: "peer",
      serverId: "peer",
      credentialId: "fixture",
      projects: [f.projectId],
      operations: ["relationships", "session"],
      sourceSessionId: null,
      sourceLaunchId: null,
      signal: new AbortController().signal,
      assertActive() {},
    },
    { sessionId: "parent", query: { includeRelated: "true" } },
  );
  expect(peer).toEqual(legacy);
  expect(related).toHaveBeenCalledTimes(count);
  await expect(
    api.read("relationships", reader, { sessionId: "parent" }),
  ).rejects.toMatchObject({ code: "forbidden" });
});

it("withholds sessions and native children of a removed provider from supported pages", async () => {
  const f = await fixture();
  const removed = parseYaSessionId("removed");
  f.db.transaction(() =>
    f.metadata.identities.allocateWithinTransaction({
      sessionId: removed,
      projectId: f.projectId,
      provider: "claude",
      createdAt: "2026-11-06T00:00:00Z",
    }),
  );
  const native = (id: string) =>
    ({
      kind: "native",
      serverId: f.writer.serverId,
      native: nativeSessionRef("claude", f.root, parseNativeSessionId(id)),
    }) as const;
  const observation = {
    producer: "removed-provider",
    sourceKey: "removed-provider",
    sourceVersion: "1",
    extractorVersion: 1,
    observedAt: "2026-11-06T00:00:00Z",
  };
  const parent = f.writer.session("parent");
  f.writer.index.record(observation, [
    {
      type: "created_session",
      source: parent,
      target: f.writer.session(removed),
      recordKey: "created",
      trust: "local-authenticated",
    },
    {
      type: "launched_harness",
      source: parent,
      target: native("removed-target"),
      recordKey: "launched",
      trust: "command-observed",
    },
    {
      type: "launched_harness",
      source: native("removed-source"),
      target: parent,
      recordKey: "launched-by",
      trust: "command-observed",
    },
  ]);
  // Only an earlier version could write these names, so restore them in place.
  for (const sql of [
    "UPDATE session_identities SET provider = 'gemini-acp' WHERE session_id = 'removed'",
    `UPDATE session_relationship_edges SET source = replace(source, '"claude"', '"gemini"'), target = replace(target, '"claude"', '"gemini"') WHERE source LIKE '%removed-%' OR target LIKE '%removed-%'`,
  ]) {
    const statement = f.db.prepare(sql);
    statement.run();
    statement.finalize();
  }
  const stored = f.writer.index.list({ resource: parent }).edges;
  expect(
    stored.filter((edge) =>
      [edge.source, edge.target].some(isUnsupportedNativeResource),
    ),
  ).toHaveLength(2);
  expect(() =>
    f.writer.index.record(observation, [
      {
        ...stored.find((edge) => edge.target.kind === "native")!,
        recordKey: "new",
        trust: "command-observed",
      },
    ]),
  ).toThrow("Unsupported relationship native family");

  const supported = ["forked_from", "launched_harness", "provider_child"];
  // One row per page also crosses every withheld edge with a cursor.
  const walk = async (page: (cursor?: string) => Promise<Response>) => {
    const types: string[] = [];
    let cursor: string | undefined;
    do {
      const response = await page(cursor);
      expect(response.status, await response.clone().text()).toBe(200);
      const body = await response.json();
      const related = body.related ?? body;
      types.push(
        ...related.relationships.map((row: { type: string }) => row.type),
      );
      cursor = related.nextCursor ?? undefined;
    } while (cursor);
    return types.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  };
  const http = f.routes();
  expect(
    await walk(async (cursor) =>
      http.request(`${f.path}?limit=1${cursor ? `&cursor=${cursor}` : ""}`),
    ),
  ).toEqual(supported);
  const v0 = v0Fixture(f, f.read);
  expect(
    await walk(async (cursor) =>
      v0.app.request(
        `${v0.path}?includeRelated=true&relatedLimit=1${cursor ? `&relatedCursor=${cursor}` : ""}`,
      ),
    ),
  ).toEqual(supported);
  expect(
    (await http.request(f.path.replace("/parent/", "/removed/"))).status,
  ).toBe(404);
});

it("mounts the production route on the required profile database without a provider or transcript", async () => {
  const f = await fixture();
  const instance = createApp({
    dataDir: f.root,
    discoverySqlite: f.profile,
    sessionMetadataService: f.metadata,
    projectsDir: join(f.root, "no-native-transcripts"),
    externalSessionsEnabled: false,
    provider: null,
  });
  try {
    const response = await instance.app.request(f.path);
    expect(response.status).toBe(200);
    expect((await response.json()).relationships).toHaveLength(3);
  } finally {
    instance.stopNotifications();
    await instance.disposeSessionReaders();
  }
});

it("excludes deleted creations before pagination and refuses their own anchor", async () => {
  const f = await fixture();
  const admitted = f.metadata.creations.admit({
    requestId: "related-deleted-creation",
    context: {
      owner: { kind: "superuser" },
      source: { kind: "request", provenance: { surface: "api" } },
    },
    request: {
      projectId: f.projectId,
      projectPath: join(f.root, "project"),
      provider: "claude",
      message: "DO_NOT_EXPOSE_prompt",
      settings: {
        requestedModel: null,
        permissionMode: "default",
        serviceTier: null,
        thinking: null,
        effort: null,
      },
    },
  });
  f.writer.index.record(
    {
      producer: "owned-delete",
      sourceKey: "owned-delete",
      sourceVersion: "1",
      extractorVersion: 1,
      observedAt: "2026-11-06T00:00:00Z",
    },
    [
      {
        type: "continued_from",
        source: f.writer.session("parent"),
        target: f.writer.session(admitted.sessionId),
        recordKey: "continuation",
        trust: "local-authenticated",
      },
    ],
  );
  expect(
    (
      await f.read({
        sessionId: "parent",
        query: { type: "continued_from", limit: 1 },
      })
    ).relationships,
  ).toHaveLength(1);
  f.metadata.creations.delete(admitted.attempt);
  expect(
    f.source
      .scoped(() => ({
        serverId: f.writer.serverId,
        projects: "all",
        creators: true,
      }))
      .list({ resource: f.writer.session("parent"), type: "continued_from" })
      .edges,
  ).toEqual([]);
  expect(
    await f.read({
      sessionId: "parent",
      query: { type: "continued_from", limit: 1 },
    }),
  ).toEqual({ relationships: [], nextCursor: null });
  await expect(f.read({ sessionId: admitted.sessionId })).rejects.toMatchObject(
    { code: "session_not_found", status: 404 },
  );
});

it("projects cross-server created_session endpoints as remote-session with peer display metadata and outbound projectId", async () => {
  const f = await fixture();
  const peerA = "11111111-1111-4111-8111-111111111111";
  const peerB = "22222222-2222-4222-8222-222222222222";
  f.writer.index.record(
    {
      producer: "v0-receipt-v1",
      sourceKey: "peer-in",
      sourceVersion: "1",
      extractorVersion: 1,
      observedAt: "2026-11-06T01:00:00Z",
    },
    [
      {
        type: "created_session",
        source: { kind: "session", serverId: peerA, sessionId: "sup-1" },
        target: f.writer.session("parent"),
        recordKey: "creator",
        trust: "peer-attested",
      },
      {
        type: "created_session",
        source: f.writer.session("parent"),
        target: { kind: "session", serverId: peerB, sessionId: "wrk-1" },
        recordKey: "creator",
        trust: "local-authenticated",
      },
    ],
  );
  const read = createSessionRelationshipRead({
    serverId: f.writer.serverId,
    source: (scope) => f.source.scoped(() => scope),
    identities: f.metadata.identities,
    metadata: f.metadata,
    peers: {
      relationshipPeerMetadata: (serverId) =>
        serverId === peerA
          ? {
              label: "macbook",
              hostname: "kmacbook",
              icon: "🍏",
              relayUsername: "macbook",
            }
          : serverId === peerB
            ? { hostname: "rex", icon: "🕋", relayUsername: "rex" }
            : undefined,
      outboundSessionProjectId: (sourceId, destServer, destSession) =>
        sourceId === "parent" && destServer === peerB && destSession === "wrk-1"
          ? "remote-proj-1"
          : undefined,
    },
  });
  const page = await read({
    sessionId: "parent",
    query: { type: "created_session" },
  });
  expect(page.relationships).toHaveLength(2);
  const incoming = page.relationships.find(
    (r) => r.source.kind === "remote-session",
  )!;
  expect(incoming.source).toEqual({
    kind: "remote-session",
    serverId: peerA,
    sessionId: "sup-1",
    serverLabel: "macbook",
    serverHostname: "kmacbook",
    serverIcon: "🍏",
    relayUsername: "macbook",
  });
  expect(incoming.evidence[0]?.trust).toBe("peer-attested");
  const outgoing = page.relationships.find(
    (r) => r.target.kind === "remote-session",
  )!;
  expect(outgoing.target).toEqual({
    kind: "remote-session",
    serverId: peerB,
    sessionId: "wrk-1",
    serverHostname: "rex",
    serverIcon: "🕋",
    relayUsername: "rex",
    projectId: "remote-proj-1",
  });
  expect(outgoing.evidence[0]?.trust).toBe("local-authenticated");
});
