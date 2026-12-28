import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  toUrlProjectId,
  truncateSessionTitle,
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  type NativeSessionRef,
  type ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { InstallService } from "../../src/services/InstallService.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { ProviderChildRelationshipService } from "../../src/sessions/ProviderChildRelationshipService.js";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { openTestCatalog } from "../utils/session-catalog.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import {
  catalogNativeSessionId,
  RetainedSessionCollections,
} from "../../src/services/RetainedSessionCollections.js";
import {
  createGlobalSessionsRoutes,
  type GlobalSessionsResponse,
  type GlobalSessionItem,
} from "../../src/routes/global-sessions.js";
import { readRetainedSessionItems } from "../../src/routes/retained-session-collections.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { createRecentsRoutes } from "../../src/routes/recents.js";
import { RecentsService } from "../../src/recents/RecentsService.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogRow,
} from "../../src/sessions/catalog-types.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import {
  collectionCatalogAdapters,
  createCollectionCatalogAdapters,
} from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import {
  catalogFileVersion,
  catalogProjectIdentity,
} from "../../src/sessions/catalog-adapters/row.js";
import { nativeCatalogAdapters } from "../../src/sessions/catalog-adapters/native-catalog-registry.js";
import { AntigravitySessionCatalogAdapter } from "../../src/sessions/catalog-adapters/antigravity-catalog-adapter.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import type { ProviderCatalogFamily } from "../../src/sessions/provider-catalog-family.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import type { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  readClaudeCatalogHead,
  readClaudeCatalogTail,
} from "../../src/sessions/claude-summary.js";

const readClaudeCatalogTitle = async (file: string) =>
  (await readClaudeCatalogHead(file)).title;
const readClaudeCatalogRecency = async (file: string) =>
  (await readClaudeCatalogTail(file)).updatedAt;

let dataDir: string;
let collections: RetainedSessionCollections | undefined;
let unblock = () => {};
afterEach(async () => {
  unblock();
  await collections?.dispose();
  closeTestDiscoveryDatabases();
  if (dataDir) await rm(dataDir, { recursive: true });
  vi.restoreAllMocks();
});

it("serves a durable generation through collection routes while one shared refresh is blocked", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-collections-"));
  const projectId = toUrlProjectId("/work/project");
  const row: SessionCatalogRow = {
    catalogFamily: "claude",
    storeKey: "store",
    sessionId: "saved",
    projectId,
    projectPath: "/work/project",
    projectIdentityKey: "/work/project",
    projectName: "Project",
    updatedAt: new Date().toISOString(),
    title: "Saved title",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "provider", recordId: "saved" },
  };
  const adapter: NativeSessionCatalogAdapter = {
    catalogFamily: "claude",
    storeKey: "store",
    scan: async () => ({ sourceVersion: "v1", rows: [row] }),
  };
  const seed = openTestCatalog(dataDir);
  await seed.initialize();
  const seeded = await seed.reconcile([adapter]);
  seed.stop();
  let starts = 0;
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const bus = new EventBus();
  const events: string[] = [];
  bus.subscribe((event) => events.push(event.type));
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    adapters: async () => {
      starts++;
      entered();
      await blocked;
      return [adapter];
    },
  });
  // Optional PID/title projection does not initialize discovery or read an
  // unpublished owner, even when an older durable generation exists.
  expect((await collections.readPublishedRows()).rows).toEqual([]);
  expect(collections.getVersion()).toBeUndefined();
  expect(starts).toBe(0);
  const refresh = collections.refresh();
  await started;
  expect((await collections.readPublishedRows()).rows).toEqual([row]);
  expect(starts).toBe(1);
  const deps = {
    retainedCollections: collections,
    eventBus: bus,
    scanner: new ProjectScanner({
      projectsDir: join(dataDir, "no-provider-store"),
    }),
    readerFactory: () =>
      new ClaudeSessionReader({
        sessionDir: join(dataDir, "no-provider-store"),
      }),
  };
  const global = createGlobalSessionsRoutes(deps);
  const inbox = createInboxRoutes(deps);
  const recentsService = new RecentsService({ dataDir });
  await recentsService.initialize();
  await recentsService.recordVisit("saved", projectId);
  const recents = createRecentsRoutes({ ...deps, recentsService });
  const projectScan = vi.spyOn(deps.scanner, "listProjects");
  const reader = vi.spyOn(deps, "readerFactory");
  const requests = [
    [inbox, "/?summaryMode=retained"],
    [global, "/?summaryMode=retained&knownGeneration=1"],
    [recents, "/?summaryMode=retained"],
  ] as const;
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      requests.map(async ([route, path]) => (await route.request(path)).json()),
    ).flat(),
  );
  expect(starts).toBe(1);
  expect(projectScan).not.toHaveBeenCalled();
  expect(reader).not.toHaveBeenCalled();
  for (const response of responses) {
    expect(response.catalog).toMatchObject({
      catalogEpoch: seeded.snapshot.catalogEpoch,
      catalogGeneration: 1,
      complete: true,
      refreshing: true,
    });
    const item =
      response.sessions?.[0] ??
      response.recents?.[0] ??
      response.recentActivity[0];
    expect(item.title ?? item.sessionTitle).toBe("Saved title");
    expect(item).not.toHaveProperty("messageCount");
    // Transcript detail stays out, but the session's own words come along:
    // All Sessions matches these rows in the browser, so a row reduced to its
    // display title makes anything past that title unfindable.
    if (response.sessions) {
      expect(item.fullTitle).toBe("Saved title");
      expect(item.initialPrompt).toBe("Saved title");
    }
  }
  const starred = await global.request("/?summaryMode=retained&starred=true");
  expect((await starred.json()).sessions).toEqual([]);
  unblock();
  await refresh;
  expect(events).toContain("session-catalog-updated");
  expect((await collections.read()).catalog.refreshing).toBe(false);
});

it("reads the rows under native ids through the index in complete-read order", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-collections-"));
  const projectId = toUrlProjectId("/work/project");
  const row = (storeKey: string, sessionId: string): SessionCatalogRow => ({
    catalogFamily: "claude",
    storeKey,
    sessionId,
    projectId,
    projectPath: "/work/project",
    projectIdentityKey: "/work/project",
    updatedAt: "2026-11-20T00:00:00.000Z",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "provider", recordId: sessionId },
  });
  // The later store is stored first, so stored order and read order differ.
  const adapters = ["store-b", "store-a"].map(
    (storeKey): NativeSessionCatalogAdapter => ({
      catalogFamily: "claude",
      storeKey,
      scan: async () => ({
        sourceVersion: "v1",
        rows: [row(storeKey, "shared"), row(storeKey, `only-${storeKey}`)],
      }),
    }),
  );
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: new EventBus(),
    adapters: async () => adapters,
  });
  await collections.refresh();
  const complete = (await collections.read()).rows;
  expect(complete).toHaveLength(4);
  const ids = ["only-store-b", "shared", "shared", "absent"];
  const indexed = await collections.readNativeRows(ids);
  expect(indexed.map((found) => found.storeKey)).toEqual([
    "store-a",
    "store-b",
    "store-b",
  ]);
  expect(indexed).toEqual(
    complete.filter((found) => ids.includes(found.sessionId)),
  );
});

