import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  PRINCIPAL_VARIABLE,
  type Principal,
} from "../../src/auth/principal.js";
import type {
  ApiCreator,
  ApiReceipt,
} from "../../src/core-api/command-contracts.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import {
  createGlobalSessionsRoutes,
  type GlobalSessionItem,
} from "../../src/routes/global-sessions.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogRow,
} from "../../src/sessions/catalog-types.js";
import { readCreatedSessionParents } from "../../src/sessions/created-session-parent-read.js";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { profileSessionRelationships } from "../../src/sessions/SessionRelationshipWriter.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";
import { openTestCatalog } from "../utils/session-catalog.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

const roots: string[] = [];
const databases: SqliteDatabase[] = [];
let collections: RetainedSessionCollections | undefined;
afterEach(async () => {
  await collections?.dispose();
  collections = undefined;
  for (const database of databases.splice(0)) database.close();
  closeTestDiscoveryDatabases();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  vi.restoreAllMocks();
});

async function tempRoot() {
  const root = await mkdtemp(join(tmpdir(), "ya-created-session-parents-"));
  roots.push(root);
  return root;
}

/** Commits a creator fact exactly as the v0 receipt owner does. */
function recordCreation(
  database: SqliteDatabase,
  id: string,
  childId: string,
  creator: ApiCreator,
) {
  const writer = profileSessionRelationships(database);
  const receipt: ApiReceipt = {
    id,
    requestId: `request-${id}`,
    kind: "createSession",
    state: "accepted",
    projectId: "project",
    sessionId: childId,
    creator,
    destinationServerId: writer.serverId,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    delivery: "consumed",
    completion: "unknown",
  };
  database.transaction(() => writer.receiptWithinTransaction(receipt));
}

function localCreator(database: SqliteDatabase, sessionId: string) {
  return {
    serverId: profileSessionRelationships(database).serverId,
    sessionId,
    launchId: `launch-${sessionId}`,
    principal: { kind: "superuser" },
  } satisfies ApiCreator;
}

it("batches unique local creators, excludes peer namespaces and ambiguity, and survives reopen", async () => {
  const file = join(await tempRoot(), "profile.sqlite");
  let database = openSqliteOrThrow(file);
  databases.push(database);
  migrateDiscoveryDatabase(database);
  const writer = profileSessionRelationships(database);
  recordCreation(database, "r1", "child-1", localCreator(database, "parent-a"));
  recordCreation(database, "r2", "child-2", localCreator(database, "parent-a"));
  recordCreation(database, "r3", "child-3", localCreator(database, "parent-b"));
  // More anchors than one bulk read holds.
  const bulk = Array.from({ length: 70 }, (_, i) => `bulk-${i}`);
  bulk.forEach((child, i) => {
    recordCreation(
      database,
      `b${i}`,
      child,
      localCreator(database, "parent-b"),
    );
  });
  // A peer's session id equal to a local id names a different session.
  recordCreation(database, "peer", "child-peer", {
    serverId: "remote-server",
    sessionId: "parent-a",
    launchId: "remote-launch",
    principal: { kind: "peer" },
    authentication: {
      credentialId: "credential",
      sessionAttribution: "source-attested",
    },
  });
  // Two creators are ambiguous; neither is presented.
  recordCreation(database, "x1", "child-x", localCreator(database, "parent-a"));
  recordCreation(database, "x2", "child-x", localCreator(database, "parent-b"));
  // A local-looking endpoint without local launch authentication is not proof.
  // Namespace alone also excludes a creator: trust never relabels a remote id.
  writer.index.record(
    {
      producer: "test-untrusted",
      sourceKey: "untrusted",
      sourceVersion: "1",
      extractorVersion: 1,
      observedAt: "2026-12-18T00:00:00.000Z",
    },
    [
      {
        type: "created_session",
        source: writer.session("parent-a"),
        target: writer.session("child-untrusted"),
        recordKey: "creator",
        trust: "command-observed",
      },
      {
        type: "created_session",
        source: writer.session("parent-a", "remote-server"),
        target: writer.session("child-remote"),
        recordKey: "creator",
        trust: "local-authenticated",
      },
    ],
  );

  const ids = [
    "child-1",
    "child-2",
    "child-3",
    "child-peer",
    "child-x",
    "child-untrusted",
    "child-remote",
    "parent-a",
    "no-relationship",
    "not a valid id",
    ...bulk,
  ];
  const expected = new Map([
    ["child-1", "parent-a"],
    ["child-2", "parent-a"],
    ["child-3", "parent-b"],
    ...bulk.map((child) => [child, "parent-b"] as const),
  ]);
  const prepare = vi.spyOn(database, "prepare");
  expect(readCreatedSessionParents(writer.index, writer.serverId, ids)).toEqual(
    expected,
  );
  // Two bulk statements serve both 64-anchor batches: no per-session query.
  expect(prepare).toHaveBeenCalledTimes(2);
  prepare.mockClear();
  readCreatedSessionParents(writer.index, writer.serverId, ids);
  expect(prepare).not.toHaveBeenCalled();

  // Restart: facts come from SQLite, with no receipt owner in this process.
  writer.dispose();
  database.close();
  databases.splice(databases.indexOf(database), 1);
  database = openSqliteOrThrow(file);
  databases.push(database);
  migrateDiscoveryDatabase(database);
  const reopened = profileSessionRelationships(database);
  expect(
    readCreatedSessionParents(reopened.index, reopened.serverId, ids),
  ).toEqual(expected);
  reopened.dispose();
});

