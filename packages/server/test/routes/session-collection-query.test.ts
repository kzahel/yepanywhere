import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  toUrlProjectId,
  EMPTY_LIMITED_USER_GRANTS,
  nativeSessionRef,
  parseNativeSessionId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
  createGlobalSessionsRoutes,
  type GlobalSessionsDeps,
} from "../../src/routes/global-sessions.js";
import { createRecentsRoutes } from "../../src/routes/recents.js";
import { RecentsService } from "../../src/recents/index.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { NotificationService } from "../../src/notifications/NotificationService.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { openTestCatalog } from "../utils/session-catalog.js";
import {
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
  closeTestDiscoveryDatabases,
} from "../utils/session-metadata-database.js";
import { SessionCollectionSql } from "../../src/services/session-collection-sql.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import type { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import {
  readProjectCardGroups,
  retainedSessionQuery,
} from "../../src/services/retained-session-query.js";
import { getLogger } from "../../src/logging/logger.js";
import { productionApiSources } from "../../src/core-api/production-sources.js";
import { CoreApi } from "../../src/core-api/service.js";
import type { ApiSession } from "../../src/core-api/contracts.js";
import type { LimitedPrincipal } from "../../src/auth/principal.js";

const owned: Array<{
  directory: string;
  collections: RetainedSessionCollections;
  metadata: SessionMetadataService;
  notifications: NotificationService;
}> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of owned) {
    await f.collections.dispose();
    await f.metadata.flushPendingWrites();
    await f.notifications.flush();
  }
  closeTestDiscoveryDatabases();
  for (const f of owned.splice(0))
    await rm(f.directory, { recursive: true, force: true });
});
async function fixture(count = 256, days = 0) {
  let clock = Date.parse("2026-11-10T12:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const directory = await mkdtemp(join(tmpdir(), "ya-sql-collections-"));
  const scope = join(directory, "native");
  let rows: SessionCatalogRow[] = Array.from({ length: count }, (_, i) => {
    const path = join(directory, `p${i % 4}`);
    return {
      catalogFamily: "claude",
      storeKey: scope,
      nativeStorageScope: scope,
      sessionId: `native-${i}`,
      projectId: toUrlProjectId(path),
      projectPath: path,
      projectIdentityKey: path,
      provider: "claude",
      updatedAt: new Date(clock - i * 3600_000).toISOString(),
      title: `Title ${i}`,
      fidelity: "head",
      sourceVersion: "v1",
      location: { kind: "provider", recordId: `native-${i}` },
    };
  });
  const metadata = createTestSessionMetadataService(directory);
  await metadata.initialize();
  metadata.identities.adoptDiscoveredBatch(
    rows.map((row) => ({
      native: nativeSessionRef(
        "claude",
        scope,
        parseNativeSessionId(row.sessionId),
      ),
      provider: "claude",
      projectId: row.projectId,
      createdAt: row.updatedAt,
    })),
  );
  const adapters = () =>
    [...new Set(rows.map((row) => row.storeKey))].map((storeKey) => ({
      catalogFamily: "claude" as const,
      storeKey,
      scan: async () => ({
        sourceVersion: "fixture",
        rows: rows.filter((row) => row.storeKey === storeKey),
      }),
    }));
  const seed = openTestCatalog(directory);
  await seed.initialize();
  await seed.reconcile(adapters());
  seed.stop();
  const collections = new RetainedSessionCollections({
    dataDir: directory,
    database: openTestDiscoveryDatabase(directory),
    adapters: async () => adapters(),
  });
  const notifications = new NotificationService({
    dataDir: directory,
    database: openTestDiscoveryDatabase(directory),
  });
  await notifications.initialize();
  const processes = new Map<string, unknown>();
  const deps: GlobalSessionsDeps = {
    retainedCollections: collections,
    sessionMetadataService: metadata,
    notificationService: notifications,
    sessionAutoArchiveDays: days,
    scanner: {
      listProjects: () => {
        throw new Error("retained query entered discovery");
      },
    } as unknown as ProjectScanner,
    readerFactory: () => {
      throw new Error("retained query entered provider history");
    },
    supervisor: {
      getProcessForSession: (id: string) => processes.get(id),
      getProviderRuntimeStatusForSession: () => null,
      getAllProcesses: () =>
        [...processes].map(([sessionId, p]) => ({
          ...(p as object),
          sessionId,
        })),
    } as unknown as Supervisor,
  };
  const global = createGlobalSessionsRoutes(deps);
  const inbox = createInboxRoutes({ ...deps });
  const get = async (path = "?summaryMode=retained&limit=10") => {
    const response = await global.request("/" + path);
    expect(response.status).toBe(200);
    return response.json();
  };
  const getInbox = async () => {
    const response = await inbox.request("/?summaryMode=retained");
    expect(response.status).toBe(200);
    return response.json();
  };
  const id = (i: number) =>
    metadata.identities.lookupNative(
      nativeSessionRef("claude", scope, parseNativeSessionId(`native-${i}`)),
    )!.sessionId;
  owned.push({ directory, collections, metadata, notifications });
  return {
    directory,
    collections,
    metadata,
    notifications,
    deps,
    processes,
    id,
    get,
    getInbox,
    advance: (ms: number) => {
      clock += ms;
    },
    change: async (
      update: (rows: SessionCatalogRow[]) => SessionCatalogRow[],
    ) => {
      rows = update(rows);
      collections.invalidate();
      await collections.refresh();
    },
  };
}

it("pages visible v0 sessions before hydration while retaining native order and live owners", async () => {
  const f = await fixture(6);
  const project = (index: number) =>
    toUrlProjectId(join(f.directory, `p${index}`));
  const timestamp = "2026-11-09T10:30:00.000Z";
  await f.change((rows) =>
    rows.map((row, index) => ({
      ...row,
      updatedAt: index % 2 ? "2026-11-09T11:30:00+01:00" : timestamp,
    })),
  );
  await f.metadata.recordSessionCreator(f.id(1), "reader");
  await f.metadata.setTitle(f.id(0), "retitled");
  const live = (id: string, index: number): ApiSession => ({
    id,
    projectId: project(index),
    updatedAt: timestamp,
    provider: "claude",
    title: "Live",
    state: "in-turn",
  });
  const reads = vi.spyOn(f.collections, "read").mockImplementation(async () => {
    throw new Error("v0 entered a complete catalog read");
  });
  const core = new CoreApi(
    "local",
    productionApiSources({
      scanner: {
        readRetainedProjects: async () => ({
          projects: [],
          refreshing: false,
          complete: true,
        }),
      },
      sessions: f.collections,
      metadata: f.metadata,
      collection: () => retainedSessionQuery(f.collections, f.deps),
      providers: () => [],
      hiddenProjects: async () => new Set([project(2)]),
      ownedSessions: () => [live("Z-live", 0), live(f.id(4), 3)],
    }),
  );
  const caller: LimitedPrincipal = {
    kind: "limited",
    username: "reader",
    grants: {
      ...EMPTY_LIMITED_USER_GRANTS,
      pathGrants: [{ path: join(f.directory, "p0"), level: "view" }],
      // Directory grants currently use POSIX paths. Use a named grant on
      // Windows while still exercising the restricted SQL page.
      viewProjects: f.directory.startsWith("/")
        ? [project(2)]
        : [project(0), project(2)],
    },
    switched: false,
    locked: true,
    via: "direct",
  };
  const expected = [f.id(0), f.id(1), "Z-live"].sort((a, b) =>
    a.localeCompare(b),
  );
  for (let offset = 0; offset <= expected.length; offset++) {
    const page = await core.read("sessions", caller, {
      query: { limit: "1", cursor: String(offset) },
    });
    expect(page).toMatchObject({
      items: expected.slice(offset, offset + 1).map((id) => ({ id })),
      nextCursor: offset + 1 < expected.length ? String(offset + 1) : null,
      catalog: { complete: true },
    });
  }
  expect(
    await core.read("sessions", caller, { query: { projectId: project(0) } }),
  ).toMatchObject({
    items: [{ id: f.id(0), title: "retitled" }, { id: "Z-live" }],
  });
  expect(
    await core.read("session", caller, { sessionId: f.id(2) }),
  ).toMatchObject({ id: f.id(2) });
  for (const id of [f.id(3), f.id(4), "missing"])
    await expect(
      core.read("session", caller, { sessionId: id }),
    ).rejects.toMatchObject({ code: "session_not_found" });
  await f.metadata.setWorkingProject(f.id(0), project(3), project(0));
  expect(
    await core.read("sessions", caller, { query: { projectId: project(0) } }),
  ).toMatchObject({ items: [{ id: "Z-live" }] });
  await f.change((rows) =>
    rows.map((row, i) => (i === 5 ? { ...row, provider: "codex" } : row)),
  );
  expect(await core.read("sessions", caller)).toMatchObject({
    catalog: { complete: false },
  });
  await expect(
    core.read("session", caller, { sessionId: "missing" }),
  ).rejects.toMatchObject({ code: "catalog_not_ready" });
  await f.change((rows) =>
    rows.map((row, i) => (i === 5 ? { ...row, provider: "claude" } : row)),
  );
  await expect(
    core.read("session", caller, { sessionId: "missing" }),
  ).rejects.toMatchObject({ code: "session_not_found" });
  expect(reads).not.toHaveBeenCalled();
});

it("filters native and live sessions before breaking ties and paging in both v0 paths", async () => {
  const f = await fixture(8);
  const tied = "2026-11-09T10:30:00.000Z";
  const project = toUrlProjectId(join(f.directory, "p0"));
  const live = (id: string, labels?: string[]): ApiSession => ({
    id,
    projectId: project,
    provider: "claude",
    title: id,
    updatedAt: tied,
    state: "idle",
    labels,
  });
  await f.change((rows) =>
    rows.map((row, index) => ({
      ...row,
      updatedAt: index === 0 ? "2026-11-10T00:00:00Z" : tied,
    })),
  );
  for (const index of [3, 4, 5])
    await f.metadata.updateMetadata(f.id(index), { labels: ["triage"] });

  const deps: Parameters<typeof productionApiSources>[0] = {
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: f.collections,
    metadata: f.metadata,
    ownedSessions: () => [
      live("Z-live", ["triage"]),
      live("a-live", ["triage", "review"]),
      live("ignored-live", ["triage-extra"]),
      live(f.id(3), ["triage"]),
    ],
    providers: () => [],
    hiddenProjects: async () => new Set(),
  };
  const retained = new CoreApi(
    "local",
    productionApiSources({
      ...deps,
      collection: () => retainedSessionQuery(f.collections, f.deps),
    }),
  );
  const fallback = new CoreApi("local", productionApiSources(deps));
  const list = (
    core: CoreApi,
    query: {
      label: string;
      limit?: string;
      cursor?: string;
      projectId?: string;
    },
  ) => core.read("sessions", { kind: "superuser" }, { query });
  const read = vi.spyOn(f.collections, "read");
  const expected = [f.id(4), f.id(5), "Z-live", "a-live"].sort((a, b) =>
    a.localeCompare(b),
  );
  for (const core of [retained, fallback]) {
    for (const offset of [0, 2, 3, 4]) {
      expect(
        await list(core, {
          label: "  TRIAGE ",
          limit: "2",
          cursor: String(offset),
        }),
      ).toMatchObject({
        items: expected
          .slice(offset, offset + 2)
          .map((id) => ({ id, labels: expect.arrayContaining(["triage"]) })),
        nextCursor: offset + 2 < expected.length ? String(offset + 2) : null,
        catalog: { complete: true },
      });
    }
    expect(
      await list(core, { label: "triage", projectId: project }),
    ).toMatchObject({
      items: expected.filter((id) => id !== f.id(5)).map((id) => ({ id })),
      nextCursor: null,
    });
    if (core === retained) expect(read).not.toHaveBeenCalled();
  }

  await f.metadata.updateMetadata(f.id(4), { labels: null });
  await f.metadata.updateMetadata(f.id(0), { labels: ["triage"] });
  expect(await list(retained, { label: "triage", limit: "1" })).toMatchObject({
    items: [{ id: f.id(0), labels: ["triage"] }],
    nextCursor: "1",
  });
  expect(await list(retained, { label: "triage", cursor: "1" })).toMatchObject({
    items: expected.filter((id) => id !== f.id(4)).map((id) => ({ id })),
    nextCursor: null,
  });
});

it("uses one SQL owner for list and Inbox polls and touches only changed metadata after publication", async () => {
  const f = await fixture();
  await f.metadata.recordEffectiveLaunchSettings(f.id(0), {
    requestedModel: "opus",
    thinking: { type: "adaptive" },
    effort: "high",
    permissionMode: "default",
    serviceTier: null,
  });
  await f.getInbox();
  const tables = () =>
    f.collections.queryDatabase
      .prepare(
        "SELECT name FROM sqlite_temp_master WHERE type='table' AND name LIKE 'collection_query_%_rows'",
      )
      .all();
  const before = f.collections.queryDatabase ? tables() : [];
  const reads = vi.spyOn(f.metadata, "getMetadata");
  const page = await f.get();
  const inbox = await f.getInbox();
  expect(inbox.recentActivity[0].modelConfig).toEqual({
    provider: "claude",
    model: "opus",
    thinking: { type: "adaptive" },
    effort: "high",
  });
  expect(page.sessions[0]).not.toHaveProperty("modelConfig");
  expect(page.sessions[0]).not.toHaveProperty("inboxModelConfig");
  expect(page.sessions).toHaveLength(10);
  expect(page.stats.totalCount).toBe(256);
  expect(reads.mock.calls.length).toBeLessThan(8);
  expect(tables()).toEqual(before);
  reads.mockClear();
  await f.metadata.setStarred(f.id(12), true);
  const starred = await f.get("?summaryMode=retained&starred=true&limit=5");
  expect(starred.sessions.map((s: { id: string }) => s.id)).toEqual([f.id(12)]);
  expect(starred.stats.starredCount).toBe(1);
  expect(reads.mock.calls.length).toBeLessThan(12);
  reads.mockClear();
  await f.change((rows) =>
    rows
      .filter((row) => row.sessionId !== "native-1")
      .map((row) =>
        row.sessionId === "native-12"
          ? { ...row, title: "Changed title", sourceVersion: "v2" }
          : row,
      ),
  );
  const changed = await f.get("?summaryMode=retained&starred=true");
  expect(changed.sessions[0].title).toBe("Changed title");
  expect(changed.stats.totalCount).toBe(255);
  expect(reads.mock.calls.length).toBeLessThan(20);
});

it("computes identical waiting list reads once and a later read afresh", async () => {
  const f = await fixture(8);
  await f.get();
  const reads = vi.spyOn(f.collections, "readChanges");
  const sidebar = async () => {
    const response = await createGlobalSessionsRoutes(f.deps).request(
      "/sidebar",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    return response.json();
  };
  // The first read starts at once; the rest arrive while it runs and share
  // the one run queued behind it. A different window is its own read.
  const herd = await Promise.all([
    ...Array.from({ length: 6 }, () => f.get()),
    f.get("?summaryMode=retained&limit=3"),
  ]);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
  for (const page of herd.slice(0, 6)) expect(page).toEqual(herd[0]);
  expect(herd[6].sessions).toHaveLength(3);

  reads.mockClear();
  const windows = await Promise.all(Array.from({ length: 6 }, sidebar));
  expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
  for (const snapshot of windows) expect(snapshot).toEqual(windows[0]);

  // Nothing is retained once delivered: a later read sees a later change.
  await f.metadata.setStarred(f.id(2), true);
  reads.mockClear();
  const later = await f.get();
  expect(reads).toHaveBeenCalledTimes(1);
  expect(
    later.sessions.find((s: { id: string }) => s.id === f.id(2)).isStarred,
  ).toBe(true);
});

it("warns about slow and fallback queries without naming paths", async () => {
  const f = await fixture(8);
  await f.get();
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const events = () =>
    warn.mock.calls.map(([fields]) => fields as unknown as { event?: string });
  await f.get();
  expect(events()).toEqual([]);

  const now = performance.now.bind(performance);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
  const readChanges = f.collections.readChanges.bind(f.collections);
  vi.spyOn(f.collections, "readChanges").mockImplementationOnce(
    async (...args) => {
      elapsed += 60_000;
      return readChanges(...args);
    },
  );
  await f.getInbox();
  expect(events()).toContainEqual(
    expect.objectContaining({
      event: "retained_query_slow",
      operation: "inbox",
      rebuilt: false,
      failed: false,
    }),
  );

  warn.mockClear();
  const deps = { ...f.deps, sessionMetadataService: f.metadata };
  vi.spyOn(f.metadata.creations, "hasRecords", "get").mockReturnValue(true);
  vi.spyOn(
    retainedSessionQuery(f.collections, deps),
    "projectCards",
  ).mockRejectedValue(
    Object.assign(new Error(`unable to open ${f.directory}`), {
      code: "SQLITE_CANTOPEN",
    }),
  );
  await readProjectCardGroups(f.collections, deps);
  expect(events()).toEqual([
    expect.objectContaining({
      event: "retained_query_fallback",
      fallback: "project_cards_from_saved_creations",
      errorCode: "SQLITE_CANTOPEN",
    }),
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(f.directory);
});

it("leaves a live session's row alone on a read that projects it unchanged", async () => {
  const f = await fixture(8);
  f.processes.set(f.id(1), {
    state: { type: "in-turn" },
    getPendingInputRequest: () => null,
  });
  await f.getInbox();
  // Counts every row change on the connection, trigger-made ones included,
  // and verifies unchanged polls take zero write transactions or checkpoint saves.
  const changes = () =>
    f.collections.queryDatabase
      .prepare("SELECT total_changes() AS changes")
      .get<{ changes: number }>()!.changes;
  const txSpy = vi.spyOn(f.collections.queryDatabase, "transaction");
  const settled = changes();
  expect((await f.getInbox()).active[0].sessionId).toBe(f.id(1));
  await f.get();
  expect(changes()).toBe(settled);
  expect(txSpy).not.toHaveBeenCalled();

  // A live change that no catalog or metadata event announces still lands.
  f.processes.set(f.id(1), {
    state: { type: "waiting-input" },
    getPendingInputRequest: () => ({ type: "question", id: "request-1" }),
  });
  const inbox = await f.getInbox();
  expect(inbox.needsAttention[0].sessionId).toBe(f.id(1));
  expect(changes()).toBeGreaterThan(settled);
  expect(txSpy).toHaveBeenCalled();
  txSpy.mockRestore();
});

it("keeps delivery receipts out of SQL attention while preserving pending questions and approvals", async () => {
  const f = await fixture(32);
  await f.getInbox();
  for (const index of [0, 1, 2, 3, 25])
    await f.metadata.recordNonHumanUserTurn(f.id(index), {
      messageId: `delivery-${index}`,
      sourceSessionId: "sender",
      timestamp: new Date(Date.now()).toISOString(),
    });
  f.processes.set(f.id(1), {
    state: { type: "in-turn" },
    getPendingInputRequest: () => null,
  });
  for (const [index, type] of [
    [2, "question"],
    [3, "tool-approval"],
  ] as const)
    f.processes.set(f.id(index), {
      state: { type: "waiting-input" },
      getPendingInputRequest: () => ({ type, id: `request-${index}` }),
    });
  let inbox = await f.getInbox();
  expect(
    inbox.needsAttention.map((row: { sessionId: string }) => row.sessionId),
  ).toEqual([f.id(2), f.id(3)]);
  expect(inbox.active[0]).toMatchObject({
    sessionId: f.id(1),
    nonHumanUserTurn: { messageId: "delivery-1" },
  });
  expect(inbox.recentActivity[0]).toMatchObject({
    sessionId: f.id(0),
    nonHumanUserTurn: { messageId: "delivery-0" },
  });
  expect(Object.values(inbox).flat()).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ sessionId: f.id(25) })]),
  );

  // Old checkpoints materialized message-only attention. Reject that projection
  // on upgrade instead of restoring stale counts for cold sessions indefinitely.
  const { retainedSessionQuery, RetainedSessionQuery } = await import(
    "../../src/services/retained-session-query.js"
  );
  retainedSessionQuery(f.collections, f.deps).dispose();
  const database = openTestDiscoveryDatabase(f.directory);
  database.exec(
    "UPDATE collection_cache_rows SET attention=1; UPDATE collection_checkpoint SET snapshot=json_set(snapshot,'$.format',2)",
  );
  const metadata = vi.spyOn(f.metadata, "getMetadataBatch");
  const restored = new RetainedSessionQuery(f.collections, f.deps);
  try {
    await restored.page({ limit: 10 });
    expect(metadata).toHaveBeenCalled();
  } finally {
    restored.dispose();
  }
  inbox = await f.getInbox();
  expect(inbox.needsAttention).toHaveLength(2);
  expect(inbox.recentActivity[0].nonHumanUserTurn.messageId).toBe("delivery-0");
});

