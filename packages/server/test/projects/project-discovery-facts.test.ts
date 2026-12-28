import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { CodexSessionScanner } from "../../src/projects/codex-scanner.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import { ProjectWorktreeLinks } from "../../src/projects/project-worktree-links.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { codexSharedScanCache } from "../../src/sessions/codex-shared-scan-cache.js";
import { createCollectionCatalogAdapters } from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";

const id = "11111111-2222-4333-8444-555555555555";
/** Whole seconds: `utimes` passes a double, which can lose a millisecond. */
function secondsFromNow(seconds: number): Date {
  return new Date((Math.ceil(Date.now() / 1000) + seconds) * 1000);
}
let root: string;
let scanner: ProjectScanner;
let collections: RetainedSessionCollections;
let unblock = () => {};
afterEach(async () => {
  unblock();
  await collections?.dispose();
  await scanner?.dispose();
  vi.restoreAllMocks();
  closeTestDiscoveryDatabases();
  if (root) await rm(root, { recursive: true, force: true });
});
/** With `inWorktree` every session runs in a linked worktree of `main`. */
async function setup({ inWorktree = false } = {}) {
  root = await realpath(await mkdtemp(join(tmpdir(), "project-facts-")));
  const main = join(root, "main");
  const projectsDir = join(root, "claude"),
    codexRoot = join(root, "codex"),
    path = join(root, "project");
  const claudeDir = join(projectsDir, claudeCwdProjectDirectory(path));
  await Promise.all([
    mkdir(claudeDir, { recursive: true }),
    mkdir(codexRoot),
    inWorktree
      ? createRepository(main).then(() => addWorktree(main, path, "feature"))
      : mkdir(path),
  ]);
  const claudeFile = join(claudeDir, `${id}.jsonl`);
  await writeFile(
    claudeFile,
    JSON.stringify({
      type: "user",
      uuid: id,
      cwd: path,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: "hello" },
    }) + "\n",
  );
  const codexFile = join(codexRoot, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  await writeFile(
    codexFile,
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-01-01T00:00:00.000Z",
      payload: { id, cwd: path, timestamp: "2026-01-01T00:00:00.000Z" },
    }) + "\n",
  );
  const bus = new EventBus(),
    database = openTestDiscoveryDatabase(join(root, "data"));
  const codexScanner = new CodexSessionScanner({ sessionsDir: codexRoot });
  let epoch: number | null = 1;
  scanner = new ProjectScanner({
    projectsDir,
    codexSessionsDir: codexRoot,
    codexScanner,
    eventBus: bus,
    projectFactsDatabase: database,
    worktreeLinks: inWorktree ? new ProjectWorktreeLinks(database) : undefined,
    getProviderObservationEpoch: () => epoch,
    cacheTtlMs: 0,
    catalogProjects: {
      invalidate: () => collections.invalidate(),
      read: (refresh) => collections.readProjects(refresh),
      peek: () => collections.peekProjects(),
      peekProject: (projectId) => collections.peekProject(projectId),
    },
  });
  collections = new RetainedSessionCollections({
    dataDir: join(root, "data"),
    database,
    eventBus: bus,
    adapters: createCollectionCatalogAdapters({
      scanner,
      codexScanner,
      codexSessionsDir: codexRoot,
      readerFactory: (project) => {
        const reader = new ClaudeSessionReader({
          sessionDir: project.sessionDir,
        });
        return reader;
      },
      codexReaderFactory: (projectPath) => {
        const reader = new CodexSessionReader({
          sessionsDir: codexRoot,
          projectPath,
        });
        return reader;
      },
      getCatalogFamilies: () => ["claude", "codex"],
    }),
  });
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  const rebuild = async () => {
    const full = new ProjectScanner({
      projectsDir,
      codexSessionsDir: codexRoot,
      cacheTtlMs: 0,
    });
    try {
      return JSON.parse(
        JSON.stringify(await full.getProject(encodeProjectId(path))),
      );
    } finally {
      await full.dispose();
    }
  };
  const event = (
    provider: "claude" | "codex",
    file: string,
    changeType: FileChangeEvent["changeType"] = "modify",
  ) =>
    bus.emit({
      type: "file-change",
      provider,
      path: file,
      relativePath: file,
      changeType,
      fileType: "session",
      timestamp: new Date().toISOString(),
    });
  return {
    main,
    path,
    claudeFile,
    claudeDir,
    codexFile,
    codexRoot,
    projectsDir,
    bus,
    database,
    codexScanner,
    rebuild,
    event,
    observationEpoch: (value: number | null) => {
      epoch = value;
    },
  };
}
it("shares accepted project facts across point/list reads; both providers' appends match full discovery without regrouping", async () => {
  const world = await setup();
  const group = vi.spyOn(world.codexScanner, "listProjects");
  const dirs = vi.spyOn(
    scanner as unknown as {
      getProjectDirInfo: (path: string) => Promise<unknown>;
    },
    "getProjectDirInfo",
  );
  const inventory = vi.spyOn(scanner, "listFileCatalogProjects");
  for (const [provider, file] of [
    ["claude", world.claudeFile],
    ["codex", world.codexFile],
  ] as const) {
    await appendFile(
      file,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: { type: "user_message", message: "append" },
      }) + "\n",
    );
    const time = secondsFromNow(2);
    await utimes(file, time, time);
    world.event(provider, file);
    const actual = JSON.parse(
      JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
    );
    expect(actual).toEqual(await world.rebuild());
    await collections.refresh();
    expect(
      (await scanner.readRetainedProjects()).projects.find(
        (p) => p.id === actual.id,
      )?.lastActivity,
    ).toBe(actual.lastActivity);
  }
  expect(group).not.toHaveBeenCalled();
  expect(dirs).not.toHaveBeenCalled();
  expect(inventory).not.toHaveBeenCalled();
});
it.each(["claude", "codex"] as const)(
  "a %s append in a worktree updates and announces the main project without discovery",
  async (provider) => {
    const world = await setup({ inWorktree: true });
    const mainId = encodeProjectId(world.main);
    const group = vi.spyOn(world.codexScanner, "listProjects");
    const inventory = vi.spyOn(scanner, "listFileCatalogProjects");
    const announced: string[] = [];
    world.bus.subscribe((event) => {
      if (event.type === "projects-changed")
        announced.push(...event.projectIds);
    });
    const file = provider === "claude" ? world.claudeFile : world.codexFile;
    await appendFile(file, "\n");
    const time = secondsFromNow(10);
    await utimes(file, time, time);
    // Claude activity is read from the transcript folder.
    if (provider === "claude") await utimes(world.claudeDir, time, time);
    world.event(provider, file);
    await scanner.getProject(mainId);
    await collections.refresh();
    const updated = {
      id: mainId,
      path: world.main,
      lastActivity: time.toISOString(),
      sessionCountsByProvider: { claude: 1, codex: 1 },
    };
    expect(await scanner.getProject(mainId)).toMatchObject(updated);
    expect((await scanner.readRetainedProjects()).projects).toEqual([
      expect.objectContaining(updated),
    ]);
    expect(new Set(announced)).toEqual(new Set([mainId]));
    expect(group).not.toHaveBeenCalled();
    expect(inventory).not.toHaveBeenCalled();
  },
);
it("structural changes re-enter discovery and preserve exact native counts/provider precedence", async () => {
  const world = await setup();
  await rm(world.claudeFile);
  world.event("claude", world.claudeFile, "delete");
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  expect(
    JSON.parse(
      JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
    ),
  ).toEqual(await world.rebuild());
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))?.provider,
  ).toBe("codex");
  await writeFile(
    world.claudeFile,
    JSON.stringify({
      type: "user",
      uuid: id,
      cwd: world.path,
      message: { role: "user", content: "new" },
    }) + "\n",
  );
  world.event("claude", world.claudeFile, "create");
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  expect(
    JSON.parse(
      JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
    ),
  ).toEqual(await world.rebuild());
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))
      ?.sessionCountsByProvider,
  ).toEqual({ claude: 1, codex: 1 });
});