it("publishes native heads before questions and refreshes only a modified session", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-native-"));
  const projectPath = join(dataDir, "project");
  const project: Project = {
    id: catalogProjectIdentity(projectPath).projectId,
    path: projectPath,
    name: "Project",
    provider: "codex",
    sessionDir: dataDir,
    sessionCount: 2,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: null,
  };
  const ids = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  const files = ids.map((id) =>
    join(dataDir, `rollout-2026-09-08T00-00-00-${id}.jsonl`),
  );
  for (const [index, file] of files.entries()) {
    await writeFile(
      file,
      `${[
        {
          type: "session_meta",
          timestamp: "2026-09-08T00:00:00.000Z",
          payload: {
            id: ids[index],
            cwd: projectPath,
            timestamp: "2026-09-08T00:00:00.000Z",
          },
        },
        {
          type: "event_msg",
          timestamp: "2026-09-08T00:01:00.000Z",
          payload: { type: "user_message", message: `Work ${index}` },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n")}\n`,
    );
  }
  const scanner = new ProjectScanner({ projectsDir: join(dataDir, "unused") });
  const discovery = vi
    .spyOn(scanner, "listFileCatalogProjects")
    .mockResolvedValue([project]);
  const reader = new CodexSessionReader({ sessionsDir: dataDir, projectPath });
  const headReads = vi.spyOn(reader, "getSessionListSummary");
  const fileLists = vi.spyOn(reader, "listSessionFiles");
  const bus = new EventBus();
  const publications: Promise<
    Awaited<ReturnType<RetainedSessionCollections["read"]>>
  >[] = [];
  bus.subscribe((event) => {
    if (event.type === "session-catalog-updated" && event.catalog.refreshing) {
      publications.push(collections!.read());
    }
  });
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    shouldReadQuestions: (row) => row.sessionId === ids[0],
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory: () => {
        throw new Error("Unexpected Claude reader");
      },
      codexSessionsDir: dataDir,
      codexReaderFactory: () => reader,
      getCatalogFamilies: () => ["codex"],
    }),
  });
  await collections.refresh();
  const base = await publications[0]!;
  expect(base.rows).toHaveLength(2);
  expect(base.rows.map((row) => row.createdAt)).toEqual([
    "2026-09-08T00:00:00.000Z",
    "2026-09-08T00:00:00.000Z",
  ]);
  expect(base.rows.every((row) => row.asyncQuestions === undefined)).toBe(true);
  const ready = await collections.read();
  expect(
    ready.rows.find((row) => row.sessionId === ids[0])?.asyncQuestions,
  ).toEqual({ questions: [], omitted: false });
  expect(
    ready.rows.find((row) => row.sessionId === ids[1])?.asyncQuestions,
  ).toBeUndefined();
  expect(headReads).toHaveBeenCalledTimes(2);
  discovery.mockClear();
  fileLists.mockClear();
  headReads.mockClear();
  await appendFile(
    files[0]!,
    `${JSON.stringify({
      type: "event_msg",
      timestamp: "2026-09-08T00:02:00.000Z",
      payload: { type: "user_message", message: "More work" },
    })}\n`,
  );
  bus.emit({
    type: "file-change",
    provider: "codex",
    path: files[0]!,
    relativePath: "rollout.jsonl",
    fileType: "session",
    changeType: "modify",
    timestamp: new Date().toISOString(),
  });
  await collections.refresh();
  expect(discovery).not.toHaveBeenCalled();
  expect(fileLists).not.toHaveBeenCalled();
  expect(headReads).toHaveBeenCalledTimes(1);
  expect(headReads.mock.calls[0]?.[0]).toBe(ids[0]);
  expect((await collections.read()).rows).toHaveLength(2);
  await collections.refresh();
  expect(headReads).toHaveBeenCalledTimes(1);
});

it("bounds Claude title discovery and uses the canonical command title", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-claude-"));
  const file = join(dataDir, "session.jsonl");
  const user = JSON.stringify({
    type: "user",
    message: {
      content:
        "<command-name>/review</command-name><command-args>the change</command-args>",
    },
  });
  await writeFile(file, `null\nmalformed\n${user}\n`);
  expect(await readClaudeCatalogTitle(file)).toBe("/review the change");
  await writeFile(
    file,
    `${JSON.stringify({ type: "system", content: "x".repeat(300 * 1024) })}\n${user}\n`,
  );
  expect(await readClaudeCatalogTitle(file)).toBeUndefined();

  // Whole, not display-length: All Sessions matches these words in the browser.
  const long = `${"Context before ".repeat(30)}quasarneedle`;
  await writeFile(
    file,
    `${JSON.stringify({ type: "user", message: { content: long } })}\n`,
  );
  expect(await readClaudeCatalogTitle(file)).toBe(long);
});

it("keeps a retained row's whole title searchable and truncates for display", async () => {
  const long = `${"Context before ".repeat(30)}quasarneedle ${"context after ".repeat(30)}`;
  dataDir = await mkdtemp(join(tmpdir(), "retained-title-"));
  const projectPath = join(dataDir, "project");
  const service = await seedRetainedCollection(dataDir, [
    {
      catalogFamily: "claude" as const,
      storeKey: "store",
      sessionId: "session",
      ...catalogProjectIdentity(projectPath),
      projectId: catalogProjectIdentity(projectPath).projectId,
      updatedAt: "2026-09-08T00:00:00.000Z",
      title: long,
      fidelity: "head" as const,
      sourceVersion: "v1",
      location: {
        kind: "file" as const,
        path: join(projectPath, "session.jsonl"),
      },
    } satisfies SessionCatalogRow,
  ]);
  collections = service;

  const { sessions } = await readRetainedSessionItems(
    service,
    {} as Parameters<typeof readRetainedSessionItems>[1],
  );

  const [row] = sessions;
  expect(row?.fullTitle).toBe(long);
  expect(row?.initialPrompt).toBe(long);
  expect(row?.title).toBe(truncateSessionTitle(long));
  expect(row?.title).not.toContain("quasarneedle");
});

it("names retained rows and the project filter by the project's current chosen name", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-project-name-"));
  const projectPath = join(dataDir, "yepanywhere");
  const identity = catalogProjectIdentity(projectPath);
  const projectMetadata = new ProjectMetadataService({ dataDir });
  await projectMetadata.initialize();
  await projectMetadata.setProjectNameOverride(identity.projectId, "YA");
  // A row stored before the rename still carries the directory name, and an
  // unchanged file is never read again to replace it.
  const service = await seedRetainedCollection(dataDir, [
    {
      catalogFamily: "claude" as const,
      storeKey: "store",
      sessionId: "session",
      ...identity,
      projectName: "yepanywhere",
      updatedAt: "2026-09-08T00:00:00.000Z",
      fidelity: "head" as const,
      sourceVersion: "v1",
      location: {
        kind: "file" as const,
        path: join(projectPath, "session.jsonl"),
      },
    } satisfies SessionCatalogRow,
  ]);
  collections = service;
  const deps = {
    projectDisplayName: (path: string) =>
      projectMetadata.getProjectDisplayName(path),
  } as Parameters<typeof readRetainedSessionItems>[1];

  const named = await readRetainedSessionItems(service, deps);
  expect(named.sessions[0]?.projectName).toBe("YA");
  expect(named.projects).toEqual([{ id: identity.projectId, name: "YA" }]);

  await projectMetadata.setProjectNameOverride(identity.projectId, null);
  const cleared = await readRetainedSessionItems(service, deps);
  expect(cleared.sessions[0]?.projectName).toBe("yepanywhere");
  expect(cleared.projects[0]?.name).toBe("yepanywhere");
});

it("bounds Claude recency discovery to the latest conversation row", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-claude-recency-"));
  const file = join(dataDir, "session.jsonl");
  const assistant = JSON.stringify({
    type: "assistant",
    uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    timestamp: "2026-09-08T00:00:00.000Z",
    message: { content: [{ type: "text", text: "done" }] },
  });
  await writeFile(file, `null\nmalformed\n${assistant}\n`);
  expect(await readClaudeCatalogRecency(file)).toBe("2026-09-08T00:00:00.000Z");

  // Shutdown metadata rows carry no conversation timestamp of their own.
  await appendFile(
    file,
    `${JSON.stringify({ type: "last-prompt", sessionId: "s", lastPrompt: "hi" })}\n`,
  );
  expect(await readClaudeCatalogRecency(file)).toBe("2026-09-08T00:00:00.000Z");

  // Past the tail window there is nothing to claim, so the caller's storage
  // fallback stays in charge rather than a wrong content time being invented.
  await writeFile(
    file,
    `${assistant}\n${JSON.stringify({ type: "system", content: "x".repeat(300 * 1024) })}\n`,
  );
  expect(await readClaudeCatalogRecency(file)).toBeUndefined();
});