it("retains pending, reverted and failed metadata without requiring a committed row", async () => {
  const f = await fixture(8);
  await f.get();
  const id = f.id(0);
  await f.metadata.setTitle(id, "Original");
  await f.get();
  const internals = f.metadata as unknown as { save: () => Promise<void> };
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const save = vi.spyOn(internals, "save").mockReturnValue(held);
  const first = f.metadata.setTitle(id, "Pending");
  try {
    expect((await f.get()).sessions[0].customTitle).toBe("Pending");
    const second = f.metadata.setTitle(id, "Original");
    save.mockRestore();
    release();
    await Promise.all([first, second]);
    await f.metadata.flushPendingWrites();
    expect((await f.get()).sessions[0].customTitle).toBe("Original");
  } finally {
    save.mockRestore();
    release();
    await first;
  }
  const sql = openTestDiscoveryDatabase(f.directory);
  sql.exec(
    "CREATE TRIGGER refuse_metadata BEFORE UPDATE ON session_metadata BEGIN SELECT RAISE(ABORT,'held writer'); END;",
  );
  await expect(f.metadata.setTitle(id, "Failed but visible")).rejects.toThrow(
    "held writer",
  );
  expect((await f.get()).sessions[0].customTitle).toBe("Failed but visible");
  sql.exec("DROP TRIGGER refuse_metadata");
  await f.metadata.flushPendingWrites();
  expect((await f.get()).sessions[0].customTitle).toBe("Failed but visible");
});