it("attaches creators to retained summaries only for the superuser", async () => {
  const dataDir = await tempRoot();
  const projectId = toUrlProjectId("/work/project");
  const row = (sessionId: string): SessionCatalogRow => ({
    catalogFamily: "claude",
    storeKey: "store",
    sessionId,
    projectId,
    projectPath: "/work/project",
    projectIdentityKey: "/work/project",
    projectName: "Project",
    updatedAt: new Date().toISOString(),
    title: sessionId,
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "provider", recordId: sessionId },
  });
  const adapter: NativeSessionCatalogAdapter = {
    catalogFamily: "claude",
    storeKey: "store",
    scan: async () => ({
      sourceVersion: "v1",
      rows: [row("parent-a"), row("child-1")],
    }),
  };
  const seed = openTestCatalog(dataDir);
  await seed.initialize();
  await seed.reconcile([adapter]);
  seed.stop();
  const database = openTestDiscoveryDatabase(dataDir);
  const writer = profileSessionRelationships(database);
  recordCreation(database, "r1", "child-1", localCreator(database, "parent-a"));
  const relationships = new ProviderChildRelationshipService(
    database,
    writer.serverId,
    () => {},
    (error) => {
      throw error;
    },
    () => writer.index,
  );
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: async () => [adapter],
  });
  await collections.refresh();
  const routes = createGlobalSessionsRoutes({
    retainedCollections: collections,
    providerChildRelationships: relationships,
    scanner: new ProjectScanner({ projectsDir: join(dataDir, "none") }),
    readerFactory: () =>
      new ClaudeSessionReader({ sessionDir: join(dataDir, "none") }),
  });
  const as = (principal: Principal) => {
    const app = new Hono();
    app.use(async (c, next) => {
      c.set(PRINCIPAL_VARIABLE as never, principal as never);
      await next();
    });
    app.route("/", routes);
    return async (path: string) => {
      const body = await (await app.request(path)).json();
      const rows: GlobalSessionItem[] = body.sessions ?? body.rows;
      return new Map(rows.map((item) => [item.id, item.createdBySessionId]));
    };
  };
  const limited: Principal = {
    kind: "limited",
    username: "reader",
    switched: false,
    locked: true,
    via: "direct",
    grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: [projectId] },
  };
  for (const path of ["/?summaryMode=retained", "/sidebar"]) {
    // Identical concurrent reads by different principals never share rows.
    const [superuser, reader] = await Promise.all([
      as({ kind: "superuser" })(path),
      as(limited)(path),
    ]);
    expect(superuser).toEqual(
      new Map([
        ["parent-a", undefined],
        ["child-1", "parent-a"],
      ]),
    );
    expect(reader).toEqual(
      new Map([
        ["parent-a", undefined],
        ["child-1", undefined],
      ]),
    );
  }
  await relationships.close();
});
