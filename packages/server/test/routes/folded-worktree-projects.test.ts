import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseNativeSessionId,
  toUrlProjectId,
  type YaSessionId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { CodexProvider } from "../../src/sdk/providers/codex.js";
import { RecentsService } from "../../src/recents/index.js";
import { PublicShareService } from "../../src/services/PublicShareService.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { resolveNativeSessionRef } from "../../src/sessions/SessionIdentityStore.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createApp } from "../setup/create-app.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import {
  addWorktree,
  createRepository,
  git,
} from "../utils/git-worktree-fixture.js";
import { seedSavedMetadata } from "../utils/session-metadata-database.js";

/**
 * Sessions a user started in a linked git worktree outside YA, through the
 * whole app: every list, count and read puts them under the main project.
 */
const CLAUDE_MAIN = "11111111-1111-4111-8111-111111111111";
const CLAUDE_TREE = "22222222-2222-4222-8222-222222222222";
const CODEX_TREE = "33333333-3333-4333-8333-333333333333";
const AGY_TREE = "44444444-4444-4444-8444-444444444444";
const GROK_TREE = "55555555-5555-4555-8555-555555555555";
const PI_TREE = "66666666-6666-4666-8666-666666666666";
const IN_TREE = [CLAUDE_TREE, CODEX_TREE, AGY_TREE];

let root: string;
let main: string;
let worktree: string;
let stop: () => Promise<void>;
let server: Awaited<ReturnType<typeof startServer>>;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-folded-worktree-")));
  main = await createRepository(join(root, "project"));
  worktree = await addWorktree(main, join(root, "project-feature"), "feature");
});