it("updates unread counts on seen and clear while recaps change order without creating unread content", async () => {
  const f = await fixture(32);
  await f.get();
  await f.notifications.markSeen(f.id(2));
  expect((await f.get()).stats.unreadCount).toBe(31);
  await f.metadata.addRecapMessage(f.id(2), {
    type: "system",
    subtype: "away_summary",
    content: "Recap",
    timestamp: "2026-11-11T00:00:00Z",
    uuid: "recap",
    id: "recap",
    yaRecapSource: "idle",
  } as never);
  const recap = await f.get();
  expect(recap.sessions[0].id).toBe(f.id(2));
  expect(recap.sessions[0].hasUnread).toBe(false);
  await f.notifications.clearSession(f.id(2));
  expect((await f.get()).stats.unreadCount).toBe(32);
  const inbox = await f.getInbox();
  expect(inbox.recentActivity[0].sessionId).toBe(f.id(2));
});

it("evaluates expiry in both clock directions and preserves explicit archived rows", async () => {
  const f = await fixture(16, 2);
  await f.get();
  await f.metadata.setArchived(f.id(0), true);
  expect((await f.get()).stats.archivedCount).toBe(1);
  f.advance(3 * 86400_000);
  const parses = vi.spyOn(JSON, "parse");
  const old = await f.get();
  // Crossing archive boundaries must not hydrate each cold response payload.
  expect(
    parses.mock.calls.some(
      ([text]) =>
        typeof text === "string" && text.includes('"title":"Title 7"'),
    ),
  ).toBe(false);
  parses.mockRestore();
  expect(old.sessions).toEqual([]);
  expect(old.stats.archivedCount).toBe(16);
  expect(old.stats.totalCount).toBe(0);
  f.advance(-3 * 86400_000);
  const back = await f.get();
  expect(back.stats.archivedCount).toBe(1);
  expect(back.stats.totalCount).toBe(15);
});

