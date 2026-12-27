import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { createSessionsRoutes } from "../../src/routes/sessions.js";
import { createClaudeTranscriptCache } from "../../src/sessions/claude-transcript-cache.js";
import { createSessionReaders } from "../../src/sessions/session-readers.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import type { Supervisor } from "../../src/supervisor/Supervisor.js";
import type { Project } from "../../src/supervisor/types.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";

const id = "11111111-2222-4333-8444-555555555555";
const timestamp = "2026-12-01T00:00:00.000Z";
let root: string;
let project: string;
let storage: DiscoverySqliteService;
let metadata: SessionMetadataService;
let scanner: ProjectScanner;
let routes: ReturnType<typeof createSessionsRoutes>;
let closeReaders: () => Promise<void>;
let release = () => {};

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-detail-retained-")));
  project = join(root, "project");
  await mkdir(project);
  await mkdir(join(root, "codex"));
  const dataDir = join(root, "data");
  storage = new DiscoverySqliteService({
    dataDir,
    probeNetworkFilesystem: () => undefined,
  });
  metadata = new SessionMetadataService({
    dataDir,
    database: storage.getDatabase(),
  });
  await metadata.initialize();
});

/** Serves the files written so far, with the project listed. */
async function serve(listed: Partial<Project>) {
  const codexSessionsDir = join(root, "codex");
  scanner = new ProjectScanner({
    projectsDir: join(root, "claude"),
    codexSessionsDir,
    projectFactsDatabase: storage.getDatabase(),
    worktreeLinks: metadata.worktreeLinks,
  });
  const claudeTranscripts = createClaudeTranscriptCache(
    storage.getCacheDatabase(),
  );
  const readers = createSessionReaders(
    { sessionMetadataService: metadata },
    {
      sessionReadLifetime: new AbortController(),
      closeReaderUsers: () => claudeTranscripts.close(),
      effectiveDataDir: join(root, "data"),
      codexSessionsDir,
      grokSessionsDir: join(root, "grok"),
      piSessionsDir: join(root, "pi"),
      claudeTranscripts,
      getCodexDiscoveryIndex: () => undefined,
      claudeSandboxSessionDirs: () => new Map(),
      readCatalogRows: async () => [],
    },
  );
  closeReaders = readers.disposeSessionReaders;
  routes = createSessionsRoutes({
    scanner,
    supervisor: {
      getProcessForSession: () => undefined,
      wasEverOwned: () => false,
    } as unknown as Supervisor,
    sessionMetadataService: metadata,
    codexSessionsDir,
    readerFactory: readers.readerFactory,
    codexReaderFactory: readers.codexReaderFactory,
  });
  expect(await scanner.getProject(toUrlProjectId(project))).toMatchObject(
    listed,
  );
}

afterEach(async () => {
  release();
  await closeReaders();
  await scanner.dispose();
  storage.close();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const claudeStore = (cwd: string) =>
  join(root, "claude", claudeCwdProjectDirectory(cwd));

async function writeClaudeSession(cwd = project) {
  const store = claudeStore(cwd);
  await mkdir(store, { recursive: true });
  await writeFile(
    join(store, `${id}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: "u1",
      parentUuid: null,
      sessionId: id,
      cwd,
      timestamp,
      message: { role: "user", content: "retained question" },
    })}\n`,
  );
}

async function writeCodexSession(cwd: string) {
  const thread = "22222222-2222-4222-8222-222222222222";
  await writeFile(
    join(root, "codex", `rollout-2026-12-01T00-00-00-${thread}.jsonl`),
    `${JSON.stringify({
      type: "session_meta",
      timestamp,
      payload: { id: thread, cwd, timestamp },
    })}\n`,
  );
}

async function read() {
  const response = await routes.request(
    `/projects/${toUrlProjectId(project)}/sessions/${id}`,
  );
  return { status: response.status, text: await response.text() };
}

/** Every project discovery from now on waits, as behind a slow store. */
function holdDiscovery() {
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const discovery = scanner as unknown as {
    scanProjects: (...args: unknown[]) => Promise<Project[]>;
  };
  const scan = discovery.scanProjects.bind(scanner);
  vi.spyOn(discovery, "scanProjects").mockImplementation(async (...args) => {
    await held;
    return scan(...args);
  });
  scanner.invalidateCache();
}

it.each(["stored", "unrecorded"] as const)(
  "opens a session with a %s identity while project discovery is running",
  async (identity) => {
    await writeClaudeSession();
    await serve({ provider: "claude", sessionCount: 1 });
    if (identity === "stored")
      metadata.identities!.adoptDiscovered({
        native: nativeSessionRef(
          "claude",
          claudeStore(project),
          parseNativeSessionId(id),
        ),
        provider: "claude",
        projectId: toUrlProjectId(project),
        createdAt: timestamp,
      });
    holdDiscovery();
    const detail = await read();
    expect(detail.status, detail.text).toBe(200);
    expect(detail.text).toContain("retained question");
  },
);

it("looks again when the retained project does not lead to the transcript", async () => {
  await writeCodexSession(project);
  // Known only for its Codex session, so nothing says it has a Claude store.
  await serve({ provider: "codex", sessionCount: 1 });
  await writeClaudeSession();
  scanner.invalidateCache();
  const detail = await read();
  expect(detail.status, detail.text).toBe(200);
  expect(detail.text).toContain("retained question");
});

it.each(["listed for its Codex session", "not discovered yet"] as const)(
  "withholds a transcript that a worktree %s has gained another of",
  async (known) => {
    const worktree = join(root, "project-feature");
    await createRepository(project);
    await addWorktree(project, worktree, "feature");
    await writeClaudeSession();
    if (known === "listed for its Codex session")
      await writeCodexSession(worktree);
    await serve({ provider: "claude" });
    expect((await read()).status).toBe(200);
    await writeClaudeSession(worktree);
    scanner.invalidateCache();
    const detail = await read();
    expect(detail.status, detail.text).toBe(404);
  },
);