it("disposal drains an observed batch and prevents a late SQL publication", async () => {
  const world = await setup();
  const facts = (
    scanner as unknown as {
      projectFacts: { append: (event: FileChangeEvent) => Promise<unknown> };
    }
  ).projectFacts;
  const original = facts.append.bind(facts);
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  vi.spyOn(facts, "append").mockImplementation(async (event) => {
    const observation = await original(event);
    entered();
    await gate;
    return observation;
  });
  const before = world.database.prepare(
    "SELECT payload FROM project_discovery_facts",
  );
  const payload = before.get<{ payload: string }>()!.payload;
  before.finalize();
  const changes: string[] = [];
  world.bus.subscribe((event) => {
    if (event.type === "projects-changed") changes.push(...event.projectIds);
  });
  await appendFile(world.codexFile, "\n");
  const time = secondsFromNow(2);
  await utimes(world.codexFile, time, time);
  world.event("codex", world.codexFile);
  await started;
  let settled = false;
  const disposal = scanner.dispose().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  unblock();
  await disposal;
  expect(changes).toEqual([]);
  const after = world.database.prepare(
    "SELECT payload FROM project_discovery_facts",
  );
  expect(after.get<{ payload: string }>()!.payload).toBe(payload);
  after.finalize();
});
it("SQL restores retained identity but cannot certify an unchanged complete read before native startup reconciliation", async () => {
  const world = await setup();
  await collections.dispose();
  await scanner.dispose();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const baseline = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let epoch: number | null = null;
  const earlyCodexReader = new CodexSessionScanner({
    sessionsDir: world.codexRoot,
  });
  scanner = new ProjectScanner({
    codexScanner: earlyCodexReader,
    projectsDir: world.projectsDir,
    codexSessionsDir: world.codexRoot,
    projectFactsDatabase: world.database,
    waitForProjectWatchStartup: () => {
      entered();
      return baseline;
    },
    getProviderObservationEpoch: () => epoch,
  });
  const refreshing = scanner.refreshRetainedProjects();
  await started;
  const retained = await scanner.readRetainedProjects();
  expect(
    retained.projects.find((project) => project.path === world.path)
      ?.sessionCount,
  ).toBe(2);
  const secondId = "21111111-2222-4333-8444-555555555555";
  await writeFile(
    join(world.claudeDir, `${secondId}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: secondId,
      cwd: world.path,
      message: { role: "user", content: "new while stopped" },
    }) + "\n",
  );
  expect(await earlyCodexReader.listProjects()).toHaveLength(1);
  await rm(world.codexFile);
  epoch = 1;
  unblock();
  await refreshing;
  const actual = await scanner.getProject(encodeProjectId(world.path));
  expect(actual?.sessionCountsByProvider).toEqual({ claude: 2 });
  expect(JSON.parse(JSON.stringify(actual))).toEqual(await world.rebuild());
});

it("point reads apply current ownership and hidden metadata without waiting for native rediscovery", async () => {
  const world = await setup();
  const metadata = new ProjectMetadataService({
    dataDir: join(root, "metadata"),
  });
  await metadata.initialize();
  await metadata.addProject(encodeProjectId(world.path), world.path, "owner-a");
  scanner.setProjectMetadataService(metadata);
  await scanner.refreshRetainedProjects();
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))?.ownerUsername,
  ).toBe("owner-a");
  await metadata.addProject(encodeProjectId(world.path), world.path, "owner-b");
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))?.ownerUsername,
  ).toBe("owner-b");
  await metadata.hideProject(encodeProjectId(world.path), world.path);
  expect(await scanner.getProject(encodeProjectId(world.path))).toBeNull();
  expect(
    (await scanner.readRetainedProjects()).projects.some(
      (project) => project.path === world.path,
    ),
  ).toBe(false);
});

it("retained consumers do not schedule a delayed full discovery after an accepted append", async () => {
  const world = await setup();
  const group = vi.spyOn(world.codexScanner, "listProjects");
  const discovery = vi.spyOn(scanner, "listFileCatalogProjects");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await appendFile(world.codexFile, "\n");
    world.event("codex", world.codexFile);
    await scanner.getProject(encodeProjectId(world.path));
    await collections.refresh();
    await scanner.readRetainedProjects();
    await vi.advanceTimersByTimeAsync(350);
    expect(group).not.toHaveBeenCalled();
    expect(discovery).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("a running Codex subagent's writes do not revoke accepted inventory, while a new session still does", async () => {
  const world = await setup();
  await scanner.getProject(encodeProjectId(world.path));
  const revoked = vi.spyOn(scanner, "invalidateCache");
  const rollout = async (name: string, payload: Record<string, unknown>) => {
    const file = join(
      world.codexRoot,
      `rollout-2026-01-02T00-00-00-${name}.jsonl`,
    );
    await writeFile(
      file,
      `${JSON.stringify({
        type: "session_meta",
        timestamp: "2026-01-02T00:00:00.000Z",
        payload: { cwd: world.path, ...payload },
      })}\n`,
    );
    world.event("codex", file);
    await scanner.getProject(encodeProjectId(world.path));
  };

  await rollout("11111111-1111-4111-8111-111111111111", {
    id: "11111111-1111-4111-8111-111111111111",
    source: { subagent: { thread_spawn: { parent_thread_id: id, depth: 1 } } },
  });
  expect(revoked).not.toHaveBeenCalled();

  await rollout("22222222-2222-4222-8222-222222222222", {
    id: "22222222-2222-4222-8222-222222222222",
  });
  expect(revoked).toHaveBeenCalled();
});

it("a running subagent's writes stay on the scoped catalog path", async () => {
  const world = await setup();
  const inventory = vi.spyOn(scanner, "listFileCatalogProjects");
  const write = async (
    provider: "claude" | "codex",
    file: string,
    data: string | Buffer,
    changeType?: FileChangeEvent["changeType"],
  ) => {
    await writeFile(file, data);
    world.event(provider, file, changeType);
    // Both ways into the catalog: its own event and the project facts'.
    await scanner.getProject(encodeProjectId(world.path));
    await collections.refresh();
  };
  const child = "33333333-3333-4333-8333-333333333333";
  const rollout = join(
    world.codexRoot,
    `rollout-2026-01-02T00-00-00-${child}.jsonl`,
  );
  const spawned = `${JSON.stringify({
    type: "session_meta",
    timestamp: "2026-01-02T00:00:00.000Z",
    payload: {
      id: child,
      cwd: world.path,
      source: {
        subagent: { thread_spawn: { parent_thread_id: id, depth: 1 } },
      },
    },
  })}\n`;
  await write("codex", rollout, spawned, "create");
  await write("codex", rollout, `${spawned}\n`);

  // A workflow's journal is below its session, beside the subagents' files.
  const nested = join(world.claudeDir, id, "subagents", "workflows", "wf_1");
  await mkdir(nested, { recursive: true });
  await write("claude", join(nested, "journal.jsonl"), "{}\n");
  expect(inventory).not.toHaveBeenCalled();
  expect((await collections.read()).rows.map((row) => row.sessionId)).toEqual([
    id,
    id,
  ]);

  // Codex compresses a cold rollout in place: the plain file goes, and one
  // with the same header arrives.
  const { zstdCompressSync } = zlib as {
    zstdCompressSync?: (data: Buffer) => Buffer;
  };
  if (zstdCompressSync) {
    await rm(rollout);
    await write(
      "codex",
      `${rollout}.zst`,
      zstdCompressSync(Buffer.from(spawned)),
      "create",
    );
    world.event("codex", rollout, "delete");
    await collections.refresh();
    expect(inventory).not.toHaveBeenCalled();
  }

  // An unreadable header proves nothing about the file.
  const unknown = "44444444-4444-4444-8444-444444444444";
  await write(
    "codex",
    join(world.codexRoot, `rollout-2026-01-03T00-00-00-${unknown}.jsonl`),
    "not a header\n",
    "create",
  );
  expect(inventory).toHaveBeenCalled();
});

it("an append under another Windows spelling of the folder keeps accepted inventory; another folder revokes it", async () => {
  const world = await setup();
  let index = 0;
  const rollout = async (cwd: string) => {
    const thread = `5555555${index}-5555-4555-8555-555555555555`;
    const file = join(
      world.codexRoot,
      `rollout-2026-01-02T00-00-0${index++}-${thread}.jsonl`,
    );
    const rewrite = (folder: string) =>
      writeFile(
        file,
        `${JSON.stringify({
          type: "session_meta",
          timestamp: "2026-01-02T00:00:00.000Z",
          payload: { id: thread, cwd: folder },
        })}\n`,
      );
    await rewrite(cwd);
    world.event("codex", file, "create");
    return { file, rewrite };
  };
  // Windows spellings name one folder on any host; POSIX ones never do.
  const elected = "C:/Fixture/Documents/app";
  await rollout(elected);
  await rollout(elected);
  const variant = await rollout("c:\\Fixture\\documents\\app");
  const posix = await rollout("/fixture/Documents/app");
  codexSharedScanCache.delete(world.codexRoot);
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  const revoked = vi.spyOn(scanner, "invalidateCache");

  await appendFile(variant.file, "\n");
  const time = secondsFromNow(10);
  await utimes(variant.file, time, time);
  world.event("codex", variant.file);
  expect(await scanner.getProject(encodeProjectId(elected))).toMatchObject({
    path: elected,
    sessionCount: 3,
    lastActivity: time.toISOString(),
  });
  expect(revoked).not.toHaveBeenCalled();

  await posix.rewrite("/fixture/documents/app");
  world.event("codex", posix.file);
  await scanner.getProject(encodeProjectId(elected));
  expect(revoked).toHaveBeenCalledTimes(1);
});

it("malformed derived retention rebuilds from native files instead of poisoning initialization", async () => {
  const world = await setup();
  await collections.dispose();
  await scanner.dispose();
  world.database.exec("UPDATE project_discovery_facts SET payload='not JSON'");
  scanner = new ProjectScanner({
    projectsDir: world.projectsDir,
    codexSessionsDir: world.codexRoot,
    projectFactsDatabase: world.database,
  });
  expect((await scanner.readRetainedProjects()).complete).toBe(false);
  expect(
    JSON.parse(
      JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
    ),
  ).toEqual(await world.rebuild());
});

it("watcher gaps revoke accepted inventory and a new epoch cannot certify the previous enumeration", async () => {
  const world = await setup();
  const group = vi.spyOn(world.codexScanner, "listProjects");
  world.observationEpoch(null);
  const secondId = "31111111-2222-4333-8444-555555555555";
  await writeFile(
    join(world.claudeDir, `${secondId}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: secondId,
      cwd: world.path,
      message: { role: "user", content: "created during observer gap" },
    }) + "\n",
  );
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))
      ?.sessionCountsByProvider,
  ).toEqual({ claude: 2, codex: 1 });
  expect(group).toHaveBeenCalled();
  world.observationEpoch(2);
  await scanner.getProject(encodeProjectId(world.path));
  group.mockClear();
  await scanner.getProject(encodeProjectId(world.path));
  expect(group).not.toHaveBeenCalled();
});