it("matches Unicode and escaped prompt text before limiting and retains locale ordering for timestamp ties", async () => {
  const f = await fixture(32);
  await f.get();
  await f.metadata.setInitialPrompt(f.id(31), "Äpfel\0quasar");
  const matched = await f.get(
    "?summaryMode=retained&q=" +
      encodeURIComponent("äpfel\0quasar") +
      "&limit=1",
  );
  expect(matched.sessions.map((s: { id: string }) => s.id)).toEqual([f.id(31)]);
  await f.change((rows) =>
    rows.map((row) => ({ ...row, updatedAt: "2026-11-10T12:00:00Z" })),
  );
  const tied = await f.get("?summaryMode=retained&limit=5");
  const expected = Array.from({ length: 32 }, (_, i) => f.id(i)).sort((a, b) =>
    a.localeCompare(b),
  );
  expect(tied.sessions.map((s: { id: string }) => s.id)).toEqual(
    expected.slice(0, 5),
  );
  expect(tied.hasMore).toBe(true);
});

it("uses publication order when a new native alias precedes an existing public row", async () => {
  const f = await fixture(8);
  await f.get();
  const id = f.id(0);
  let aliasKey = "";
  await f.change((rows) => {
    aliasKey = ["!", "0", "/0"].find(
      (key) => `claude:${key}`.localeCompare(`claude:${rows[0]!.storeKey}`) < 0,
    )!;
    expect(aliasKey).toBeTruthy();
    return [
      ...rows,
      { ...rows[0]!, storeKey: aliasKey, title: "Earlier alias" },
    ];
  });
  expect(
    (await f.get()).sessions.find((s: { id: string }) => s.id === id).title,
  ).toBe("Earlier alias");
  await f.change((rows) => rows.filter((row) => row.storeKey !== aliasKey));
  expect(
    (await f.get()).sessions.find((s: { id: string }) => s.id === id).title,
  ).toBe("Title 0");
});