it("reads a Claude session's creation time and last human turn without a summary", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-claude-times-"));
  const file = join(dataDir, "session.jsonl");
  const entries = [
    { type: "summary", summary: "no timestamp" },
    {
      type: "user",
      timestamp: "2026-09-08T00:00:00.000Z",
      message: { content: "Build the thing" },
    },
    {
      type: "assistant",
      timestamp: "2026-09-08T00:01:00.000Z",
      message: { content: [{ type: "tool_use", id: "t", name: "Read" }] },
    },
    // A tool result is a user row, not a turn a person wrote.
    {
      type: "user",
      timestamp: "2026-09-08T00:02:00.000Z",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }],
      },
    },
    {
      type: "user",
      timestamp: "2026-09-08T00:03:00.000Z",
      message: { content: "And test it" },
    },
    {
      type: "assistant",
      timestamp: "2026-09-08T00:04:00.000Z",
      message: { content: [{ type: "text", text: "Done" }] },
    },
  ];
  await writeFile(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  expect(await readClaudeCatalogHead(file)).toEqual({
    title: "Build the thing",
    createdAt: "2026-09-08T00:00:00.000Z",
  });
  expect(await readClaudeCatalogTail(file)).toEqual({
    updatedAt: "2026-09-08T00:04:00.000Z",
    lastHumanTurnAt: "2026-09-08T00:03:00.000Z",
  });

  // An opening prompt still being answered is itself the last human turn.
  await writeFile(
    file,
    `${entries
      .slice(0, 3)
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );
  expect((await readClaudeCatalogTail(file)).lastHumanTurnAt).toBe(
    "2026-09-08T00:00:00.000Z",
  );
});

it("keeps a reaped Claude session at its content time, not its shutdown mtime", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-claude-reap-"));
  const projectPath = join(dataDir, "project");
  const sessionDir = join(dataDir, "sessions");
  await mkdir(sessionDir, { recursive: true });
  const project: Project = {
    id: catalogProjectIdentity(projectPath).projectId,
    path: projectPath,
    name: "Project",
    provider: "claude",
    sessionDir,
    sessionCount: 1,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: null,
  };
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const file = join(sessionDir, `${sessionId}.jsonl`);
  const contentAt = "2026-09-08T00:00:00.000Z";
  await writeFile(
    file,
    `${[
      {
        type: "user",
        uuid: "11111111-1111-4111-8111-111111111111",
        parentUuid: null,
        timestamp: "2026-09-07T23:59:00.000Z",
        message: { content: "Do the work" },
      },
      {
        type: "assistant",
        uuid: "22222222-2222-4222-8222-222222222222",
        parentUuid: "11111111-1111-4111-8111-111111111111",
        timestamp: contentAt,
        message: { content: [{ type: "text", text: "Done" }] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );
  const scanner = new ProjectScanner({ projectsDir: join(dataDir, "unused") });
  vi.spyOn(scanner, "listFileCatalogProjects").mockResolvedValue([project]);
  const reader = new ClaudeSessionReader({ sessionDir });
  const bus = new EventBus();
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory: () => reader,
      codexSessionsDir: join(dataDir, "unused-codex"),
      codexReaderFactory: () => {
        throw new Error("Unexpected Codex reader");
      },
      getCatalogFamilies: () => ["claude"],
    }),
  });
  await collections.refresh();
  const row = (await collections.read()).rows.find(
    (candidate) => candidate.sessionId === sessionId,
  );
  expect(row?.updatedAt).toBe(contentAt);
  // With no cached summary the row still carries the times the sidebar files
  // it by; a live session being worked in rarely has a summary.
  expect(row?.createdAt).toBe("2026-09-07T23:59:00.000Z");
  expect(row?.lastHumanTurnAt).toBe("2026-09-07T23:59:00.000Z");
  const { sessions } = await readRetainedSessionItems(
    collections,
    {} as Parameters<typeof readRetainedSessionItems>[1],
  );
  expect(sessions[0]?.lastHumanTurnAt).toBe("2026-09-07T23:59:00.000Z");
  expect(sessions[0]?.createdAt).toBe("2026-09-07T23:59:00.000Z");

  // What an idle reap writes: the file moves without the conversation moving.
  await appendFile(
    file,
    `${JSON.stringify({
      type: "last-prompt",
      sessionId,
      lastPrompt: "Do the work",
      leafUuid: "22222222-2222-4222-8222-222222222222",
    })}\n`,
  );
  bus.emit({
    type: "file-change",
    provider: "claude",
    path: file,
    relativePath: `${sessionId}.jsonl`,
    fileType: "session",
    changeType: "modify",
    timestamp: new Date().toISOString(),
  });
  await collections.refresh();
  expect(
    (await collections.read()).rows.find((row) => row.sessionId === sessionId)
      ?.updatedAt,
  ).toBe(contentAt);
});

it("adds a new Claude session in a known store without rediscovering providers", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-claude-new-"));
  const projectPath = join(dataDir, "project");
  const sessionDir = join(dataDir, "sessions");
  await mkdir(sessionDir, { recursive: true });
  const project: Project = {
    id: catalogProjectIdentity(projectPath).projectId,
    path: projectPath,
    name: "Project",
    provider: "claude",
    sessionDir,
    sessionCount: 1,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: null,
  };
  const transcript = (prompt: string) =>
    `${JSON.stringify({
      type: "user",
      uuid: "11111111-1111-4111-8111-111111111111",
      parentUuid: null,
      timestamp: "2026-09-08T00:00:00.000Z",
      message: { content: prompt },
    })}\n`;
  const first = "55555555-5555-4555-8555-555555555555";
  const second = "66666666-6666-4666-8666-666666666666";
  await writeFile(join(sessionDir, `${first}.jsonl`), transcript("First"));
  const scanner = new ProjectScanner({ projectsDir: join(dataDir, "unused") });
  const discovery = vi
    .spyOn(scanner, "listFileCatalogProjects")
    .mockResolvedValue([project]);
  const reader = new ClaudeSessionReader({ sessionDir });
  const bus = new EventBus();
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    createdSessionGraceMs: 0,
    // Native ids with no YA identity, as the session index reports them.
    nativeSessionId: catalogNativeSessionId({ resolveYa: () => undefined }),
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory: () => reader,
      codexSessionsDir: join(dataDir, "unused-codex"),
      codexReaderFactory: () => {
        throw new Error("Unexpected Codex reader");
      },
      getCatalogFamilies: () => ["claude"],
    }),
  });
  await collections.refresh();
  expect(discovery).toHaveBeenCalledTimes(1);
  discovery.mockClear();
  const confirmations = vi.spyOn(
    collections as unknown as { confirmCreated(): Promise<void> },
    "confirmCreated",
  );

  const file = join(sessionDir, `${second}.jsonl`);
  await writeFile(file, transcript("Second"));
  const now = new Date().toISOString();
  const created = (id: string) =>
    bus.emit({
      type: "session-created",
      session: {
        id,
        projectId: project.id,
        projectName: "Project",
        title: null,
        fullTitle: null,
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        ownership: { owner: "none" },
        provider: "claude",
      },
      timestamp: now,
    });
  created(second);
  bus.emit({
    type: "file-change",
    provider: "claude",
    path: file,
    relativePath: `${second}.jsonl`,
    fileType: "session",
    changeType: "create",
    timestamp: now,
  });
  // Activity on a watched file family is the watcher's to report.
  bus.emit({
    type: "process-state-changed",
    sessionId: first,
    projectId: project.id,
    activity: "idle",
    timestamp: now,
  });
  await collections.refresh();
  const added = (await collections.read()).rows.find(
    (row) => row.sessionId === second,
  );
  expect(added).toMatchObject({
    projectPath,
    storeKey: sessionDir,
    title: "Second",
    location: { kind: "file", path: file },
  });
  // The created session was confirmed present, so nothing fell back to
  // discovery (an explicit refresh would run a pending one at once). A
  // session that never arrives by its own file does.
  await vi.waitFor(() => expect(confirmations).toHaveBeenCalledTimes(1));
  await confirmations.mock.results[0]!.value;
  await collections.refresh();
  expect(discovery).not.toHaveBeenCalled();
  created("77777777-7777-4777-8777-777777777777");
  await vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(1));
});