it("unwatched nonempty roots retain the complete-read TTL fallback", async () => {
  const world = await setup();
  world.observationEpoch(null);
  await scanner.getProject(encodeProjectId(world.path));
  const secondId = "41111111-2222-4333-8444-555555555555";
  await writeFile(
    join(world.claudeDir, `${secondId}.jsonl`),
    JSON.stringify({
      type: "user",
      uuid: secondId,
      cwd: world.path,
      message: { role: "user", content: "no observer notification" },
    }) + "\n",
  );
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))
      ?.sessionCountsByProvider,
  ).toEqual({ claude: 2, codex: 1 });
});

it("disposal during a freshness check cannot resume native discovery afterward", async () => {
  const world = await setup();
  const facts = (
    scanner as unknown as { projectFacts: { isFresh: () => Promise<boolean> } }
  ).projectFacts;
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  vi.spyOn(facts, "isFresh").mockImplementation(async () => {
    entered();
    await gate;
    return true;
  });
  const group = vi.spyOn(world.codexScanner, "listProjects");
  const reading = scanner.getProject(encodeProjectId(world.path));
  await started;
  await scanner.dispose();
  unblock();
  await expect(reading).rejects.toThrow("Project scanner is disposed");
  expect(group).not.toHaveBeenCalled();
});