it("restores a SQL query checkpoint without rehydrating cold metadata", async () => {
  const f = await fixture(600);
  const hidden = f.id(0);
  await f.metadata.updateMetadata(hidden, {
    labels: ["triage"],
    inboxVisibility: "active-only",
  });
  await f.get();
  const expected = await f.get();
  const { retainedSessionQuery, RetainedSessionQuery } = await import(
    "../../src/services/retained-session-query.js"
  );
  retainedSessionQuery(f.collections, f.deps).dispose();
  const metadata = vi.spyOn(f.metadata, "getMetadataBatch");
  const restored = new RetainedSessionQuery(f.collections, f.deps);
  try {
    const api = await restored.apiPage({ offset: 0, limit: 1 }, () => []);
    expect(api.rows.map((row) => row.id)).toEqual([f.id(0)]);
    expect(api.native.map((row) => row?.title)).toEqual(["Title 0"]);
    expect(api.hasMore).toBe(true);
    expect(api.catalog.complete).toBe(true);
    const filtered = await restored.apiPage(
      { offset: 0, limit: 1, label: "triage" },
      () => [],
    );
    expect(filtered.rows.map((row) => row.id)).toEqual([hidden]);
    expect(filtered.hasMore).toBe(false);
    const recent = await restored.recentVisits([f.id(0)]);
    expect(recent.sources).toMatchObject([
      { sessionId: f.id(0), title: "Title 0" },
    ]);
    expect(recent.catalog.catalogGeneration).toBe(
      expected.catalog.catalogGeneration,
    );
    const page = await restored.page({ limit: 10 });
    expect(page.sessions).toEqual(expected.sessions);
    expect(page.stats).toEqual(expected.stats);
    const inbox = await restored.inbox({ queueIds: [], now: Date.now() });
    expect(inbox.sessions.some((row) => row.id === hidden)).toBe(false);
    const includeHidden = await restored.inbox({
      queueIds: [],
      now: Date.now(),
      includeHidden: true,
    });
    expect(includeHidden.sessions[0]).toMatchObject({
      id: hidden,
      labels: ["triage"],
      inboxVisibility: "active-only",
    });
    expect(metadata).not.toHaveBeenCalled();
  } finally {
    restored.dispose();
  }
});