afterEach(async () => {
  await stop?.();
  await closeAntigravitySummaryReaders();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function writeClaude(
  sessionId: string,
  cwd: string,
  timestamp = "2026-11-01T00:00:00.000Z",
) {
  const dir = join(root, "claude", claudeCwdProjectDirectory(cwd));
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: sessionId,
      parentUuid: null,
      sessionId,
      cwd,
      timestamp,
      message: { role: "user", content: `asked in ${cwd}` },
    })}\n`,
  );
}

async function writeCodex(
  sessionId: string,
  cwd: string,
  timestamp = "2026-11-01T00:00:00.000Z",
) {
  const dir = join(root, "codex", "2026", "11", "01");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `rollout-2026-11-01T00-00-00-${sessionId}.jsonl`),
    `${[
      {
        type: "session_meta",
        timestamp,
        payload: { id: sessionId, cwd, timestamp, cli_version: "1.0.0" },
      },
      {
        type: "event_msg",
        timestamp,
        payload: { type: "user_message", message: `asked in ${cwd}` },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`,
  );
}

async function writeGrok(sessionId: string, cwd: string) {
  const dir = join(root, "grok", encodeURIComponent(cwd), sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "summary.json"),
    JSON.stringify({
      info: { id: sessionId, cwd },
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:01Z",
      generated_title: "grok work",
      num_messages: 1,
      current_model_id: "grok-build",
    }),
  );
  await writeFile(
    join(dir, "updates.jsonl"),
    `${JSON.stringify({
      timestamp: 1793491200,
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: `asked in ${cwd}` },
        },
      },
    })}\n`,
  );
}

async function writePi(sessionId: string, cwd: string) {
  const dir = join(root, "pi", "--fixture--");
  await mkdir(dir, { recursive: true });
  const timestamp = "2026-11-01T00:00:00.000Z";
  await writeFile(
    join(dir, `2026-11-01T00-00-00-000Z_${sessionId}.jsonl`),
    `${[
      { type: "session", version: 3, id: sessionId, cwd, timestamp },
      {
        type: "message",
        id: "user",
        parentId: null,
        timestamp,
        message: { role: "user", content: `asked in ${cwd}` },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`,
  );
}

async function writeAntigravity(sessionId: string, cwd: string) {
  const store = join(root, "agy", "antigravity-cli");
  const logs = join(store, "brain", sessionId, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(
    join(logs, "transcript_full.jsonl"),
    `${JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-01T00:00:00Z",
      content: `<USER_REQUEST>\nasked in ${cwd}\n</USER_REQUEST>`,
    })}\n`,
  );
  await writeAntigravitySummaries(store, [
    { id: sessionId, cwd, title: "agy work", stepCount: 2 },
  ]);
  await writeFile(
    join(store, "conversations", `${sessionId}.db`),
    "opaque native history",
  );
}

/** A server on this fixture's data directory; one that is running is stopped. */
async function startServer(
  options: Pick<
    Parameters<typeof createApp>[0],
    "provider" | "getCatalogFamilies"
  > = {},
) {
  await stop?.();
  const dataDir = join(root, "data");
  const storage = new DiscoverySqliteService({
    dataDir,
    probeNetworkFilesystem: () => undefined,
  });
  const metadata = new SessionMetadataService({
    dataDir,
    database: storage.getDatabase(),
  });
  await metadata.initialize();
  const projects = new ProjectMetadataService({ dataDir });
  await projects.initialize();
  const recents = new RecentsService({ dataDir });
  await recents.initialize();
  const shares = new PublicShareService({ dataDir });
  await shares.initialize();
  const settings = new ServerSettingsService({ dataDir });
  await settings.initialize();
  await settings.updateSettings({ publicSharesEnabled: true });
  const app = createApp({
    dataDir,
    projectsDir: join(root, "claude"),
    codexSessionsDir: join(root, "codex"),
    antigravitySessionsDir: join(
      root,
      "agy",
      "antigravity-cli",
      "conversations",
    ),
    grokSessionsDir: join(root, "grok"),
    piSessionsDir: join(root, "pi"),
    getCatalogFamilies: () => ["claude", "codex", "antigravity"],
    ...options,
    sessionMetadataService: metadata,
    projectMetadataService: projects,
    recentsService: recents,
    publicShareService: shares,
    serverSettingsService: settings,
    discoverySqlite: storage,
    projectScanCacheTtlMs: 0,
  });
  stop = async () => {
    stop = async () => {};
    await app.supervisor.stopBackgroundTasks();
    app.stopNotifications();
    await app.disposeSessionReaders();
    storage.close();
  };
  const request = (
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ) =>
    app.app.request(path, {
      method,
      headers: { "Content-Type": "application/json", "X-Yep-Anywhere": "true" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const read = async <T>(path: string): Promise<T> => {
    const response = await request(path);
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(
      200,
    );
    return (await response.json()) as T;
  };
  return { ...app, metadata, projects, recents, shares, request, read };
}

interface ListedProject {
  id: string;
  path: string;
  sessionCount: number;
  sessionCountsByProvider?: Record<string, number>;
}
interface ListedSession {
  id: string;
  projectId: string;
  worktreePath?: string;
}

const listProjects = async () =>
  (await server.read<{ projects: ListedProject[] }>("/api/projects")).projects;
const listSessions = async (cwd: string) =>
  (
    await server.read<{ sessions: ListedSession[] }>(
      `/api/projects/${toUrlProjectId(cwd)}/sessions`,
    )
  ).sessions;

/** Each session's project and worktree, by id. */
const filing = (sessions: readonly ListedSession[]) =>
  Object.fromEntries(
    sessions.map(({ id, projectId, worktreePath }) => [
      id,
      [projectId, worktreePath],
    ]),
  );
const underMain = (ids: readonly string[], from?: string) =>
  Object.fromEntries(ids.map((id) => [id, [toUrlProjectId(main), from]]));

it("lists every provider's worktree sessions under the main project, everywhere", async () => {
  await Promise.all([
    writeClaude(CLAUDE_MAIN, main),
    writeClaude(CLAUDE_TREE, worktree),
    writeCodex(CODEX_TREE, worktree),
    writeAntigravity(AGY_TREE, worktree),
  ]);
  server = await startServer();
  const mainId = toUrlProjectId(main);

  expect(await listProjects()).toEqual([
    expect.objectContaining({
      id: mainId,
      path: main,
      sessionCount: 4,
      sessionCountsByProvider: { claude: 2, codex: 1, antigravity: 1 },
    }),
  ]);
  const expected = {
    ...underMain([CLAUDE_MAIN]),
    ...underMain(IN_TREE, worktree),
  };
  expect(filing(await listSessions(main))).toEqual(expected);
  // A saved link to the worktree as a project still works.
  expect(filing(await listSessions(worktree))).toEqual(expected);
  const everywhere = await server.read<{ sessions: ListedSession[] }>(
    "/api/sessions",
  );
  expect(filing(everywhere.sessions)).toEqual(expected);
  const onlyMain = await server.read<{ sessions: ListedSession[] }>(
    `/api/sessions?project=${mainId}`,
  );
  expect(filing(onlyMain.sessions)).toEqual(expected);

  const api = await server.read<{ items: ListedSession[] }>(
    "/v0/servers/self/sessions",
  );
  expect(new Set(api.items.map(({ projectId }) => projectId))).toEqual(
    new Set([mainId]),
  );
  expect(api.items).toHaveLength(4);

  for (const id of [CLAUDE_TREE, CODEX_TREE]) {
    const detail = await server.read<{
      session: ListedSession;
      messages: unknown[];
    }>(`/api/projects/${mainId}/sessions/${id}`);
    expect(detail.session).toMatchObject({
      projectId: mainId,
      worktreePath: worktree,
    });
    expect(JSON.stringify(detail.messages)).toContain(`asked in ${worktree}`);
  }
});

it("shows a project known only from its worktree, and keeps it once the worktree is deleted", async () => {
  await Promise.all([
    writeClaude(CLAUDE_TREE, worktree),
    writeCodex(CODEX_TREE, worktree),
  ]);
  server = await startServer();
  const listedOnce = async () => {
    expect(await listProjects()).toEqual([
      expect.objectContaining({ path: main, sessionCount: 2 }),
    ]);
    expect(filing(await listSessions(main))).toEqual(
      underMain([CLAUDE_TREE, CODEX_TREE], worktree),
    );
  };
  await listedOnce();

  await git(main, "worktree", "remove", worktree);
  await listedOnce();
  server = await startServer();
  await listedOnce();

  // Another repository in its place is a project of its own again.
  await createRepository(worktree);
  server = await startServer();
  expect((await listProjects()).map(({ path }) => path)).toEqual([worktree]);
  expect((await listSessions(worktree))[0]?.worktreePath).toBeUndefined();
});

it("leaves worktrees of a bare repository and submodules as projects", async () => {
  const bare = join(root, "bare.git");
  await git(root, "clone", "-q", "--bare", main, bare);
  const ofBare = await addWorktree(bare, join(root, "of-bare"), "of-bare");
  await git(main, "submodule", "add", "-q", bare, "inner");
  const inner = join(main, "inner");
  await writeClaude(CLAUDE_TREE, ofBare);
  await writeCodex(CODEX_TREE, inner);
  server = await startServer();
  expect(new Set((await listProjects()).map(({ path }) => path))).toEqual(
    new Set([inner, ofBare]),
  );
});

it("files a folder below a worktree under the same folder of the main checkout", async () => {
  await writeClaude(CLAUDE_TREE, join(worktree, "packages", "app"));
  server = await startServer();
  const app = join(main, "packages", "app");
  expect((await listProjects()).map(({ path }) => path)).toEqual([app]);
  expect(filing(await listSessions(app))).toEqual({
    [CLAUDE_TREE]: [toUrlProjectId(app), join(worktree, "packages", "app")],
  });
});

it("adds a worktree as the project it belongs to", async () => {
  server = await startServer();
  const add = async (path: string) => {
    const response = await server.request("/api/projects", { path });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return (JSON.parse(text) as { project: ListedProject }).project;
  };
  const mainId = toUrlProjectId(main);
  expect(await add(worktree)).toMatchObject({ id: mainId, path: main });
  expect(Object.keys(server.projects.getAllProjects())).toEqual([mainId]);
  // The link was recorded then, so a session found there later is filed at once.
  await writeClaude(CLAUDE_TREE, worktree);
  server = await startServer();
  expect(filing(await listSessions(main))).toEqual(
    underMain([CLAUDE_TREE], worktree),
  );

  const bare = join(root, "bare.git");
  await git(root, "clone", "-q", "--bare", main, bare);
  const ofBare = await addWorktree(bare, join(root, "of-bare"), "of-bare");
  expect(await add(ofBare)).toMatchObject({ path: ofBare });
  expect(new Set((await listProjects()).map(({ path }) => path))).toEqual(
    new Set([main, ofBare]),
  );
});

/** Lists the projects once, which is when a new worktree is found. */
const discover = async () => {
  expect((await listProjects()).map(({ path }) => path)).toEqual([main]);
};

it("sends an address saved under a worktree to its project, and opens a session whose worktree is gone", async () => {
  await Promise.all([
    writeClaude(CLAUDE_TREE, worktree),
    writeCodex(CODEX_TREE, worktree),
  ]);
  server = await startServer();
  await discover();
  const mainId = toUrlProjectId(main);
  // No list has read these sessions, so none has a stored identity yet.
  const followsOldAddress = async () => {
    for (const id of [CLAUDE_TREE, CODEX_TREE]) {
      const old = await server.request(
        `/api/projects/${toUrlProjectId(worktree)}/sessions/${id}`,
      );
      expect(old.status, await old.clone().text()).toBe(307);
      const target = old.headers.get("Location")!;
      expect(target).toContain(`/api/projects/${mainId}/sessions/${id}`);
      const { session, messages } = await server.read<{
        session: ListedSession;
        messages: unknown[];
      }>(target);
      expect(session, id).toMatchObject({
        projectId: mainId,
        worktreePath: worktree,
      });
      expect(JSON.stringify(messages)).toContain(`asked in ${worktree}`);
    }
  };
  await followsOldAddress();

  await git(main, "worktree", "remove", worktree);
  server = await startServer();
  await followsOldAddress();
});

const TREE_SESSIONS = {
  claude: { id: CLAUDE_TREE, write: writeClaude },
  codex: { id: CODEX_TREE, write: writeCodex },
  antigravity: { id: AGY_TREE, write: writeAntigravity },
  grok: { id: GROK_TREE, write: writeGrok },
  pi: { id: PI_TREE, write: writePi },
};

describe.each(["by hand", "by YA"])(
  "a session started %s in a worktree that was deleted",
  (startedBy) => {
    it.each(Object.keys(TREE_SESSIONS) as Array<keyof typeof TREE_SESSIONS>)(
      "hands off from %s to the main project",
      async (family) => {
        const { id, write } = TREE_SESSIONS[family];
        await Promise.all([
          writeClaude(CLAUDE_MAIN, main),
          write(id, worktree),
        ]);
        const getCatalogFamilies = () => ["claude", family] as const;
        server = await startServer({ getCatalogFamilies });
        const mainId = toUrlProjectId(main);
        // A provider's catalog names its projects a list later than a scan.
        await vi.waitFor(discover);
        expect(filing(await listSessions(main))).toEqual({
          ...underMain([CLAUDE_MAIN]),
          ...underMain([id], worktree),
        });
        if (startedBy === "by YA")
          await seedSavedMetadata(server.metadata, id, {
            ...server.metadata.getMetadata(id),
            workingProjectId: mainId,
            worktreePath: worktree,
          });
        await git(main, "worktree", "remove", worktree);
        server = await startServer({ getCatalogFamilies });
        const start = vi
          .spyOn(server.supervisor, "startSession")
          .mockResolvedValue({ error: "queue_full", maxQueueSize: 0 });

        const path = `/api/projects/${mainId}/sessions/${id}/restart`;
        const preview = await server.read<{
          handoff: string;
          handoffTarget: object;
        }>(`${path}/handoff`);
        expect(preview.handoffTarget).toEqual({
          projectId: mainId,
          path: main,
          deletedWorktreePath: worktree,
        });
        expect(preview.handoff).toContain(`asked in ${worktree}`);

        await server.request(path, {});
        expect(start).toHaveBeenCalledOnce();
        const [folder, message, , settings, options] = start.mock.calls[0]!;
        expect(folder).toBe(main);
        expect(message.text).toBe(preview.handoff);
        expect(settings?.providerName).toBe(family);
        expect(options).not.toHaveProperty("worktreePath");
      },
    );
  },
);

it("forks, clones and restarts a Codex session YA started in a worktree in that worktree", async () => {
  await writeCodex(CODEX_TREE, worktree);
  const provider = new CodexProvider();
  vi.spyOn(provider, "isInstalled").mockResolvedValue(true);
  vi.spyOn(provider, "isAuthenticated").mockResolvedValue(true);
  let forks = 0;
  const forkSession = vi
    .spyOn(provider, "forkSession")
    .mockImplementation(async ({ cwd }) => {
      const id = `77777777-7777-4777-8777-77777777777${forks++}`;
      await writeCodex(id, cwd);
      return {
        nativeSessionId: parseNativeSessionId(id),
        native: await resolveNativeSessionRef(
          "codex",
          join(root, "codex"),
          parseNativeSessionId(id),
        ),
        filePath: join(
          root,
          "codex/2026/11/01",
          `rollout-2026-11-01T00-00-00-${id}.jsonl`,
        ),
        transcriptProjectId: toUrlProjectId(cwd),
      };
    });
  const startSession = vi
    .spyOn(provider, "startSession")
    .mockRejectedValue(new Error("not started in this test"));
  server = await startServer({ provider });
  const mainId = toUrlProjectId(main);
  await listSessions(main);
  await seedSavedMetadata(server.metadata, CODEX_TREE, {
    ...server.metadata.getMetadata(CODEX_TREE),
    workingProjectId: mainId,
    worktreePath: worktree,
  });

  for (const [action, body] of [
    ["fork", {}],
    ["clone", { provider: "codex" }],
    ["restart", { restartMode: "fork" }],
  ] as const) {
    startSession.mockClear();
    const response = await server.request(
      `/api/projects/${mainId}/sessions/${CODEX_TREE}/${action}`,
      body,
    );
    const { sessionId } = (await response.json()) as { sessionId: string };
    expect(forkSession.mock.lastCall?.[0]).toMatchObject({ cwd: worktree });
    expect(server.metadata.getMetadata(sessionId), action).toMatchObject({
      workingProjectId: mainId,
      worktreePath: worktree,
    });
    if (action !== "restart") {
      expect(response.status).toBe(200);
      const resumed = await server.request(
        `/api/projects/${mainId}/sessions/${sessionId}/resume`,
        { message: "go on" },
      );
      expect(await resumed.text()).toContain("not started in this test");
    }
    expect(startSession.mock.lastCall?.[0], action).toMatchObject({
      cwd: worktree,
      resumeSessionId: expect.stringMatching(/^77777777/),
    });
    const detail = await server.read<{
      session: ListedSession;
      messages: unknown[];
    }>(`/api/projects/${mainId}/sessions/${sessionId}`);
    expect(detail.session).toMatchObject({
      projectId: mainId,
      worktreePath: worktree,
    });
    expect(JSON.stringify(detail.messages)).toContain(`asked in ${worktree}`);
  }
});

it("keeps recent visits to a worktree's session, under either address", async () => {
  await Promise.all([
    writeClaude(CLAUDE_TREE, worktree),
    writeCodex(CODEX_TREE, worktree),
  ]);
  server = await startServer();
  await discover();
  // Saved before the worktree was filed, and since.
  await server.recents.recordVisit(CLAUDE_TREE, toUrlProjectId(worktree));
  await server.recents.recordVisit(CODEX_TREE, toUrlProjectId(main));
  await listSessions(main);
  for (const query of ["", "?summaryMode=retained", ""]) {
    const { recents } = await server.read<{
      recents: { sessionId: string; projectId: string; projectName: string }[];
    }>(`/api/recents${query}`);
    expect(
      Object.fromEntries(
        recents.map((visit) => [
          visit.sessionId,
          [visit.projectId, visit.projectName],
        ]),
      ),
      query,
    ).toEqual({
      [CLAUDE_TREE]: [toUrlProjectId(main), "project"],
      [CODEX_TREE]: [toUrlProjectId(main), "project"],
    });
  }
});

it("shows a worktree's sessions in the Inbox under the main project, for every reader", async () => {
  // The Inbox shows only recent sessions.
  const now = new Date().toISOString();
  await Promise.all([
    writeClaude(CLAUDE_MAIN, main, now),
    writeClaude(CLAUDE_TREE, worktree, now),
    writeCodex(CODEX_TREE, worktree, now),
  ]);
  server = await startServer();
  await discover();
  const mainId = toUrlProjectId(main);
  const everySession = Object.fromEntries(
    [CLAUDE_MAIN, CLAUDE_TREE, CODEX_TREE].map((id) => [
      id,
      [mainId, "project"],
    ]),
  );
  // A retained read answers at once, with nothing before the first build.
  for (const path of [
    "/api/inbox",
    `/api/inbox?projectId=${mainId}`,
    "/api/inbox?summaryMode=retained",
    `/api/inbox?summaryMode=retained&projectId=${mainId}`,
    "/v0/servers/self/inbox",
  ])
    await vi.waitFor(async () => {
      const { recentActivity } = await server.read<{
        recentActivity: {
          sessionId: string;
          projectId: string;
          projectName: string;
        }[];
      }>(path);
      expect(
        Object.fromEntries(
          recentActivity.map((item) => [
            item.sessionId,
            [item.projectId, item.projectName],
          ]),
        ),
        path,
      ).toEqual(everySession);
    });
});

it("files an artifact made in a worktree under the main project", async () => {
  await Promise.all([
    writeClaude(CLAUDE_MAIN, main),
    writeClaude(CLAUDE_TREE, worktree),
  ]);
  server = await startServer();
  await discover();
  const configured = await server.request(
    "/api/artifacts/config",
    { port: 4402, localOrigin: "http://artifacts.localhost:3400" },
    "PUT",
  );
  expect(configured.status, await configured.clone().text()).toBe(200);
  const mainId = toUrlProjectId(main);
  // Made without a project, and for the project by its own and its old address.
  for (const [name, projectId] of [
    ["unnamed.html", undefined],
    ["named.html", mainId],
    ["old-address.html", toUrlProjectId(worktree)],
  ] as const) {
    const path = join(worktree, name);
    await writeFile(path, `<h1>${name}</h1>`);
    const made = await server.request("/api/artifacts", {
      path,
      projectId,
      audience: "local",
    });
    expect(made.status, await made.clone().text()).toBe(200);
    await vi.waitFor(async () => {
      const opened = await server.request(`/api/projects/${mainId}/app/open`, {
        target: "artifact",
        audience: "local",
      });
      expect(opened.status, await opened.clone().text()).toBe(200);
      const { url } = (await opened.json()) as { url: string };
      expect(url, name).toContain(`/${name}`);
    });
  }
});

it("still serves a live share made while the worktree was a project of its own", async () => {
  await Promise.all([
    writeClaude(CLAUDE_TREE, worktree),
    writeClaude(CLAUDE_MAIN, main),
  ]);
  server = await startServer();
  await discover();
  const shared = (sessionId: string, cwd: string) =>
    server.shares.createShare({
      mode: "live",
      title: "Shared",
      source: {
        projectId: toUrlProjectId(cwd),
        sessionId,
        provider: "claude",
      },
    });
  const { secret } = await shared(CLAUDE_TREE, worktree);
  const response = await server.request(`/public-api/shares/${secret}`);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(text).toContain(`asked in ${worktree}`);
  expect(
    (await server.request(`/public-api/shares/${secret}/metadata`)).status,
  ).toBe(200);
  // Only from there: a share does not follow its session to other projects.
  const elsewhere = await shared(CLAUDE_MAIN, join(root, "elsewhere"));
  expect(
    (await server.request(`/public-api/shares/${elsewhere.secret}`)).status,
  ).not.toBe(200);
});

it("changes and hides the main project when asked by its worktree", async () => {
  await writeClaude(CLAUDE_TREE, worktree);
  server = await startServer();
  await discover();
  const mainId = toUrlProjectId(main);
  const byWorktree = `/api/projects/${toUrlProjectId(worktree)}`;
  const change = async (
    path: string,
    body: object | undefined,
    method: string,
  ) => {
    const response = await server.request(`${byWorktree}${path}`, body, method);
    expect(response.status, await response.clone().text()).toBe(200);
  };
  await change("/caption", { caption: "The one" }, "PATCH");
  await change("/name", { name: "Renamed" }, "PATCH");
  expect(await listProjects()).toEqual([
    expect.objectContaining({ id: mainId, name: "Renamed" }),
  ]);
  expect(server.projects.getProjectCaptionOverride(mainId)).toBe("The one");
  await change("", undefined, "DELETE");
  const left = (await listProjects()).map(({ path }) => path);
  expect(left).not.toContain(main);
  expect(left).not.toContain(worktree);
  expect(server.projects.getMetadata(toUrlProjectId(worktree))).toBeUndefined();
});

it("withholds an id that both the project and its worktree have a transcript for", async () => {
  await Promise.all([
    writeClaude(CLAUDE_MAIN, main),
    writeClaude(CLAUDE_TREE, main),
    writeClaude(CLAUDE_TREE, worktree),
  ]);
  server = await startServer();
  const mainId = toUrlProjectId(main);
  const listedIds = async (path: string) =>
    (await server.read<{ sessions: ListedSession[] }>(path)).sessions.map(
      ({ id }) => id,
    );
  expect((await listSessions(main)).map(({ id }) => id)).toEqual([CLAUDE_MAIN]);
  expect(await listedIds("/api/sessions")).toEqual([CLAUDE_MAIN]);
  expect(await listedIds("/api/sessions?summaryMode=retained")).toEqual([
    CLAUDE_MAIN,
  ]);
  for (const id of [mainId, toUrlProjectId(worktree)]) {
    const path = `/api/projects/${id}/sessions/${CLAUDE_TREE}`;
    // A worktree's address leads to its project's.
    expect((await server.request(path)).status).toBe(id === mainId ? 404 : 307);
    expect(
      (await server.request(`${path}/resume`, { message: "go on" })).status,
    ).toBe(404);
    expect((await server.request(`${path}/fork`, {})).status).toBe(404);
  }
  expect(server.supervisor.getAllProcesses()).toEqual([]);
  // The one that is left is no longer in doubt.
  await rm(
    join(
      root,
      "claude",
      claudeCwdProjectDirectory(main),
      `${CLAUDE_TREE}.jsonl`,
    ),
  );
  const detail = await server.read<{ session: ListedSession }>(
    `/api/projects/${mainId}/sessions/${CLAUDE_TREE}`,
  );
  expect(detail.session).toMatchObject({
    projectId: mainId,
    worktreePath: worktree,
  });
});

const readIds = async (path: string) =>
  (await server.read<{ sessions: ListedSession[] }>(path)).sessions.map(
    ({ id }) => id,
  );
/** The sessions each read shows, or implies by refusing the ambiguous one. */
const firstReads = {
  "its project's list": () =>
    readIds(`/api/projects/${toUrlProjectId(main)}/sessions`),
  "all sessions": () => readIds("/api/sessions"),
  "all retained sessions": () =>
    // Answers at once, with nothing before the catalog is first built.
    vi.waitFor(async () => {
      const ids = await readIds("/api/sessions?summaryMode=retained");
      expect(ids).toContain(CLAUDE_MAIN);
      return ids;
    }),
  Inbox: async () => {
    const tiers = Object.values(await server.read<object>("/api/inbox"));
    return tiers.flat().flatMap((row) => row?.sessionId ?? []);
  },
  "its own page": async () => {
    const response = await server.request(
      `/api/projects/${toUrlProjectId(main)}/sessions/${CLAUDE_TREE}`,
    );
    return response.status === 404 ? [CLAUDE_MAIN] : [CLAUDE_TREE];
  },
  resuming: async () => {
    const response = await server.request(
      `/api/projects/${toUrlProjectId(main)}/sessions/${CLAUDE_TREE}/resume`,
      { message: "go on", provider: "codex" },
    );
    return response.status === 404 ? [CLAUDE_MAIN] : [CLAUDE_TREE];
  },
};

const providerWrites = { claude: writeClaude, codex: writeCodex };

describe.each([
  ["claude", "codex"],
  ["codex", "claude"],
] as const)(
  "one id for a %s session in the project and a %s one in its worktree",
  (inMain, inTree) => {
    it.each(Object.keys(firstReads) as Array<keyof typeof firstReads>)(
      "is withheld everywhere when %s is read first",
      async (first) => {
        // The Inbox shows only recent sessions.
        const now = new Date().toISOString();
        await Promise.all([
          writeClaude(CLAUDE_MAIN, main, now),
          providerWrites[inMain](CLAUDE_TREE, main, now),
          providerWrites[inTree](CLAUDE_TREE, worktree, now),
        ]);
        server = await startServer();
        for (const [name, read] of [
          [first, firstReads[first]] as const,
          ...Object.entries(firstReads),
        ])
          expect(await read(), name).toEqual([CLAUDE_MAIN]);
        expect(
          server.metadata.identities.resolveYa(CLAUDE_TREE as YaSessionId),
        ).toBeUndefined();
        expect(server.supervisor.getAllProcesses()).toEqual([]);
      },
    );

    it("stays with the one that was there first", async () => {
      await providerWrites[inTree](CLAUDE_TREE, worktree);
      server = await startServer();
      expect(filing(await listSessions(main))).toEqual(
        underMain([CLAUDE_TREE], worktree),
      );
      await providerWrites[inMain](CLAUDE_TREE, main);
      server = await startServer();
      expect(filing(await listSessions(main))).toEqual(
        underMain([CLAUDE_TREE], worktree),
      );
      const { messages } = await server.read<{ messages: unknown[] }>(
        `/api/projects/${toUrlProjectId(main)}/sessions/${CLAUDE_TREE}`,
      );
      expect(JSON.stringify(messages)).toContain(`asked in ${worktree}`);
    });
  },
);

it("keeps a project hidden that is hidden while its worktree is being added", async () => {
  server = await startServer();
  const links = server.metadata.worktreeLinks;
  const mainId = toUrlProjectId(main);
  const record = links.record.bind(links);
  vi.spyOn(links, "record").mockImplementationOnce(
    (from, to, mayFold, accept) =>
      record(
        from,
        to,
        async (...question) => {
          await server.projects.hideProject(mainId, main);
          return mayFold(...question);
        },
        accept,
      ),
  );
  const add = () => server.request("/api/projects", { path: worktree });
  expect((await add()).status).toBe(200);
  expect(server.projects.isHiddenProjectPath(main)).toBe(true);
  expect(server.projects.getMetadata(mainId)).toBeUndefined();
  expect(links.linkOf(worktree)?.ownerPath).toBe(main);
  // Adding it again shows it, as it does any hidden project.
  expect((await add()).status).toBe(200);
  expect(server.projects.isHiddenProjectPath(main)).toBe(false);
});

it("adds a worktree as itself when it may no longer be filed under its project", async () => {
  server = await startServer();
  const links = server.metadata.worktreeLinks;
  const record = links.record.bind(links);
  vi.spyOn(links, "record").mockImplementationOnce((from, to, _, accept) =>
    record(
      from,
      to,
      () => {
        throw new Error("the user list is loading");
      },
      accept,
    ),
  );
  const added = await server.request("/api/projects", { path: worktree });
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({ project: { path: worktree } });
  expect(server.projects.isAddedProject(toUrlProjectId(worktree))).toBe(true);
  expect(server.projects.isAddedProject(toUrlProjectId(main))).toBe(false);
});