it("registered-only directories retain live existence checks while native point reads remain scoped", async () => {
  const world = await setup();
  const metadata = new ProjectMetadataService({
    dataDir: join(root, "metadata"),
  });
  await metadata.initialize();
  scanner.setProjectMetadataService(metadata);
  await scanner.refreshRetainedProjects();
  const registered = join(root, "registered");
  const registeredId = encodeProjectId(registered);
  await mkdir(registered);
  await metadata.addProject(registeredId, registered);
  expect((await scanner.getProject(registeredId))?.sessionCount).toBe(0);
  const group = vi.spyOn(world.codexScanner, "listProjects");
  await rm(registered, { recursive: true });
  await scanner.getProject(encodeProjectId(world.path));
  expect(group).not.toHaveBeenCalled();
  expect(await scanner.getProject(registeredId)).toBeNull();
  expect(group).toHaveBeenCalledTimes(1);
  group.mockClear();
  expect(await scanner.getProject(registeredId)).toBeNull();
  expect(group).not.toHaveBeenCalled();
  await mkdir(registered);
  expect((await scanner.getProject(registeredId))?.sessionCount).toBe(0);
  expect(group).toHaveBeenCalledTimes(1);
  group.mockClear();
  expect((await scanner.getProject(registeredId))?.sessionCount).toBe(0);
  expect(group).not.toHaveBeenCalled();
  // Native history survives disappearance of its registered working directory.
  await metadata.addProject(encodeProjectId(world.path), world.path);
  await scanner.getProject(encodeProjectId(world.path));
  group.mockClear();
  await rm(world.path, { recursive: true });
  expect(
    (await scanner.getProject(encodeProjectId(world.path)))?.sessionCount,
  ).toBe(2);
  expect(group).not.toHaveBeenCalled();
});