it("uses current working metadata on a stable visit without synchronizing other list overlays", async () => {
  const f = await fixture(4);
  const page = await f.get();
  const session = page.sessions[0];
  const visits = new RecentsService({ dataDir: f.directory });
  await visits.recordVisit(session.id, session.projectId);
  const route = createRecentsRoutes({ ...f.deps, recentsService: visits });
  const changes = vi.spyOn(f.collections, "readChanges");
  const moved = toUrlProjectId(join(f.directory, "moved"));
  await f.metadata.setWorkingProject(session.id, moved, session.projectId);
  const body = await (await route.request("/?summaryMode=retained")).json();
  expect(body.recents).toMatchObject([
    { sessionId: session.id, projectId: moved, projectName: "moved" },
  ]);
  expect(changes).not.toHaveBeenCalled();
});

it("returns the visit title from its reported generation across an overlapping publication", async () => {
  const f = await fixture(2);
  const read = f.collections.readChanges.bind(f.collections);
  vi.spyOn(f.collections, "readChanges").mockImplementationOnce(
    async (...args) => {
      const captured = await read(...args);
      await f.change((rows) =>
        rows.map((row) => ({ ...row, title: "Changed", sourceVersion: "v2" })),
      );
      return captured;
    },
  );
  const { retainedSessionQuery } = await import(
    "../../src/services/retained-session-query.js"
  );
  const query = retainedSessionQuery(f.collections, f.deps);
  const first = await query.recentVisits([f.id(0)]);
  const next = await query.recentVisits([f.id(0)]);
  expect(first.sources[0]?.title).toBe("Title 0");
  expect(next.sources[0]?.title).toBe("Changed");
  expect(next.catalog.catalogGeneration).toBeGreaterThan(
    first.catalog.catalogGeneration,
  );
});

