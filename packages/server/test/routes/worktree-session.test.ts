import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { ClaudeProvider } from "../../src/sdk/providers/claude.js";
import type { StartSessionOptions } from "../../src/sdk/providers/types.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createControllableIterator } from "../process.test-support.js";
import { createApp } from "../setup/create-app.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";

/**
 * A session whose process runs in a linked worktree while YA files it under
 * the main project, through the whole app: Claude keeps its transcript under
 * the worktree, and everything public goes by the main project.
 */
let root: string;
let main: string;
let worktree: string;
let claudeProjects: string;
let storage: DiscoverySqliteService;
let metadata: SessionMetadataService;
let app: ReturnType<typeof createApp>;
let launches: StartSessionOptions[];

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktree-session-")));
  main = join(root, "project");
  worktree = join(root, "project-feature");
  const claudeConfig = join(root, "claude");
  claudeProjects = join(claudeConfig, "projects");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
  await Promise.all([mkdir(main), mkdir(worktree)]);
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
  launches = [];
  const provider = new ClaudeProvider();
  vi.spyOn(provider, "isInstalled").mockResolvedValue(true);
  vi.spyOn(provider, "isAuthenticated").mockResolvedValue(true);
  vi.spyOn(provider, "getAuthStatus").mockResolvedValue({
    installed: true,
    authenticated: true,
    enabled: true,
  });
  vi.spyOn(provider, "startSession").mockImplementation(async (options) => {
    launches.push(options);
    const sessionId = (options.resumeSessionId ?? options.newSessionId)!;
    if (options.newSessionId) await writeTranscript(sessionId, options.cwd);
    const owner = createControllableIterator();
    const queue = new MessageQueue();
    owner.push({
      type: "system",
      subtype: "init",
      session_id: sessionId,
    } as Parameters<typeof owner.push>[0]);
    void (async () => {
      for await (const input of queue)
        owner.push({
          type: "assistant",
          session_id: sessionId,
          user_message_uuid: input.uuid,
          message: { role: "assistant", content: "reply" },
        } as Parameters<typeof owner.push>[0]);
    })();
    return { iterator: owner.iterator, queue, abort: owner.finish };
  });
  app = createApp({
    provider,
    dataDir,
    projectsDir: claudeProjects,
    sessionMetadataService: metadata,
    discoverySqlite: storage,
    projectScanCacheTtlMs: 0,
  });
});