it.each([false, true])(
  "structural invalidation cannot erase observer handover evidence (epoch changes during capture: %s)",
  async (duringCapture) => {
    const world = await setup();
    world.observationEpoch(null);
    await scanner.getProject(encodeProjectId(world.path));
    const secondId = "51111111-2222-4333-8444-555555555555";
    await writeFile(
      join(world.claudeDir, `${secondId}.jsonl`),
      JSON.stringify({
        type: "user",
        uuid: secondId,
        cwd: world.path,
        message: { role: "user", content: "created during gap" },
      }) + "\n",
    );
    if (duringCapture) {
      const facts = (
        scanner as unknown as {
          projectFacts: { beginObservation: () => Promise<unknown> };
        }
      ).projectFacts;
      const capture = facts.beginObservation.bind(facts);
      vi.spyOn(facts, "beginObservation").mockImplementation(async () => {
        world.observationEpoch(2);
        return capture();
      });
    } else world.observationEpoch(2);
    // An unrelated provider event used to discard the old coverage proof while
    // allowing Claude's old directory inventory to survive the next scan.
    world.event("codex", world.codexFile, "create");
    expect(
      (await scanner.getProject(encodeProjectId(world.path)))
        ?.sessionCountsByProvider,
    ).toEqual({ claude: 2, codex: 1 });
    expect(
      JSON.parse(
        JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
      ),
    ).toEqual(await world.rebuild());
  },
);

