import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRINCIPAL_VARIABLE, SUPERUSER } from "../../src/auth/principal.js";
import { CoreApiError } from "../../src/core-api/errors.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { createProjectsRoutes } from "../../src/routes/projects.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import type { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { SessionCollectionSql } from "../../src/services/session-collection-sql.js";
import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import {
  captureWarnings,
  expectWithout,
  skewableClock,
} from "../utils/warnings.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) await run();
});

const PROJECT = "/private-home/project";
const projectId = toUrlProjectId(PROJECT);

async function listRoutes() {
  const dataDir = await mkdtemp(join(tmpdir(), "session-list-timing-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  cleanup.push(closeTestDiscoveryDatabases);
  const metadata = new SessionMetadataService({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
  });
  await metadata.initialize();
  const collections: RetainedSessionCollections = await seedRetainedCollection(
    dataDir,
    ["one", "two"].map((sessionId) => ({
      catalogFamily: "claude" as const,
      storeKey: "/fixture",
      nativeStorageScope: "/fixture",
      sessionId,
      projectId,
      projectPath: PROJECT,
      projectIdentityKey: PROJECT,
      updatedAt: new Date().toISOString(),
      title: "Private title",
      fidelity: "head" as const,
      sourceVersion: "fixture",
      location: { kind: "provider" as const, recordId: sessionId },
    })),
  );
  cleanup.push(() => collections.dispose());
  await collections.refresh();
  const scanner = new ProjectScanner({
    projectsDir: join(dataDir, "empty"),
    enableCodex: false,
    enableGemini: false,
  });
  cleanup.push(() => scanner.dispose());
  const deps = {
    scanner,
    readerFactory: () => {
      throw new Error("unexpected transcript read");
    },
    retainedCollections: collections,
    sessionMetadataService: metadata,
  };
  const app = new Hono();
  app.route("/api/sessions", createGlobalSessionsRoutes(deps));
  app.route("/api/inbox", createInboxRoutes(deps));
  return { app, collections, scanner };
}

describe("session_list_slow", () => {
  it.each([
    ["/api/sessions?summaryMode=retained", "sessions", "/api/sessions"],
    ["/api/sessions/sidebar", "sessions", "/api/sessions/sidebar"],
    ["/api/inbox?summaryMode=retained", "inbox", "/api/inbox"],
  ])("splits a slow %s into its phases", async (url, route, path) => {
    const { app, collections } = await listRoutes();
    expect((await app.request(url)).status).toBe(200);
    const warnings = captureWarnings();
    const clock = skewableClock();
    // One delay inside each phase, far apart enough to tell which took it.
    const readChanges = collections.readChanges.bind(collections);
    vi.spyOn(collections, "readChanges").mockImplementation(async (...args) => {
      const changes = await readChanges(...args);
      clock.advance(1_000);
      return changes;
    });
    const sql = SessionCollectionSql.prototype as unknown as {
      selectRows(...args: unknown[]): unknown[];
      hasIdentityConflicts(): boolean;
    };
    const selectRows = sql.selectRows;
    let selected = false;
    vi.spyOn(sql, "selectRows").mockImplementation(function (
      this: unknown,
      ...args
    ) {
      if (!selected) clock.advance(10_000);
      selected = true;
      return selectRows.apply(this, args);
    });
    const hasConflicts = sql.hasIdentityConflicts;
    vi.spyOn(sql, "hasIdentityConflicts").mockImplementation(function (
      this: unknown,
    ) {
      clock.advance(100_000);
      return hasConflicts.call(this);
    });

    // Two callers of one list may share a single read; both report it.
    const responses = await Promise.all([app.request(url), app.request(url)]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const slow = warnings.of("session_list_slow");
    expect(slow).toHaveLength(2);
    expect(slow[0]).toMatchObject({
      route,
      path,
      legacyFallback: false,
      outcome: 200,
    });
    const { syncMs, selectMs, hydrateMs } = slow[0] as Record<string, number>;
    expect(syncMs).toBeGreaterThanOrEqual(1_000);
    expect(syncMs).toBeLessThan(10_000);
    expect(selectMs).toBeGreaterThanOrEqual(10_000);
    expect(selectMs).toBeLessThan(100_000);
    expect(hydrateMs).toBeGreaterThanOrEqual(100_000);
    expect(slow[1]).toMatchObject({
      legacyFallback: false,
      syncMs: expect.any(Number),
      selectMs: expect.any(Number),
      hydrateMs: expect.any(Number),
    });
    expectWithout(slow, PROJECT, projectId, "Private title");
  });

  it.each(["/api/sessions", "/api/sessions/stats", "/api/inbox"])(
    "marks a slow %s walk as the legacy fallback",
    async (url) => {
      const { app, scanner } = await listRoutes();
      const warnings = captureWarnings();
      const clock = skewableClock();
      vi.spyOn(scanner, "listProjects").mockImplementation(async () => {
        clock.advance(1_000);
        return [];
      });
      expect((await app.request(url)).status).toBe(200);
      const [slow, ...rest] = warnings.of("session_list_slow");
      expect(rest).toEqual([]);
      expect(slow).toMatchObject({
        path: url,
        summaryMode: "complete",
        legacyFallback: true,
      });
      expect(slow).not.toHaveProperty("syncMs");
    },
  );

  it("times project lists by template, and no other router beside them", async () => {
    const warnings = captureWarnings();
    const clock = skewableClock();
    const scanner = new ProjectScanner({
      projectsDir: join(tmpdir(), "session-list-timing-none"),
      enableCodex: false,
      enableGemini: false,
    });
    cleanup.push(() => scanner.dispose());
    const slowly = async () => {
      clock.advance(1_000);
      return null;
    };
    vi.spyOn(scanner, "getProject").mockImplementation(slowly);
    vi.spyOn(scanner, "getOrCreateProject").mockImplementation(slowly);
    const app = new Hono();
    app.route(
      "/api/projects",
      createProjectsRoutes({
        scanner,
        readerFactory: () => {
          throw new Error("unexpected transcript read");
        },
      }),
    );
    const detail = new Hono().get("/projects/:projectId/sessions/:id", (c) => {
      clock.advance(1_000);
      return c.json({});
    });
    app.route("/api", detail);

    await app.request(`/api/projects/${projectId}/sessions`);
    expect(
      (await app.request(`/api/projects/${projectId}/sessions/one`)).status,
    ).toBe(200);
    expect(warnings.of("session_list_slow")).toMatchObject([
      { route: "projects", path: "/api/projects/:projectId/sessions" },
    ]);
    expectWithout(warnings.all(), PROJECT, projectId);
  });

  it("times v0 reads, but not follows or the API's ordinary errors", async () => {
    const warnings = captureWarnings();
    const clock = skewableClock();
    let read: () => Promise<unknown> = async () => {
      clock.advance(1_000);
      return {};
    };
    const app = new Hono<{ Variables: { [PRINCIPAL_VARIABLE]: unknown } }>();
    app.use("*", async (c, next) => {
      c.set(PRINCIPAL_VARIABLE, SUPERUSER);
      await next();
    });
    app.route("/v0", createV0Routes({ read: () => read() }));
    const conversation = "/v0/servers/self/sessions/one/conversation";

    expect((await app.request(conversation)).status).toBe(200);
    expect((await app.request(`${conversation}/follow`)).status).toBe(200);
    read = async () => {
      throw new CoreApiError("not_found", "No such session", 404);
    };
    expect((await app.request(conversation)).status).toBe(404);
    expect(warnings.of("session_list_slow")).toMatchObject([
      {
        route: "v0",
        path: "/v0/servers/:serverId/sessions/:sessionId/conversation",
        outcome: 200,
      },
    ]);

    // An unexpected throw is still reported however fast it was.
    read = async () => {
      throw new Error("broken");
    };
    expect((await app.request(conversation)).status).toBe(500);
    expect(warnings.of("session_list_slow")[1]).toMatchObject({
      outcome: "error",
    });
  });
});