/** Files `p1` under `p0`, or stops it, as a sweep of the disk would. */
async function filing(f: Awaited<ReturnType<typeof fixture>>) {
  const folder = join(f.directory, "p1");
  const owner = join(f.directory, "p0");
  const links = f.metadata.worktreeLinks;
  const saved = f.metadata.creations.admit({
    requestId: "deleted-in-worktree",
    context: {
      owner: { kind: "superuser" },
      source: { kind: "request", provenance: { surface: "desktop" } },
    },
    request: {
      provider: "claude",
      projectId: toUrlProjectId(folder),
      projectPath: folder,
      message: "never mind",
      settings: {
        permissionMode: "default",
        requestedModel: "default",
        thinking: null,
        effort: null,
        serviceTier: null,
      },
    },
  });
  f.metadata.creations.delete(saved.attempt);
  const deps = { ...f.deps } as Parameters<typeof readProjectCardGroups>[1];
  return {
    link: () => links.record(folder, owner, () => true),
    unlink: () => links.record(folder, owner, () => false),
    ids: { folder: toUrlProjectId(folder), owner: toUrlProjectId(owner) },
    /** What the lists and the project cards say. */
    read: async () => {
      const page = await f.get("?summaryMode=retained&limit=50");
      return {
        sessions: page.sessions.map(
          (row: { id: string; projectId: string; worktreePath?: string }) => [
            row.id,
            row.projectId,
            row.worktreePath,
          ],
        ),
        cards: Object.fromEntries(
          await readProjectCardGroups(f.collections, deps),
        ),
      };
    },
    /** The same, from an index that was given no checkpoint. */
    rebuilt: async () => {
      retainedSessionQuery(f.collections, f.deps).dispose();
      openTestDiscoveryDatabase(f.directory).exec(
        "UPDATE collection_checkpoint SET valid=0",
      );
    },
  };
}

it("refiles a folder's sessions and cards at once when it becomes a worktree, and when it stops", async () => {
  const f = await fixture(12);
  const worktree = await filing(f);
  const { folder, owner } = worktree.ids;
  const apart = await worktree.read();
  expect(Object.keys(apart.cards)).toContain(folder);

  await worktree.link();
  const together = await worktree.read();
  expect(together.sessions).toHaveLength(apart.sessions.length);
  expect(together.sessions).toEqual(
    apart.sessions.map(([id, project]: [string, string]) =>
      project === folder
        ? [id, owner, join(f.directory, "p1")]
        : [id, project, undefined],
    ),
  );
  // A creation deleted in the worktree is known only to the cards.
  expect(Object.keys(together.cards)).not.toContain(folder);
  expect(
    await f.get(`?summaryMode=retained&limit=50&project=${owner}`),
  ).toMatchObject({ sessions: { length: 6 } });

  await worktree.rebuilt();
  expect(await worktree.read()).toEqual(together);

  await worktree.unlink();
  expect(await worktree.read()).toEqual(apart);
  await worktree.rebuilt();
  expect(await worktree.read()).toEqual(apart);
});

it("withholds an id that a project and its worktree each have a transcript for", async () => {
  const f = await fixture(8);
  const { ids, link } = await filing(f);
  await link();
  // Transcripts whose store is not named never get a saved identity.
  const copy = (projectId: string, name: string) =>
    ({
      catalogFamily: "claude",
      storeKey: `unscoped-${name}`,
      sessionId: "in-both",
      projectId,
      projectPath: join(f.directory, name),
      projectIdentityKey: join(f.directory, name),
      provider: "claude",
      updatedAt: "2026-11-10T11:59:00.000Z",
      title: `In ${name}`,
      fidelity: "head",
      sourceVersion: "v1",
      location: { kind: "provider", recordId: `in-both-${name}` },
    }) as SessionCatalogRow;
  const inOwner = copy(ids.owner, "p0");
  const inWorktree = copy(ids.folder, "p1");
  const shown = async () => ({
    list: (await f.get("?summaryMode=retained&limit=50")).sessions.filter(
      (row: { id: string }) => row.id === "in-both",
    ),
    inbox: JSON.stringify(await f.getInbox()).includes("in-both"),
    visits: (
      await retainedSessionQuery(f.collections, f.deps).recentVisits([
        "in-both",
      ])
    ).sources.length,
  });
  const counted = async () =>
    (
      await readProjectCardGroups(
        f.collections,
        f.deps as Parameters<typeof readProjectCardGroups>[1],
      )
    ).size;
  const without = await counted();

  await f.change((rows) => [...rows, inOwner, inWorktree]);
  expect(await shown()).toEqual({ list: [], inbox: false, visits: 0 });
  expect(await counted()).toEqual(without);

  // Once one is gone, the other is the session.
  await f.change((rows) => rows.filter((row) => row !== inOwner));
  expect(await shown()).toMatchObject({
    list: [
      {
        projectId: ids.owner,
        worktreePath: join(f.directory, "p1"),
        title: "In p1",
      },
    ],
    visits: 1,
  });
});

it("rebuilds from a checkpoint of the format before worktrees had folders", async () => {
  const f = await fixture(12);
  const worktree = await filing(f);
  await worktree.link();
  await f.get();
  const expected = await worktree.read();
  const { RetainedSessionQuery } = await import(
    "../../src/services/retained-session-query.js"
  );
  const restore = async () => {
    retainedSessionQuery(f.collections, f.deps).dispose();
    const metadata = vi.spyOn(f.metadata, "getMetadataBatch");
    const query = new RetainedSessionQuery(f.collections, f.deps);
    try {
      const page = await query.page({ limit: 50 });
      return {
        rebuilt: metadata.mock.calls.length > 0,
        sessions: page.sessions.map((row) => [
          row.id,
          row.projectId,
          row.worktreePath,
        ]),
      };
    } finally {
      metadata.mockRestore();
      query.dispose();
    }
  };
  const database = openTestDiscoveryDatabase(f.directory);
  // As an older server left it: nothing says which rows are a worktree's.
  database.exec(
    "UPDATE collection_checkpoint SET snapshot=json_remove(json_set(snapshot,'$.format',7),'$.worktrees'); UPDATE collection_cache_sources SET folder_project_id=NULL",
  );
  expect(await restore()).toEqual({
    rebuilt: true,
    sessions: expected.sessions,
  });
  // The replacement is reusable, and knows the links it was built with.
  expect(await restore()).toEqual({
    rebuilt: false,
    sessions: expected.sessions,
  });
  await worktree.unlink();
  expect(
    (await restore()).sessions.every(([, , path]) => path === undefined),
  ).toBe(true);
});