it("a forced refresh repairs catalog membership after a gap with no delivered file events", async () => {
  const world = await setup();
  world.observationEpoch(null);
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  await rm(world.codexFile);
  world.observationEpoch(2);
  await scanner.refreshRetainedProjects();
  await collections.refresh();
  const accepted = await collections.read();
  expect(accepted.rows.map((row) => row.catalogFamily)).toEqual(["claude"]);
  expect(
    JSON.parse(
      JSON.stringify(await scanner.getProject(encodeProjectId(world.path))),
    ),
  ).toEqual(await world.rebuild());
});

it("membership lookup uses the file path as its leading SQL search key", async () => {
  const world = await setup();
  const prepare = vi.spyOn(world.database, "prepare");
  await appendFile(world.claudeFile, "\n");
  world.event("claude", world.claudeFile);
  await scanner.getProject(encodeProjectId(world.path));
  const sql = prepare.mock.calls
    .map(([sql]) => sql)
    .find((sql) =>
      sql.startsWith(
        "SELECT project_id,project_key,source_version FROM session_catalog",
      ),
    );
  expect(sql).toBeDefined();
  const plan = world.database.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    expect(
      plan
        .all<{ detail: string }>("claude", world.claudeFile)
        .map((row) => row.detail)
        .join("\n"),
    ).toMatch(/location_path=\?/);
  } finally {
    plan.finalize();
  }
});