it("maps an event's session id to the native id the catalog keys rows by", () => {
  dataDir = "";
  const native = "88888888-8888-4888-8888-888888888888";
  const identities = new Map<string, unknown>([
    ["public-bound", { native: { id: native } }],
    ["public-pending", { native: undefined }],
  ]);
  const resolve = catalogNativeSessionId({
    resolveYa: (id) => identities.get(id) as never,
  });
  // A native id is opaque too, so only a registered identity is translated.
  expect(resolve(native)).toBe(native);
  expect(resolve("public-bound")).toBe(native);
  expect(resolve("public-pending")).toBeUndefined();
});

it("refreshes only the store of an unwatched session that reports activity", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-unwatched-"));
  const projectPath = join(dataDir, "project");
  const row = (
    catalogFamily: "claude" | "grok" | "opencode",
    sessionId: string,
    location: SessionCatalogRow["location"] = {
      kind: "file",
      path: join(dataDir, `${sessionId}.jsonl`),
    },
  ): SessionCatalogRow => ({
    catalogFamily,
    storeKey: `${catalogFamily}-store`,
    sessionId,
    ...catalogProjectIdentity(projectPath),
    updatedAt: "2026-09-08T00:00:00.000Z",
    fidelity: "head",
    sourceVersion: "v1",
    location,
  });
  const databasePath = join(dataDir, "opencode.db");
  const rows = [
    row("claude", "watched"),
    row("grok", "unwatched"),
    row("opencode", "legacy"),
    row("opencode", "stored", {
      kind: "database",
      path: databasePath,
      recordId: "stored",
    }),
  ];
  const requests: (string[] | undefined)[] = [];
  const bus = new EventBus();
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    adapters: async (_rows, _signal, paths) => {
      requests.push(paths && [...paths]);
      return (["claude", "grok", "opencode"] as const).map((family) => ({
        catalogFamily: family,
        storeKey: `${family}-store`,
        scan: async () => ({
          sourceVersion: "v1",
          rows: rows.filter((candidate) => candidate.catalogFamily === family),
        }),
      }));
    },
  });
  await collections.refresh();
  expect(requests).toEqual([undefined]);
  const event = (sessionId: string) => ({
    type: "session-updated" as const,
    sessionId,
    projectId: catalogProjectIdentity(projectPath).projectId,
    timestamp: new Date().toISOString(),
  });
  bus.emit(event("watched"));
  bus.emit(event("unwatched"));
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]).toEqual(["grok-store"]);
  // OpenCode's active sessions are in its database, which is read alone.
  bus.emit(event("stored"));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]).toEqual([databasePath]);
  bus.emit(event("legacy"));
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]).toEqual(["opencode-store"]);
});

it("rescans a native store and rereads a known file from one changed set", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-mixed-"));
  const projectPath = join(dataDir, "project");
  const sessionDir = join(dataDir, "claude");
  const grokSessionsDir = join(dataDir, "grok");
  await mkdir(grokSessionsDir, { recursive: true });
  const file = join(sessionDir, "gone.jsonl");
  const scanner = new ProjectScanner({ projectsDir: join(dataDir, "unused") });
  const discovery = vi.spyOn(scanner, "listFileCatalogProjects");
  const adapters = await collectionCatalogAdapters(
    {
      scanner,
      readerFactory: () => new ClaudeSessionReader({ sessionDir }),
      codexSessionsDir: join(dataDir, "unused-codex"),
      codexReaderFactory: () => {
        throw new Error("Unexpected Codex reader");
      },
      grokSessionsDir,
      getCatalogFamilies: () => ["claude", "grok"],
    },
    [
      {
        catalogFamily: "claude",
        storeKey: sessionDir,
        sessionId: "gone",
        ...catalogProjectIdentity(projectPath),
        updatedAt: "2026-09-08T00:00:00.000Z",
        fidelity: "head",
        sourceVersion: "v1",
        location: { kind: "file", path: file },
      },
    ],
    new AbortController().signal,
    new Set([file, grokSessionsDir]),
  );
  expect(discovery).not.toHaveBeenCalled();
  expect(
    (Array.isArray(adapters) ? adapters : adapters.adapters).map((adapter) => [
      adapter.catalogFamily,
      adapter.storeKey,
    ]),
  ).toContainEqual(["grok", grokSessionsDir]);
});