it("does not checkpoint an index whose worktree links changed while it was built", async () => {
  const f = await fixture(12);
  const worktree = await filing(f);
  const batch = f.metadata.getMetadataBatch.bind(f.metadata);
  let linked: Promise<unknown> | undefined;
  vi.spyOn(f.metadata, "getMetadataBatch").mockImplementation((ids) => {
    linked ??= worktree.link();
    return batch(ids);
  });
  await f.get();
  await linked;
  const state = openTestDiscoveryDatabase(f.directory).cached(
    "SELECT valid FROM collection_checkpoint WHERE id=1",
  );
  expect(state.get<{ valid: number }>()!.valid).toBe(0);
  const { sessions } = await worktree.read();
  expect(
    sessions.filter(([, project]: string[]) => project === worktree.ids.folder),
  ).toEqual([]);
});

it("rejects a checkpoint after canonical changes and interrupted builds", async () => {
  const f = await fixture(20);
  await f.get();
  await f.get();
  const { retainedSessionQuery, RetainedSessionQuery } = await import(
    "../../src/services/retained-session-query.js"
  );
  retainedSessionQuery(f.collections, f.deps).dispose();
  await f.notifications.markSeen(
    f.id(0),
    new Date(Date.now() + 1000).toISOString(),
  );
  const metadata = vi.spyOn(f.metadata, "getMetadataBatch");
  let query = new RetainedSessionQuery(f.collections, f.deps);
  try {
    const page = await query.page({ limit: 10 });
    expect(metadata).toHaveBeenCalled();
    expect(page.sessions.find((row) => row.id === f.id(0))?.hasUnread).toBe(
      false,
    );
  } finally {
    query.dispose();
  }
  const database = openTestDiscoveryDatabase(f.directory);
  database.exec(
    "UPDATE collection_checkpoint SET valid=0; DELETE FROM collection_cache_rows",
  );
  metadata.mockClear();
  query = new RetainedSessionQuery(f.collections, f.deps);
  try {
    expect((await query.page({ limit: 10 })).sessions).toHaveLength(10);
    expect(metadata).toHaveBeenCalled();
  } finally {
    query.dispose();
  }
});

it.each([false, true])(
  "does not checkpoint optimistic facts reverted during a yielded synchronization (overflow=%s)",
  async (overflow) => {
    const f = await fixture(300);
    const id = f.id(0);
    await f.metadata.setTitle(id, "Original");
    const internals = f.metadata as unknown as { save(): Promise<void> };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = vi.spyOn(internals, "save").mockReturnValue(held);
    let pending: Promise<void> | undefined;
    if (overflow)
      vi.spyOn(SessionCollectionSql.prototype, "markDirty").mockImplementation(
        () => {
          throw new Error("dirty insert failed");
        },
      );
    const batch = f.metadata.getMetadataBatch.bind(f.metadata);
    let reverted: Promise<void> | undefined;
    vi.spyOn(f.metadata, "getMetadataBatch").mockImplementation((ids) => {
      if (ids.includes(id) && !reverted) {
        pending = f.metadata.setTitle(id, "Pending");
        const result = batch(ids);
        reverted = f.metadata.setTitle(id, "Original");
        // The real writer sees the durable value, clears pins, and writes no row.
        void (f.metadata as unknown as { doSave(): Promise<void> }).doSave();
        expect(f.metadata.collectionState().pending.size).toBe(0);
        return result;
      }
      return batch(ids);
    });
    const { retainedSessionQuery, RetainedSessionQuery } = await import(
      "../../src/services/retained-session-query.js"
    );
    try {
      await f.get();
      const state = openTestDiscoveryDatabase(f.directory).prepare(
        "SELECT valid FROM collection_checkpoint WHERE id=1",
      );
      try {
        expect(state.get<{ valid: number }>()!.valid).toBe(0);
      } finally {
        state.finalize();
      }
      expect(
        (await f.get()).sessions.find((s: { id: string }) => s.id === id)
          ?.customTitle,
      ).toBe("Original");
      retainedSessionQuery(f.collections, f.deps).dispose();
      const restored = new RetainedSessionQuery(f.collections, f.deps);
      try {
        expect(
          (await restored.page({ limit: 10 })).sessions.find((s) => s.id === id)
            ?.customTitle,
        ).toBe("Original");
      } finally {
        restored.dispose();
      }
    } finally {
      save.mockRestore();
      release();
      await pending;
      await reverted;
    }
  },
);