it.skipIf(process.platform === "win32")(
  "indexes resolved_identity_key in project_discovery_facts for symlinked projects",
  async () => {
    const world = await setup();
    const targetDir = join(root, "physical-target");
    const linkDir = join(root, "symlink-alias");
    await mkdir(targetDir, { recursive: true });
    await symlink(targetDir, linkDir, "dir");

    // Seed a legacy/provider project whose stored path is the symlink.
    const linkCodexFile = join(
      root,
      "codex",
      "rollout-2026-04-02T10-00-00-22222222-2222-4222-8222-222222222222.jsonl",
    );
    await writeFile(
      linkCodexFile,
      `${JSON.stringify({
        type: "session_meta",
        timestamp: "2026-04-02T10:00:00.000Z",
        payload: {
          id: "22222222-2222-4222-8222-222222222222",
          cwd: linkDir,
          timestamp: "2026-04-02T10:00:00.000Z",
        },
      })}\n`,
    );
    world.observationEpoch(2);
    scanner.invalidateCache();
    await scanner.refreshRetainedProjects();
    await collections.refresh();
    const listed = await scanner.listProjects();
    const linkProject = listed.find((p) => p.path === linkDir);
    expect(linkProject?.resolvedPath).toBe(targetDir);

    // Lookup by the resolved target's projectId finds the symlinked project via SQLite.
    const foundByResolved = await scanner.getProject(
      encodeProjectId(targetDir),
    );
    expect(foundByResolved?.path).toBe(linkDir);
    expect(foundByResolved?.resolvedPath).toBe(targetDir);
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "finds Claude work while Codex is unreadable, and keeps what it knew of Codex",
  async () => {
    const world = await setup();
    const added = join(root, "added");
    const addedDir = join(world.projectsDir, claudeCwdProjectDirectory(added));
    const addedId = id.replace(/^1/, "2");
    await mkdir(added);
    await mkdir(addedDir);
    await writeFile(
      join(addedDir, `${addedId}.jsonl`),
      `${JSON.stringify({
        type: "user",
        uuid: addedId,
        cwd: added,
        timestamp: "2026-01-02T00:00:00.000Z",
        message: { role: "user", content: "new" },
      })}\n`,
    );
    // Unwatched, so the root is inspected before discovery as well.
    world.observationEpoch(null);
    const listed = async () => {
      const view = await scanner.readRetainedProjects();
      return {
        error: view.refreshError,
        projects: new Map(
          view.projects.map((project) => [
            project.path,
            project.sessionCountsByProvider,
          ]),
        ),
      };
    };
    const projects = new Map([
      [world.path, { claude: 1, codex: 1 }],
      [added, { claude: 1 }],
    ]);
    const rows = async () =>
      (await collections.read()).rows
        .map((row) => `${row.catalogFamily}:${row.sessionId}`)
        .sort((left, right) => left.localeCompare(right));
    const sessions = [`claude:${id}`, `claude:${addedId}`, `codex:${id}`];

    await chmod(world.codexRoot, 0o000);
    try {
      scanner.invalidateCache();
      collections.invalidate();
      await scanner.refreshRetainedProjects();
      await collections.refresh();
      expect(await listed()).toEqual({
        error: expect.stringContaining("EACCES"),
        projects,
      });
      expect(await rows()).toEqual(sessions);
      expect(collections.getState().refreshError).toMatch(/^codex: .*EACCES/);
      // Remembered projects do not show what a reader may open now.
      await expect(scanner.listSettledProjects()).rejects.toThrow(/EACCES/);
    } finally {
      await chmod(world.codexRoot, 0o755);
    }

    await scanner.refreshRetainedProjects();
    await collections.refresh();
    expect(await listed()).toEqual({ error: undefined, projects });
    expect(await rows()).toEqual(sessions);
    expect(collections.getState().refreshError).toBeUndefined();
    expect((await scanner.listSettledProjects()).projects).toHaveLength(2);
  },
);