afterEach(async () => {
  for (const process of app.supervisor.getAllProcesses()) await process.abort();
  await app.supervisor.stopBackgroundTasks();
  app.stopNotifications();
  await app.disposeSessionReaders();
  storage.close();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** As Claude does: in the folder named after its working directory. */
async function writeTranscript(sessionId: string, cwd: string) {
  const folder = join(claudeProjects, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(folder, { recursive: true });
  const row = { sessionId, cwd, timestamp: "2026-11-01T00:00:00.000Z" };
  await writeFile(
    join(folder, `${sessionId}.jsonl`),
    `${JSON.stringify({
      ...row,
      type: "user",
      uuid: "11111111-1111-4111-8111-111111111111",
      parentUuid: null,
      message: { role: "user", content: "worktree question" },
    })}\n${JSON.stringify({
      ...row,
      type: "assistant",
      uuid: "22222222-2222-4222-8222-222222222222",
      parentUuid: "11111111-1111-4111-8111-111111111111",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "worktree answer" }],
      },
    })}\n`,
  );
}

function request(path: string, body?: object, method = body ? "POST" : "GET") {
  return app.app.request(
    `/api/projects/${toUrlProjectId(main)}/sessions/${path}`,
    {
      method,
      headers: { "Content-Type": "application/json", "X-Yep-Anywhere": "true" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
}

/** Starts a session in the worktree and waits for its first turn to be saved. */
async function startInWorktree(): Promise<string> {
  const started = await app.supervisor.startSession(
    worktree,
    { text: "worktree question" },
    "default",
    { providerName: "claude" },
    {
      projectId: toUrlProjectId(main),
      worktreePath: worktree,
      requireProviderSessionId: true,
      creation: {
        context: {
          owner: { kind: "superuser" },
          source: { kind: "request", provenance: { surface: "api" } },
        },
        authorize: async () => {},
      },
    },
  );
  if (!("sessionId" in started)) throw new Error("Expected a live process");
  const { sessionId } = started;
  await vi.waitFor(() =>
    expect(
      metadata.creations.projectionForSession(sessionId)?.creation,
    ).toEqual(
      expect.objectContaining({ state: "bound", delivery: "consumed" }),
    ),
  );
  return sessionId;
}

it("files, reads, resumes and refuses a session that runs in a worktree", async () => {
  const projectId = toUrlProjectId(main);
  const sessionId = await startInWorktree();
  const runsInWorktree = async () => {
    const process = app.supervisor.getProcessForSession(sessionId)!;
    expect(process).toMatchObject({ projectId, projectPath: worktree });
    expect(launches.at(-1)?.cwd).toBe(worktree);
    await app.supervisor.abortProcess(process.id);
  };
  const readsHistory = async () => {
    const response = await request(sessionId);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("worktree answer");
    expect(JSON.parse(text).session.projectId).toBe(projectId);
  };
  await runsInWorktree();
  await readsHistory();

  const resumed = await request(`${sessionId}/resume`, { message: "again" });
  expect(resumed.status, await resumed.clone().text()).toBe(200);
  await runsInWorktree();
  const reactivated = await request(`${sessionId}/reactivate`, {});
  expect(reactivated.status, await reactivated.clone().text()).toBe(200);
  await runsInWorktree();
  expect(launches).toHaveLength(3);

  await rm(worktree, { recursive: true });
  await readsHistory();
  for (const [action, body] of [
    ["resume", { message: "without its folder" }],
    ["reactivate", {}],
  ] as const) {
    const refused = await request(`${sessionId}/${action}`, body);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      reason: "project-folder-missing",
      error: expect.stringContaining(worktree),
    });
  }
  expect(launches).toHaveLength(3);
});

it("clones and moves a session whose worktree is gone", async () => {
  const sessionId = await startInWorktree();
  await app.supervisor.abortProcess(
    app.supervisor.getProcessForSession(sessionId)!.id,
  );
  await rm(worktree, { recursive: true });

  const cloned = await request(`${sessionId}/clone`, {});
  expect(cloned.status, await cloned.clone().text()).toBe(200);
  const { sessionId: copy } = (await cloned.json()) as { sessionId: string };
  const read = await request(copy);
  expect(read.status).toBe(200);
  expect(await read.text()).toContain("worktree answer");
  // The copy is a session of the project, not of the worktree.
  expect(metadata.getMetadata(copy)?.worktreePath).toBeUndefined();

  const other = join(root, "other");
  await mkdir(other);
  const otherId = toUrlProjectId(other);
  const moved = await request(
    `${sessionId}/project`,
    { projectId: otherId },
    "PUT",
  );
  expect(moved.status, await moved.clone().text()).toBe(200);
  expect(await moved.json()).toMatchObject({
    projectId: otherId,
    transcriptProjectId: toUrlProjectId(worktree),
  });
  // Filing it elsewhere does not change where it runs.
  expect(metadata.getMetadata(sessionId)).toMatchObject({
    workingProjectId: otherId,
    worktreePath: worktree,
  });
});

/** A session the user started in a real worktree themselves, once listed. */
async function startedByHand(): Promise<string> {
  await rm(worktree, { recursive: true });
  await createRepository(main);
  await addWorktree(main, worktree, "feature");
  const sessionId = "33333333-3333-4333-8333-333333333333";
  await writeTranscript(sessionId, worktree);
  const listed = await app.app.request("/api/projects", {
    headers: { "X-Yep-Anywhere": "true" },
  });
  expect(await listed.json()).toMatchObject({ projects: [{ path: main }] });
  return sessionId;
}

it("resumes a session started in a worktree by hand in that worktree", async () => {
  const sessionId = await startedByHand();

  // Nothing has listed the session yet, as after opening a saved link to it.
  const read = await request(sessionId);
  expect(read.status, await read.clone().text()).toBe(200);
  const resumed = await request(`${sessionId}/resume`, { message: "again" });
  expect(resumed.status, await resumed.clone().text()).toBe(200);
  expect(launches.at(-1)?.cwd).toBe(worktree);
  expect(app.supervisor.getProcessForSession(sessionId)).toMatchObject({
    projectId: toUrlProjectId(main),
    projectPath: worktree,
  });
  // Filing follows the folder, so nothing is saved that could outlast it.
  expect(metadata.getMetadata(sessionId)?.workingProjectId).toBeUndefined();
});

describe("a successor of a session started in a worktree by hand", () => {
  const read = async (response: Response) => {
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return JSON.parse(text) as { sessionId: string; projectId: string };
  };

  /** Listed under the main project, and at work in the worktree from then on. */
  async function continuesInWorktree(successor: string) {
    const projectId = toUrlProjectId(main);
    // The main project's id saved here would outlast the link to it.
    expect(metadata.getMetadata(successor)?.workingProjectId).not.toBe(
      projectId,
    );
    const live = app.supervisor.getProcessForSession(successor);
    if (live) {
      expect(live).toMatchObject({ projectId, projectPath: worktree });
      await app.supervisor.abortProcess(live.id);
    }
    const detail = await request(successor);
    expect(await detail.json()).toMatchObject({
      session: { projectId, worktreePath: worktree },
    });
    await read(await request(`${successor}/resume`, { message: "go on" }));
    expect(launches.at(-1)).toMatchObject({ cwd: worktree });
    expect(app.supervisor.getProcessForSession(successor)).toMatchObject({
      projectId,
      projectPath: worktree,
    });
  }

  it.each([
    ["fork", "fork", {}],
    ["restart as a fork", "restart", { restartMode: "fork" }],
    ["restart with a handoff", "restart", { restartMode: "handoff" }],
  ])("%s", async (_name, action, body) => {
    const sessionId = await startedByHand();
    const result = await read(await request(`${sessionId}/${action}`, body));
    expect(result.projectId).toBe(toUrlProjectId(main));
    expect(result.sessionId).not.toBe(sessionId);
    await continuesInWorktree(result.sessionId);
  });

  it("fork after a summary", async () => {
    const sessionId = await startedByHand();
    vi.spyOn(app.supervisor, "generateSummary").mockResolvedValue({
      text: "Title: Continued\n\nCarry on.",
    } as Awaited<ReturnType<typeof app.supervisor.generateSummary>>);
    const accepted = await request(`${sessionId}/fork-summary`, {
      sourceMessageId: "11111111-1111-4111-8111-111111111111",
    });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const target = await vi.waitFor(
      () => {
        const [object] = metadata.getTranscriptDisplayObjects(sessionId);
        expect(object).toMatchObject({ status: "ready" });
        return (object as { targetSessionId: string }).targetSessionId;
      },
      { timeout: 10_000 },
    );
    await continuesInWorktree(target);
  });
});