it("reads a row an older build stored for an unchanged file once more", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-row-format-"));
  const projectPath = join(dataDir, "project");
  const project: Project = {
    id: catalogProjectIdentity(projectPath).projectId,
    path: projectPath,
    name: "Project",
    provider: "codex",
    sessionDir: dataDir,
    sessionCount: 1,
    activeOwnedCount: 0,
    activeExternalCount: 0,
    lastActivity: null,
  };
  const sessionId = "44444444-4444-4444-8444-444444444444";
  const file = join(dataDir, `rollout-2026-09-08T00-00-00-${sessionId}.jsonl`);
  const long = `${"Context before ".repeat(30)}quasarneedle`;
  const createdAt = "2026-09-08T00:00:00.000Z";
  await writeFile(
    file,
    `${[
      {
        type: "session_meta",
        timestamp: createdAt,
        payload: { id: sessionId, cwd: projectPath, timestamp: createdAt },
      },
      {
        type: "event_msg",
        timestamp: "2026-09-08T00:01:00.000Z",
        payload: { type: "user_message", message: long },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );
  // What a build before whole titles and summary creation times persisted for
  // this file: the display cut, no createdAt, and the file's current version.
  const stale: SessionCatalogRow = {
    catalogFamily: "codex",
    storeKey: dataDir,
    sessionId,
    ...catalogProjectIdentity(projectPath),
    projectName: "Project",
    provider: "codex",
    updatedAt: "2026-09-08T00:01:00.000Z",
    title: truncateSessionTitle(long),
    fidelity: "head",
    sourceVersion: catalogFileVersion(await stat(file)),
    location: { kind: "file", path: file },
  };
  const seed = openTestCatalog(dataDir);
  await seed.initialize();
  await seed.reconcile([
    {
      catalogFamily: "codex",
      storeKey: dataDir,
      scan: async () => ({ sourceVersion: "old-build", rows: [stale] }),
    },
  ]);
  seed.stop();

  const scanner = new ProjectScanner({ projectsDir: join(dataDir, "unused") });
  vi.spyOn(scanner, "listFileCatalogProjects").mockResolvedValue([project]);
  const reader = new CodexSessionReader({ sessionsDir: dataDir, projectPath });
  const headReads = vi.spyOn(reader, "getSessionListSummary");
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: new EventBus(),
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory: () => {
        throw new Error("Unexpected Claude reader");
      },
      codexSessionsDir: dataDir,
      codexReaderFactory: () => reader,
      getCatalogFamilies: () => ["codex"],
    }),
  });
  await collections.refresh();
  const reread = (await collections.read()).rows.find(
    (row) => row.sessionId === sessionId,
  );
  expect(reread?.title).toBe(long);
  expect(reread?.createdAt).toBe(createdAt);
  expect(reread?.sourceVersion).toBe(stale.sourceVersion);
  expect(headReads).toHaveBeenCalledTimes(1);

  // Once current, an unchanged file is still answered from its row.
  headReads.mockClear();
  await collections.refresh();
  expect(headReads).not.toHaveBeenCalled();
  expect(
    (await collections.read()).rows.find((row) => row.sessionId === sessionId)
      ?.title,
  ).toBe(long);
});

it("rebuilds on an ordinary read after a restart finds stored rows unreadable", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-reset-"));
  const projectPath = join(dataDir, "project");
  const rows: SessionCatalogRow[] = Array.from({ length: 3 }, (_, index) => ({
    ...catalogProjectIdentity(projectPath),
    catalogFamily: "claude",
    storeKey: "store",
    sessionId: `saved-${index}`,
    updatedAt: new Date().toISOString(),
    title: `Saved ${index}`,
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "provider", recordId: `saved-${index}` },
  }));
  const adapters = vi.fn(
    async (): Promise<NativeSessionCatalogAdapter[]> => [
      {
        catalogFamily: "claude",
        storeKey: "store",
        scan: async () => ({ sourceVersion: "v1", rows }),
      },
    ],
  );
  const writer = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: new EventBus(),
    adapters,
  });
  await writer.refresh();
  expect((await writer.read()).rows).toHaveLength(rows.length);
  await writer.dispose();
  adapters.mockClear();

  // The publishing process keeps its rows in memory, so the damage is met by
  // a restarted one, which ends the lineage. No session file changes after
  // this: only the restart's own discovery can rebuild.
  const database = openTestDiscoveryDatabase(dataDir);
  database.exec(
    "UPDATE session_catalog SET async_questions = '{ torn' WHERE native_id = 'saved-1'",
  );
  collections = new RetainedSessionCollections({
    dataDir,
    database,
    eventBus: new EventBus(),
    adapters,
  });
  expect(
    await collections.readPublishedProjectRows(toUrlProjectId(projectPath)),
  ).toEqual([]);
  const version = collections.getVersion();
  expect(version).toMatch(/:0$/);
  // Optional process enrichment cannot turn catalogue corruption into native
  // discovery. Advance the actual 300ms scheduling boundary without wall time.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await collections.readPublishedRows()).rows).toEqual([]);
    await vi.advanceTimersByTimeAsync(301);
    expect(adapters).not.toHaveBeenCalled();
    expect(collections.getVersion()).toBe(version);
  } finally {
    vi.useRealTimers();
  }
  // A normal consumer owns native reconstruction.
  expect((await collections.read()).rows).toEqual([]);

  await vi.waitFor(() => expect(adapters).toHaveBeenCalled(), {
    timeout: 3_000,
    interval: 20,
  });
  await collections.refresh();
  expect((await collections.read()).rows).toHaveLength(rows.length);
}, 20_000);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "retries a start that failed on the legacy catalog files",
  async () => {
    dataDir = await mkdtemp(join(tmpdir(), "retained-start-retry-"));
    const catalogDir = join(dataDir, "session-catalog");
    await mkdir(catalogDir, { recursive: true });
    const manifest = join(catalogDir, "manifest.json");
    await writeFile(manifest, "{}");
    await chmod(manifest, 0o000);
    collections = new RetainedSessionCollections({
      dataDir,
      database: openTestDiscoveryDatabase(dataDir),
      adapters: async () => [],
    });
    try {
      await expect(collections.read()).rejects.toThrow(/EACCES/);
      expect(await readdir(dataDir)).toContain("session-catalog");
    } finally {
      await chmod(manifest, 0o644);
    }
    // An unparseable manifest proves damage: a fresh lineage, folder gone.
    const result = await collections.read();
    expect(result.rows).toEqual([]);
    expect(result.catalog.catalogGeneration).toBe(0);
    expect(await readdir(dataDir)).not.toContain("session-catalog");
  },
);

it("keeps the last accepted rows on failure and stops publication after disposal", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-failure-"));
  const identity = catalogProjectIdentity(join(dataDir, "project"));
  const row: SessionCatalogRow = {
    ...identity,
    catalogFamily: "claude",
    storeKey: "store",
    sessionId: "saved",
    updatedAt: new Date().toISOString(),
    title: "Retained",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "provider", recordId: "saved" },
  };
  const adapters = vi.fn(
    async (): Promise<NativeSessionCatalogAdapter[]> => [
      {
        catalogFamily: "claude",
        storeKey: "store",
        scan: async () => ({ sourceVersion: "v1", rows: [row] }),
      },
    ],
  );
  const bus = new EventBus();
  const emitted = vi.spyOn(bus, "emit");
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    eventBus: bus,
    adapters,
  });
  expect((await collections.read()).catalog).toMatchObject({
    complete: false,
    refreshing: true,
  });
  await collections.refresh();
  const before = await collections.read();
  adapters.mockRejectedValueOnce(new Error("Provider unavailable"));
  await collections.refresh();
  const after = await collections.read();
  expect(after.rows).toEqual(before.rows);
  expect(after.catalog).toMatchObject({
    catalogGeneration: before.catalog.catalogGeneration,
    complete: true,
    refreshing: false,
    refreshError: "Provider unavailable",
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  adapters.mockImplementationOnce(async () => {
    entered();
    await blocked;
    return [];
  });
  const work = collections.refresh();
  await started;
  const disposal = collections.dispose();
  emitted.mockClear();
  unblock();
  await Promise.all([work, disposal]);
  expect(emitted).not.toHaveBeenCalled();
});

it.each([
  ["no native store exists", []],
  [
    "its native stores hold no session",
    [
      {
        catalogFamily: "claude",
        storeKey: "store",
        scan: async () => ({ sourceVersion: "v1", rows: [] }),
      },
    ],
  ],
] satisfies [string, NativeSessionCatalogAdapter[]][])(
  "reports a discovered catalog complete when %s",
  async (_name, discovered) => {
    dataDir = await mkdtemp(join(tmpdir(), "retained-empty-"));
    const adapters = vi.fn(async () => discovered);
    collections = new RetainedSessionCollections({
      dataDir,
      database: openTestDiscoveryDatabase(dataDir),
      adapters,
    });
    expect((await collections.read()).catalog.complete).toBe(false);
    await collections.refresh();
    expect(await collections.read()).toMatchObject({
      rows: [],
      catalog: { complete: true, refreshing: false },
    });
    // A later failed refresh keeps the established catalog and reports why.
    adapters.mockRejectedValueOnce(new Error("Provider unavailable"));
    collections.invalidate();
    await collections.refresh();
    expect((await collections.read()).catalog).toMatchObject({
      complete: true,
      refreshError: "Provider unavailable",
    });
  },
);
it("joins durable scoped children into retained global rows after SQL reopen while native refresh is blocked", async () => {
  dataDir = await realpath(
    await mkdtemp(join(tmpdir(), "retained-child-sql-")),
  );
  const nativeDir = join(dataDir, "native"),
    scopeA = join(nativeDir, "a"),
    scopeB = join(nativeDir, "b");
  await mkdir(scopeA, { recursive: true });
  await mkdir(scopeB, { recursive: true });
  const projectA = catalogProjectIdentity(join(dataDir, "project-a")),
    projectB = catalogProjectIdentity(join(dataDir, "project-b"));
  const now = new Date().toISOString();
  const parents = [
    {
      publicId: "public-a",
      native: nativeSessionRef(
        "claude",
        scopeA,
        parseNativeSessionId("same-parent"),
      ),
      project: projectA,
      title: "A child",
    },
    {
      publicId: "public-b",
      native: nativeSessionRef(
        "claude",
        scopeB,
        parseNativeSessionId("same-parent"),
      ),
      project: projectB,
      title: "B child",
    },
    {
      publicId: "public-empty",
      native: nativeSessionRef(
        "claude",
        scopeA,
        parseNativeSessionId("empty-parent"),
      ),
      project: projectA,
      title: undefined,
    },
    {
      publicId: "public-unknown",
      native: nativeSessionRef(
        "claude",
        scopeA,
        parseNativeSessionId("unknown-parent"),
      ),
      project: projectA,
      title: undefined,
    },
  ];
  let sql = new DiscoverySqliteService({
    dataDir,
    probeNetworkFilesystem: () => undefined,
  });
  let metadata = new SessionMetadataService({
    dataDir,
    database: sql.getDatabase(),
  });
  await metadata.initialize();
  const bus = new EventBus(),
    errors: unknown[] = [];
  let committed: () => void = () => {};
  const indexed = () =>
    new ProviderChildRelationshipService(
      sql.getDatabase(),
      metadata.relationships.serverId,
      (owner) => {
        bus.emit({
          type: "session-metadata-changed",
          sessionId: owner.sessionId,
          timestamp: new Date().toISOString(),
        });
        committed();
      },
      (e) => errors.push(e),
      () => metadata.relationships.index,
    );
  let index = indexed();
  const publish = async (
    parent: NativeSessionRef,
    publicId: string,
    title?: string,
  ) => {
    const done = new Promise<void>((resolve) => (committed = resolve));
    index.demand(
      parent,
      { sessionId: publicId },
      {
        observe: async () => ({
          version: title ?? "empty",
          state: "complete",
          children: title
            ? [
                {
                  native: nativeSessionRef(
                    "claude",
                    join(parent.storageScope, parent.id, "subagents"),
                    parseNativeSessionId("same-child"),
                  ),
                  summary: {
                    id: "same-child",
                    parentSessionId: parent.id,
                    title,
                    toolUseId: "call-" + publicId,
                    updatedAt: now,
                  } satisfies ProviderChildSessionSummary,
                },
              ]
            : [],
        }),
        isCurrent: async () => true,
      },
    );
    await done;
  };
  try {
    sql.getDatabase().transaction(() => {
      for (const p of parents) {
        metadata.identities.allocateWithinTransaction({
          sessionId: parseYaSessionId(p.publicId),
          provider: "claude",
          projectId: p.project.projectId,
          createdAt: now,
        });
        metadata.identities.bindWithinTransaction(
          parseYaSessionId(p.publicId),
          p.native,
        );
      }
    });
    for (const p of parents.slice(0, 3))
      await publish(p.native, p.publicId, p.title);
    const managed = metadata.creations.admit({
      requestId: "retained_managed_child_01",
      context: {
        owner: { kind: "superuser" },
        source: { kind: "request", provenance: { surface: "web" } },
      },
      request: {
        provider: "claude",
        projectId: projectA.projectId,
        projectPath: projectA.projectPath,
        message: "managed parent before native catalog publication",
        settings: {
          permissionMode: "default",
          requestedModel: null,
          thinking: null,
          effort: null,
          serviceTier: null,
        },
      },
    });
    const managedNative = nativeSessionRef(
      "claude",
      scopeA,
      parseNativeSessionId("managed-parent"),
    );
    const attempt = metadata.creations.beginDispatch(
      managed.attempt,
      managedNative,
    );
    metadata.creations.bindNative(attempt, managedNative);
    await publish(managedNative, managed.sessionId, "Managed child");
    await index.close();
    sql.close();
    await rm(nativeDir, { recursive: true });
    sql = new DiscoverySqliteService({
      dataDir,
      probeNetworkFilesystem: () => undefined,
    });
    metadata = new SessionMetadataService({
      dataDir,
      database: sql.getDatabase(),
    });
    await metadata.initialize();
    index = indexed();
    const rows: SessionCatalogRow[] = parents.map((p) => ({
      catalogFamily: "claude",
      storeKey: p.native.storageScope,
      nativeStorageScope: p.native.storageScope,
      sessionId: p.native.id,
      ...p.project,
      updatedAt: now,
      title: p.publicId,
      fidelity: "head",
      sourceVersion: "v1",
      location: { kind: "provider", recordId: p.native.id },
    }));
    rows.push({
      ...rows[0]!,
      storeKey: "unscoped-legacy",
      nativeStorageScope: undefined,
      title: "unscoped",
    });
    const adapters: NativeSessionCatalogAdapter[] = [
      ...new Set(rows.map((r) => r.storeKey)),
    ].map((storeKey) => ({
      catalogFamily: "claude",
      storeKey,
      scan: async () => ({
        sourceVersion: "v1",
        rows: rows.filter((r) => r.storeKey === storeKey),
      }),
    }));
    const seed = openTestCatalog(dataDir);
    await seed.initialize();
    const seeded = await seed.reconcile(adapters);
    seed.stop();
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    collections = new RetainedSessionCollections({
      dataDir,
      database: openTestDiscoveryDatabase(dataDir),
      eventBus: bus,
      adapters: async () => {
        entered();
        await blocked;
        return adapters;
      },
    });
    const refresh = collections.refresh();
    await started;
    const scanner = new ProjectScanner({
      projectsDir: join(dataDir, "missing-provider"),
    });
    const scan = vi.spyOn(scanner, "listProjects");
    const reader = vi.fn(() => {
      throw new Error(
        "Retained child projection must not acquire a provider reader",
      );
    });
    const demand = vi.spyOn(index, "demand");
    const routes = createGlobalSessionsRoutes({
      scanner,
      readerFactory: reader,
      retainedCollections: collections,
      sessionMetadataService: metadata,
      providerChildRelationships: index,
      eventBus: bus,
      supervisor: {
        getAllProcesses: () => [],
        getProcessForSession: (sessionId: string) =>
          sessionId === "public-a"
            ? {
                state: { type: "in-turn" },
                getPendingInputRequest: () => null,
                getProviderRetentionSnapshot: () => ({
                  retained: false,
                  reasons: [],
                  foregroundWaits: [{ id: "same-child", kind: "subagent" }],
                }),
              }
            : undefined,
      } as unknown as Supervisor,
    });
    const read = async (): Promise<GlobalSessionsResponse> =>
      (await routes.request("/?summaryMode=retained&knownGeneration=1")).json();
    const first = await read();
    const byId = new Map<string, GlobalSessionItem>(
      first.sessions.map((r) => [r.id, r]),
    );
    expect(byId.get("public-a")?.providerChildren).toMatchObject([
      {
        id: "same-child",
        parentSessionId: "public-a",
        title: "A child",
        status: "running",
      },
    ]);
    expect(byId.get("public-b")?.providerChildren).toMatchObject([
      { id: "same-child", parentSessionId: "public-b", title: "B child" },
    ]);
    // The status is overlaid on the one parent that is running, never stored.
    expect(byId.get("public-b")?.providerChildren?.[0]).not.toHaveProperty(
      "status",
    );
    expect(
      index.accepted(parents[0]!.native, "public-a")?.[0],
    ).not.toHaveProperty("status");
    expect(byId.get(managed.sessionId)?.providerChildren).toMatchObject([
      {
        id: "same-child",
        parentSessionId: managed.sessionId,
        title: "Managed child",
      },
    ]);
    expect(byId.get("public-empty")?.providerChildren).toEqual([]);
    expect(byId.get("public-unknown")).not.toHaveProperty("providerChildren");
    expect(byId.get("same-parent")).not.toHaveProperty("providerChildren");
    expect(first.catalog).toMatchObject({
      catalogEpoch: seeded.snapshot.catalogEpoch,
      catalogGeneration: 1,
      refreshing: true,
    });
    expect(demand).not.toHaveBeenCalled();
    for (const p of parents) expect(index.hasSource(p.native)).toBe(false);
    demand.mockRestore();
    await publish(parents[0]!.native, "public-a", "A updated child");
    const next = await read();
    expect(
      next.sessions.find((r) => r.id === "public-a")?.providerChildren?.[0]
        ?.title,
    ).toBe("A updated child");
    expect(next.catalog?.catalogGeneration).toBe(
      first.catalog?.catalogGeneration,
    );
    expect(next).not.toHaveProperty("unchanged");
    const accepted = vi.spyOn(index, "acceptedMany");
    const page: GlobalSessionsResponse = await (
      await routes.request("/?summaryMode=retained&limit=1&q=public-a")
    ).json();
    expect(page.sessions.map((s) => s.id)).toEqual(["public-a"]);
    expect(accepted).toHaveBeenCalledExactlyOnceWith([
      { native: parents[0]!.native, sessionId: "public-a" },
    ]);
    accepted.mockClear();
    const filtered: GlobalSessionsResponse = await (
      await routes.request(
        `/?summaryMode=retained&project=${projectA.projectId}`,
      )
    ).json();
    expect(filtered.sessions.some((r) => r.id === "public-b")).toBe(false);
    expect(
      accepted.mock.calls
        .flatMap(([parents]) => parents)
        .some(({ native }) => native.storageScope === scopeB),
    ).toBe(false);
    expect(scan).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    unblock();
    await refresh;
  } finally {
    unblock();
    await collections?.dispose();
    await index.close();
    sql.close();
  }
});

it("keeps complete previous input for unmarked legacy adapter factories", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-legacy-factory-"));
  const row = (id: string): SessionCatalogRow => ({
    catalogFamily: "claude",
    storeKey: dataDir,
    sessionId: id,
    ...catalogProjectIdentity("/project"),
    updatedAt: "2026-11-10T00:00:00Z",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "file", path: join(dataDir, `${id}.jsonl`) },
  });
  const seed = openTestCatalog(dataDir);
  await seed.initialize();
  const adapter = (rows: readonly Readonly<SessionCatalogRow>[]) => ({
    catalogFamily: "claude" as const,
    storeKey: dataDir,
    scan: async () => ({ sourceVersion: "fixture", rows }),
  });
  await seed.reconcile([adapter([row("a"), row("b")])]);
  seed.stop();
  const factory = vi.fn(
    async (rows: readonly Readonly<SessionCatalogRow>[]) => [adapter(rows)],
  );
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: factory,
  });
  await collections.refresh();
  factory.mockClear();
  collections.invalidate(join(dataDir, "a.jsonl"));
  await collections.refresh();
  expect(factory.mock.calls[0]![0].map((row) => row.sessionId)).toEqual([
    "a",
    "b",
  ]);
  expect((await collections.read()).rows).toHaveLength(2);
});

it("discovers pre-existing provider sessions on a fresh install when external discovery is enabled", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-fresh-install-"));
  const projectPath = join(dataDir, "workspace");
  const claudeProjectsDir = join(dataDir, "claude-projects");
  const claudeStoreDir = join(
    claudeProjectsDir,
    projectPath.replaceAll("/", "-").replaceAll("\\", "-"),
  );
  const codexSessionsDir = join(dataDir, "codex-sessions");
  const codexBucketDir = join(codexSessionsDir, "2026", "12", "28");
  await mkdir(projectPath, { recursive: true });
  await mkdir(claudeStoreDir, { recursive: true });
  await mkdir(codexBucketDir, { recursive: true });

  const now = new Date().toISOString();
  const claudeId = "11111111-1111-4111-8111-111111111111";
  await writeFile(
    join(claudeStoreDir, `${claudeId}.jsonl`),
    `${[
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: claudeId,
        cwd: projectPath,
        timestamp: now,
        message: { role: "user", content: "Existing Claude session" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: claudeId,
        cwd: projectPath,
        timestamp: now,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Reply" }],
        },
      }),
    ].join("\n")}\n`,
  );

  const codexId = "019b6588-0000-7000-8000-000000000001";
  await writeFile(
    join(codexBucketDir, `rollout-2026-12-28T10-00-00-${codexId}.jsonl`),
    `${[
      JSON.stringify({
        timestamp: now,
        type: "session_meta",
        payload: {
          id: codexId,
          timestamp: now,
          cwd: projectPath,
          originator: "codex_cli_rs",
          cli_version: "0.1.0",
        },
      }),
      JSON.stringify({
        timestamp: now,
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Existing Codex session",
        },
      }),
    ].join("\n")}\n`,
  );

  const installDataDir = join(dataDir, "ya-data");
  const firstStart = new InstallService({
    dataDir: installDataDir,
    discoverExternalSessions: true,
  });
  await firstStart.initialize();
  await firstStart.completeCatalogMetadataMigration([]);
  // What 0.16.0 left on disk: migrated, with no family recorded.
  expect(
    JSON.parse(await readFile(join(installDataDir, "install.json"), "utf8")),
  ).toMatchObject({
    catalogFamilies: [],
    catalogMetadataMigrationComplete: true,
  });
  const install = new InstallService({
    dataDir: installDataDir,
    discoverExternalSessions: true,
  });
  await install.initialize();

  // A native store in a project no file-backed provider has used.
  const piSessionsDir = join(dataDir, "pi-sessions");
  const piProjectPath = join(dataDir, "pi-workspace");
  const piId = "22222222-2222-4222-8222-222222222222";
  await mkdir(join(piSessionsDir, "flattened"), { recursive: true });
  await mkdir(piProjectPath);
  await writeFile(
    join(piSessionsDir, "flattened", `2026-12-28T10-00-00-000Z_${piId}.jsonl`),
    `${JSON.stringify({ type: "session", id: piId, cwd: piProjectPath })}\n`,
  );

  const nativeOptions = {
    grokSessionsDir: join(dataDir, "absent-grok"),
    piSessionsDir,
    antigravitySessionsDir: join(dataDir, "absent-antigravity"),
    copilotSessionsDir: join(dataDir, "absent-copilot"),
    openCodeStorageDir: join(dataDir, "absent-opencode-storage"),
    openCodeDatabasePath: join(dataDir, "absent-opencode", "opencode.db"),
  };
  const scanner = new ProjectScanner({
    projectsDir: claudeProjectsDir,
    codexSessionsDir,
    catalogProjects: {
      read: (refresh) => collections!.readProjects(refresh),
      peek: () => collections!.peekProjects(),
    },
  });
  const makeCollections = (
    subDir: string,
    getCatalogFamilies: () => readonly ProviderCatalogFamily[],
  ) =>
    new RetainedSessionCollections({
      dataDir: subDir,
      database: openTestDiscoveryDatabase(subDir),
      eventBus: new EventBus(),
      projectStores: () =>
        nativeCatalogAdapters(getCatalogFamilies(), nativeOptions),
      adapters: createCollectionCatalogAdapters({
        scanner,
        readerFactory: (project) =>
          new ClaudeSessionReader({ sessionDir: project.sessionDir }),
        codexSessionsDir,
        codexReaderFactory: (path) =>
          new CodexSessionReader({
            sessionsDir: codexSessionsDir,
            projectPath: path,
          }),
        ...nativeOptions,
        getCatalogFamilies,
      }),
    });

  const autoDir = join(dataDir, "catalog-auto");
  await mkdir(autoDir, { recursive: true });
  collections = makeCollections(autoDir, () => install.getCatalogFamilies());
  await collections.refresh();

  const routes = createGlobalSessionsRoutes({
    scanner,
    readerFactory: (project) =>
      new ClaudeSessionReader({ sessionDir: project.sessionDir }),
    retainedCollections: collections,
  });
  const list: GlobalSessionsResponse = await (
    await routes.request("/?summaryMode=retained")
  ).json();
  expect(list.catalog?.complete).toBe(true);
  expect(new Set(list.sessions.map((session) => session.provider))).toEqual(
    new Set(["claude", "codex", "pi"]),
  );
  expect(new Set(list.sessions.map((session) => session.id))).toEqual(
    new Set([claudeId, codexId, piId]),
  );
  await scanner.refreshRetainedProjects();
  const listed = await scanner.readRetainedProjects();
  expect(listed.complete).toBe(true);
  expect(
    new Map(
      listed.projects.map((project) => [
        project.path,
        project.sessionCountsByProvider,
      ]),
    ),
  ).toEqual(
    new Map([
      [projectPath, { claude: 1, codex: 1 }],
      [piProjectPath, expect.objectContaining({ pi: 1 })],
    ]),
  );

  // Disabling external session discovery keeps the fresh install restricted to
  // recorded families until a provider is used in YA.
  const restrictedInstall = new InstallService({
    dataDir: installDataDir,
    discoverExternalSessions: false,
  });
  await restrictedInstall.initialize();
  const restrictedDir = join(dataDir, "catalog-restricted");
  await mkdir(restrictedDir, { recursive: true });
  const restrictedCollections = makeCollections(restrictedDir, () =>
    restrictedInstall.getCatalogFamilies(),
  );
  try {
    await restrictedCollections.refresh();
    expect((await restrictedCollections.read()).rows).toEqual([]);
  } finally {
    await restrictedCollections.dispose();
    await scanner.dispose();
  }
});

it("lists healthy sessions beside a store it cannot read, and keeps that store's own", async () => {
  dataDir = await realpath(await mkdtemp(join(tmpdir(), "retained-partial-")));
  const projectPath = join(dataDir, "workspace");
  const claudeProjectsDir = join(dataDir, "claude");
  const claudeStoreDir = join(
    claudeProjectsDir,
    projectPath.replaceAll(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(projectPath);
  await mkdir(claudeStoreDir, { recursive: true });
  const claudeFile = (sessionId: string) =>
    join(claudeStoreDir, `${sessionId}.jsonl`);
  const writeClaude = (sessionId: string) =>
    writeFile(
      claudeFile(sessionId),
      `${JSON.stringify({
        type: "user",
        uuid: sessionId,
        sessionId,
        cwd: projectPath,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: `Session ${sessionId}` },
      })}\n`,
    );
  const [first, second, third] = ["1", "2", "3"].map(
    (digit) => `${digit.repeat(8)}-1111-4111-8111-111111111111`,
  ) as [string, string, string];
  const agyId = "44444444-1111-4111-8111-111111111111";
  const agyStore = join(dataDir, "antigravity-cli");
  const antigravitySessionsDir = join(agyStore, "conversations");
  const repair = async () => {
    await writeAntigravitySummaries(agyStore, [
      { id: agyId, cwd: projectPath },
    ]);
    await writeFile(join(antigravitySessionsDir, `${agyId}.db`), "opaque");
  };
  const corrupt = async () => {
    await closeAntigravitySummaryReaders();
    await writeFile(
      join(agyStore, "conversation_summaries.db"),
      "not a database".repeat(100),
    );
  };
  await writeClaude(first);
  await repair();
  await corrupt();

  const scanner = new ProjectScanner({
    projectsDir: claudeProjectsDir,
    enableCodex: false,
    cacheTtlMs: 0,
  });
  const families = (): ProviderCatalogFamily[] => ["claude", "antigravity"];
  collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    projectStores: () =>
      nativeCatalogAdapters(families(), { antigravitySessionsDir }),
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory: (project) =>
        new ClaudeSessionReader({ sessionDir: project.sessionDir }),
      antigravitySessionsDir,
      getCatalogFamilies: families,
    }),
  });
  const listed = async () => {
    const response = await createGlobalSessionsRoutes({
      scanner,
      readerFactory: () => {
        throw new Error("a retained read entered provider history");
      },
      retainedCollections: collections,
    }).request("/?summaryMode=retained");
    const body: GlobalSessionsResponse = await response.json();
    return {
      ids: body.sessions
        .map((session) => session.id)
        .sort((left, right) => left.localeCompare(right)),
      error: body.catalog?.refreshError,
    };
  };
  const failed = expect.stringMatching(/^antigravity: ./);
  const scans = vi.spyOn(AntigravitySessionCatalogAdapter.prototype, "scan");
  try {
    // A fresh install whose optional store has never been readable.
    await collections.refresh();
    expect(await listed()).toEqual({ ids: [first], error: failed });
    expect(await collections.readProjects()).toMatchObject({
      complete: false,
      verified: false,
    });

    await repair();
    await collections.refresh();
    expect(await listed()).toEqual({ ids: [first, agyId], error: undefined });
    expect(await collections.readProjects()).toMatchObject({
      complete: true,
      verified: true,
    });

    // An upgrade: that store was listed before, and a full pass now fails it.
    await corrupt();
    await writeClaude(second);
    collections.invalidate();
    await collections.refresh();
    expect(await listed()).toEqual({
      ids: [first, second, agyId],
      error: failed,
    });
    expect((await collections.readProjects()).verified).toBe(false);

    // Its backoff holds back neither healthy changes nor reads of its own.
    scans.mockClear();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await writeClaude(third);
    collections.invalidate(claudeFile(third));
    collections.invalidate(join(antigravitySessionsDir, `${agyId}.db`));
    await vi.waitFor(
      async () =>
        expect(await listed()).toEqual({
          ids: [first, second, third, agyId],
          error: failed,
        }),
      { timeout: 5_000 },
    );
    expect(scans).not.toHaveBeenCalled();

    // Once that passes, an ordinary read asks for the store again.
    await repair();
    now.mockReturnValue(Date.now() + 60_000);
    await vi.waitFor(
      async () =>
        expect(await listed()).toEqual({
          ids: [first, second, third, agyId],
          error: undefined,
        }),
      { timeout: 5_000 },
    );
    expect(scans).toHaveBeenCalledTimes(1);
  } finally {
    await closeAntigravitySummaryReaders();
    await scanner.dispose();
  }
});

it("publishes healthy native-store updates in a scoped batch when a changed file store fails", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "retained-scoped-isolation-"));
  const projectPath = join(dataDir, "workspace");
  const claudeProjectsDir = join(dataDir, "claude-projects");
  const claudeStoreDir = join(
    claudeProjectsDir,
    projectPath.replaceAll("/", "-").replaceAll("\\", "-"),
  );
  const piSessionsDir = join(dataDir, "pi-sessions");
  const piProjectDir = join(piSessionsDir, "--workspace--");
  await mkdir(projectPath, { recursive: true });
  await mkdir(claudeStoreDir, { recursive: true });
  await mkdir(piProjectDir, { recursive: true });

  const now = new Date().toISOString();
  const claudeId = "33333333-3333-4333-8333-333333333333";
  const claudeFile = join(claudeStoreDir, `${claudeId}.jsonl`);
  await writeFile(
    claudeFile,
    `${JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: claudeId,
      cwd: projectPath,
      timestamp: now,
      message: { role: "user", content: "Healthy Claude before failure" },
    })}\n`,
  );

  const piId = "pi-session-1";
  const piFile = join(piProjectDir, `2026-12-28T10-00-00-000Z_${piId}.jsonl`);
  await writeFile(
    piFile,
    `${JSON.stringify({
      type: "session",
      id: piId,
      timestamp: "2026-12-28T10:00:00.000Z",
      cwd: projectPath,
    })}\n`,
  );

  const scanner = new ProjectScanner({ projectsDir: claudeProjectsDir });
  const catalogDir = join(dataDir, "catalog");
  await mkdir(catalogDir, { recursive: true });
  try {
    collections = new RetainedSessionCollections({
      dataDir: catalogDir,
      database: openTestDiscoveryDatabase(catalogDir),
      eventBus: new EventBus(),
      adapters: createCollectionCatalogAdapters({
        scanner,
        readerFactory: (project) =>
          new ClaudeSessionReader({
            sessionDir: project.sessionDir,
          }),
        piSessionsDir,
        getCatalogFamilies: () => ["claude", "pi"],
      }),
    });
    await collections.refresh();
    expect(
      new Set((await collections.read()).rows.map((row) => row.sessionId)),
    ).toEqual(new Set([claudeId, piId]));

    // Trigger a mixed scoped batch: Claude file reread fails with EACCES while
    // a new Pi session arrives in the same batch.
    await chmod(claudeFile, 0o000);
    const piId2 = "pi-session-2";
    const piFile2 = join(
      piProjectDir,
      `2026-12-28T10-05-00-000Z_${piId2}.jsonl`,
    );
    await writeFile(
      piFile2,
      `${JSON.stringify({
        type: "session",
        id: piId2,
        timestamp: "2026-12-28T10:05:00.000Z",
        cwd: projectPath,
      })}\n`,
    );
    collections.invalidate(claudeFile);
    collections.invalidate(piFile2);
    await collections.refresh();

    const snapshot = await collections.read();
    expect(new Set(snapshot.rows.map((row) => row.sessionId))).toEqual(
      new Set([claudeId, piId, piId2]),
    );
    expect(snapshot.catalog.refreshError).toContain("claude:");
  } finally {
    await chmod(claudeFile, 0o644).catch(() => {});
    await scanner.dispose();
  }
});
