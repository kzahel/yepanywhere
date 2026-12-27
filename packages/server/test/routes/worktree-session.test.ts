import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseYaSessionId,
  type SessionHandoffTarget,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { ClaudeProvider } from "../../src/sdk/providers/claude.js";
import type { StartSessionOptions } from "../../src/sdk/providers/types.js";
import type { SessionLaunchOptions } from "../../src/supervisor/session-launch-contract.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { createControllableIterator } from "../process.test-support.js";
import { openHandoffPlace } from "../../src/routes/session-work-project.js";
import { taskDelivery } from "../../src/routes/task-boundary.js";
import { createApp } from "../setup/create-app.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import { seedSavedMetadata } from "../utils/session-metadata-database.js";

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
let provider: ClaudeProvider;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-worktree-session-")));
  main = join(root, "project");
  worktree = join(root, "project-feature");
  const claudeConfig = join(root, "claude");
  claudeProjects = join(claudeConfig, "projects");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
  await createRepository(main);
  await addWorktree(main, worktree, "feature");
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
  provider = new ClaudeProvider();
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
  app = serve();
});

function serve(maxWorkers?: number) {
  return createApp({
    provider,
    dataDir: join(root, "data"),
    projectsDir: claudeProjects,
    sessionMetadataService: metadata,
    discoverySqlite: storage,
    projectScanCacheTtlMs: 0,
    maxWorkers,
  });
}

async function shutDown() {
  for (const process of app.supervisor.getAllProcesses()) await process.abort();
  await app.supervisor.stopBackgroundTasks();
  app.stopNotifications();
  await app.disposeSessionReaders();
}

afterEach(async () => {
  await shutDown();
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

/** Leaves a repository of its own where the worktree was. */
async function replaceWorktree() {
  await rm(worktree, { recursive: true });
  await createRepository(worktree);
}

/**
 * As it happens behind a wait: another repository takes the worktree's place,
 * and a scan drops the link that said whose worktree it was.
 */
async function replaceAndSweep() {
  await replaceWorktree();
  await vi.waitFor(async () => {
    await app.app.request("/api/projects", {
      headers: { "X-Yep-Anywhere": "true" },
    });
    expect(metadata.worktreeLinks.linkOf(worktree)).toBeUndefined();
  });
}

/** Loses the worktree once a request has reached this step of the supervisor. */
function replaceBefore(
  step: "forkSession" | "cloneSession" | "resumeSession" | "generateSummary",
) {
  const run = app.supervisor[step].bind(app.supervisor) as (
    ...args: unknown[]
  ) => Promise<never>;
  return vi
    .spyOn(app.supervisor, step)
    .mockImplementationOnce(async (...args: unknown[]) => {
      await replaceAndSweep();
      return run(...args);
    });
}

const creation: SessionLaunchOptions["creation"] = {
  context: {
    owner: { kind: "superuser" },
    source: { kind: "request", provenance: { surface: "api" } },
  },
  authorize: async () => {},
};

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
      creation,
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

it("moves a session whose worktree is gone", async () => {
  const sessionId = await startInWorktree();
  await stop(sessionId);
  await rm(worktree, { recursive: true });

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
  const sessionId = "33333333-3333-4333-8333-333333333333";
  await writeTranscript(sessionId, worktree);
  // A scan that began as the app started may not have seen it.
  await vi.waitFor(async () => {
    const listed = await app.app.request("/api/projects", {
      headers: { "X-Yep-Anywhere": "true" },
    });
    expect(await listed.json()).toMatchObject({ projects: [{ path: main }] });
  });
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

/** A session YA started in a real worktree of a listed project. */
async function startedByYa(): Promise<string> {
  const sessionId = await startInWorktree();
  await stop(sessionId);
  await app.app.request("/api/projects", {
    headers: { "X-Yep-Anywhere": "true" },
  });
  return sessionId;
}

/** One YA started in a worktree no scan has linked to its project. */
async function startedByYaUnlinked(): Promise<string> {
  const sessionId = await startInWorktree();
  await stop(sessionId);
  return sessionId;
}

async function stop(sessionId: string) {
  const process = app.supervisor.getProcessForSession(sessionId);
  if (process) await app.supervisor.abortProcess(process.id);
}

async function read<T = { sessionId: string; projectId: string }>(
  response: Response,
): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as T;
}

const worktreePath = (): SessionHandoffTarget => ({
  projectId: toUrlProjectId(main),
  path: worktree,
});
const mainFolder = (): SessionHandoffTarget => ({
  projectId: toUrlProjectId(main),
  path: main,
  deletedWorktreePath: worktree,
});

describe.each([
  { kind: "by hand", start: startedByHand, savesWorktree: false },
  { kind: "by YA", start: startedByYa, savesWorktree: true },
  {
    kind: "by YA, not linked yet",
    start: startedByYaUnlinked,
    savesWorktree: true,
  },
])("a session started in a worktree $kind", ({ start, savesWorktree }) => {
  /** Listed under the main project, and at work in the worktree from then on. */
  async function continuesInWorktree(successor: string) {
    const projectId = toUrlProjectId(main);
    const saved = metadata.getMetadata(successor);
    if (savesWorktree)
      expect(saved).toMatchObject({
        workingProjectId: projectId,
        worktreePath: worktree,
      });
    else {
      // The main project's id saved here would outlast the link to it.
      expect(saved?.workingProjectId).not.toBe(projectId);
      expect(saved?.worktreePath).toBeUndefined();
    }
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
    const history = await request(successor);
    expect(await history.text()).toContain("worktree answer");
  }

  it.each([
    ["fork", "fork", {}],
    ["clone", "clone", {}],
    ["restart as a fork", "restart", { restartMode: "fork" }],
    ["restart with a handoff", "restart", { restartMode: "handoff" }],
    ["handoff of a cold session", "stale-handoff", { message: "next" }],
  ])("stays there after %s", async (_name, action, body) => {
    const sessionId = await start();
    const result = await read(await request(`${sessionId}/${action}`, body));
    // Clone has never answered with a project.
    if (action !== "clone") expect(result.projectId).toBe(toUrlProjectId(main));
    expect(result.sessionId).not.toBe(sessionId);
    await continuesInWorktree(result.sessionId);
    if (action === "stale-handoff") return;
    // A successor's own successor is one of the worktree's sessions too.
    await stop(result.sessionId);
    const next = await read(await request(`${result.sessionId}/fork`, {}));
    await continuesInWorktree(next.sessionId);
  });

  it("stays there after a fork after a summary", async () => {
    const sessionId = await start();
    const summarize = vi
      .spyOn(app.supervisor, "generateSummary")
      .mockResolvedValue({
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
    expect(summarize.mock.calls[0]?.[1]).toMatchObject({ cwd: worktree });
    await continuesInWorktree(target);
  });

  it.each([
    ["deleted", () => rm(worktree, { recursive: true })],
    ["replaced", replaceWorktree],
    ["replaced and unlinked", replaceAndSweep],
  ])(
    "makes no fork when the worktree is %s during its summary",
    async (_name, lose) => {
      const sessionId = await start();
      let finish = (_summary: { text: string }) => {};
      const summarize = vi
        .spyOn(app.supervisor, "generateSummary")
        .mockReturnValue(
          new Promise((resolve) => {
            finish = resolve as typeof finish;
          }),
        );
      const accepted = await request(`${sessionId}/fork-summary`, {
        sourceMessageId: "11111111-1111-4111-8111-111111111111",
      });
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      await vi.waitFor(() => expect(summarize).toHaveBeenCalled());
      const copy = vi.spyOn(provider, "forkSession");
      const before = launches.length;

      await lose();
      finish({ text: "Title: Continued\n\nCarry on." });
      await vi.waitFor(() =>
        expect(metadata.getTranscriptDisplayObjects(sessionId)).toEqual([
          expect.objectContaining({
            status: "error",
            error: expect.stringContaining(
              `no longer a linked worktree of the project: ${worktree}`,
            ),
          }),
        ]),
      );
      expect(copy).not.toHaveBeenCalled();
      expect(launches).toHaveLength(before);
    },
  );

  it.each([
    { state: "stays", lose: async () => {}, outcome: "bound", starts: 1 },
    {
      state: "is still the project's",
      lose: replaceWorktree,
      outcome: "failed",
      starts: 0,
    },
    {
      state: "is remembered as the project's",
      lose: replaceAndSweep,
      outcome: "failed",
      starts: 0,
    },
  ])(
    "starts a queued handoff only while its worktree $state",
    async ({ lose, outcome, starts }) => {
      const sessionId = await start();
      await shutDown();
      app = serve(1);
      const busy = await app.supervisor.startSession(
        main,
        { text: "busy" },
        "default",
        { providerName: "claude" },
        { creation },
      );
      if (!("sessionId" in busy)) throw new Error("Expected a live process");
      const admit = vi.spyOn(metadata.creations, "admit");
      const queued = await request(`${sessionId}/stale-handoff`, {
        message: "next",
      });
      expect(queued.status, await queued.clone().text()).toBe(202);
      const before = launches.length;

      await lose();
      await app.supervisor.abortProcess(busy.id);
      const successor = admit.mock.results[0]?.value.sessionId;
      await vi.waitFor(() =>
        expect(metadata.creations.statusForSession(successor)?.state).toBe(
          outcome,
        ),
      );
      expect(launches).toHaveLength(before + starts);
    },
  );

  it.each([
    ["fork", {}, "forkSession"],
    ["clone", {}, "cloneSession"],
    ["restart", { restartMode: "fork" }, "forkSession"],
    // Copied in time, but not started in time.
    ["restart", { restartMode: "fork" }, "resumeSession"],
  ] as const)(
    "refuses %s %j when its worktree is replaced before %s",
    async (action, body, step) => {
      const sessionId = await start();
      const copy = vi.spyOn(provider, "forkSession");
      const reached = replaceBefore(step);
      const before = launches.length;

      const refused = await request(`${sessionId}/${action}`, body);
      expect(reached).toHaveBeenCalled();
      expect([refused.status, await refused.json()]).toEqual([
        409,
        expect.objectContaining({
          error: expect.stringContaining(
            `no longer a linked worktree of the project: ${worktree}`,
          ),
          sessionId: expect.any(String),
        }),
      ]);
      expect(copy).toHaveBeenCalledTimes(step === "resumeSession" ? 1 : 0);
      expect(launches).toHaveLength(before);
    },
  );

  describe("whose folder is replaced after its copy for a summary is made", () => {
    const lost = expect.stringContaining(
      "no longer a linked worktree of the project",
    );

    it("is not retitled", async () => {
      const sessionId = await start();
      const summarize = vi.spyOn(provider, "generateSummary");
      replaceBefore("generateSummary");
      const refused = await request(`${sessionId}/retitle`, {});
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: lost });
      expect(summarize).not.toHaveBeenCalled();
    });

    it("is not summarized for a fork", async () => {
      const sessionId = await start();
      const summarize = vi.spyOn(provider, "generateSummary");
      replaceBefore("generateSummary");
      const accepted = await request(`${sessionId}/fork-summary`, {
        sourceMessageId: "11111111-1111-4111-8111-111111111111",
      });
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      await vi.waitFor(() =>
        expect(metadata.getTranscriptDisplayObjects(sessionId)).toEqual([
          expect.objectContaining({ status: "error", error: lost }),
        ]),
      );
      expect(summarize).not.toHaveBeenCalled();
    });
  });

  it.each([
    { change: "deleted", previewed: worktreePath, now: mainFolder },
    { change: "restored", previewed: mainFolder, now: worktreePath },
  ])(
    "asks again when the worktree is $change after a handoff's preview",
    async ({ change, previewed, now }) => {
      const sessionId = await start();
      await read(await request(`${sessionId}/resume`, { message: "work" }));
      const away = join(root, "away");
      const remove = () => rename(worktree, away);
      const restore = () => rename(away, worktree);
      if (change === "restored") await remove();
      const preview = await read<{ handoffTarget: SessionHandoffTarget }>(
        await request(`${sessionId}/restart/handoff`),
      );
      expect(preview.handoffTarget).toEqual(previewed());
      await (change === "restored" ? restore : remove)();

      const interrupt = vi.spyOn(app.supervisor, "interruptProcess");
      const before = launches.length;
      const restart = (expectedHandoffTarget: SessionHandoffTarget) =>
        request(`${sessionId}/restart`, {
          handoffText: "my edits",
          expectedHandoffTarget,
        });
      const refused = await restart(preview.handoffTarget);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        code: "handoff_target_changed",
        error: expect.stringContaining(now().path),
        handoffTarget: now(),
      });
      expect(launches).toHaveLength(before);
      // The session it would have replaced keeps running.
      expect(interrupt).not.toHaveBeenCalled();
      expect(app.supervisor.getProcessForSession(sessionId)).toMatchObject({
        isTerminated: false,
      });

      // Agreeing to the folder the refusal names starts it there.
      await read(await restart(now()));
      expect(launches).toHaveLength(before + 1);
      expect(launches.at(-1)?.cwd).toBe(now().path);
    },
  );

  it("does not take an unreadable worktree for a deleted one", async () => {
    const sessionId = await start();
    await rm(worktree, { recursive: true });
    // A link to itself fails with ELOOP: neither a folder nor known to be gone.
    await symlink(worktree, worktree);
    const before = launches.length;
    for (const response of [
      await request(`${sessionId}/restart/handoff`),
      await request(`${sessionId}/restart`, {}),
      await request(`${sessionId}/fork`, {}),
    ]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: expect.stringContaining(worktree),
      });
    }
    expect(launches).toHaveLength(before);
  });

  it("is retitled there", async () => {
    const sessionId = await start();
    const summarize = vi
      .spyOn(app.supervisor, "generateSummary")
      .mockResolvedValue({ text: "A better title" } as Awaited<
        ReturnType<typeof app.supervisor.generateSummary>
      >);
    const { generatorSessionId } = await read<{ generatorSessionId: string }>(
      await request(`${sessionId}/retitle`, {}),
    );
    expect(summarize.mock.calls[0]?.[1]).toMatchObject({ cwd: worktree });
    await continuesInWorktree(generatorSessionId);
  });

  it("hands off to the main project once the worktree is deleted", async () => {
    const projectId = toUrlProjectId(main);
    const sessionId = await start();
    const alive = await read<{ handoff: string; handoffTarget: object }>(
      await request(`${sessionId}/restart/handoff`),
    );
    expect(alive.handoffTarget).toEqual({ projectId, path: worktree });
    expect(alive.handoff).not.toContain("Source worktree");

    await rm(worktree, { recursive: true });
    const before = launches.length;
    for (const [action, body] of [
      ["fork", {}],
      ["clone", {}],
      ["restart", { restartMode: "fork" }],
      ["stale-handoff", { message: "next" }],
      ["fork-summary", { sourceMessageId: "11111111" }],
      ["retitle", {}],
      // The summary that shows whose session it is needs the folder too.
      ...(savesWorktree
        ? [["bang-commands", { command: "pwd" }] as const]
        : []),
    ] as const) {
      const refused = await request(`${sessionId}/${action}`, body);
      expect([action, refused.status, await refused.json()]).toEqual([
        action,
        409,
        {
          reason: "project-folder-missing",
          error: expect.stringContaining(worktree),
        },
      ]);
    }
    expect(launches).toHaveLength(before);

    const handoffTarget = {
      projectId,
      path: main,
      deletedWorktreePath: worktree,
    };
    const preview = await read<{ handoff: string }>(
      await request(`${sessionId}/restart/handoff`),
    );
    expect(preview).toMatchObject({ handoffTarget });
    expect(preview.handoff).toContain("worktree answer");
    expect(preview.handoff).toContain(`- Project path: ${main}\n`);
    expect(
      preview.handoff
        .split("\n")
        .find((line) => line.startsWith("- Source worktree (deleted")),
    ).toContain(worktree);
    const restarted = await read(await request(`${sessionId}/restart`, {}));
    expect(restarted).toMatchObject({ projectId, handoffTarget });
    expect(launches).toHaveLength(before + 1);
    expect(launches.at(-1)).toMatchObject({ cwd: main });
    expect(launches.at(-1)?.resumeSessionId).toBeUndefined();
    const successor = metadata.getMetadata(restarted.sessionId);
    expect(successor?.worktreePath).toBeUndefined();
    expect(
      app.supervisor.getProcessForSession(restarted.sessionId),
    ).toMatchObject({ projectId, projectPath: main });
    // The new session belongs to the main project like any other.
    await stop(restarted.sessionId);
    await read(await request(`${restarted.sessionId}/fork`, {}));

    await rm(main, { recursive: true });
    for (const response of [
      await request(`${sessionId}/restart/handoff`),
      await request(`${sessionId}/restart`, {}),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: expect.any(String) });
    }
  });
});

it("leaves the source running when another folder took its worktree's place", async () => {
  const sessionId = await startedByYa();
  await read(await request(`${sessionId}/resume`, { message: "work" }));
  const interrupt = vi.spyOn(app.supervisor, "interruptProcess");
  const before = launches.length;
  await replaceWorktree();
  for (const restartMode of ["handoff", "fork"]) {
    const refused = await request(`${sessionId}/restart`, { restartMode });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      code: "worktree_unavailable",
      error: expect.stringContaining(worktree),
    });
  }
  // Refused at once, not after agreeing to a folder nothing can start in.
  const agreed = await request(`${sessionId}/restart`, {
    expectedHandoffTarget: mainFolder(),
  });
  expect(agreed.status).toBe(409);
  expect(await agreed.json()).toMatchObject({ code: "worktree_unavailable" });
  expect(interrupt).not.toHaveBeenCalled();
  expect(launches).toHaveLength(before);
});

it.each([
  { state: "is there", lose: async () => {}, outcome: "bound", starts: 1 },
  {
    state: "was replaced",
    lose: replaceWorktree,
    outcome: "failed",
    starts: 0,
  },
])(
  "clears a session whose worktree was never linked: $state",
  async ({ lose, outcome, starts }) => {
    const sessionId = await startedByYaUnlinked();
    await shutDown();
    app = serve(1);
    const busy = await app.supervisor.startSession(
      main,
      { text: "busy" },
      "default",
      { providerName: "claude" },
      { creation },
    );
    if (!("sessionId" in busy)) throw new Error("Expected a live process");
    expect(metadata.worktreeLinks.linkOf(worktree)).toBeUndefined();
    const before = launches.length;
    const cleared = await taskDelivery(
      app.supervisor,
      metadata,
      async () => {},
    )({
      sessionId,
      projectId: toUrlProjectId(main),
      projectPath: main,
      settings: { providerName: "claude" },
      message: { text: "/clear\nNext task" },
      task: {
        body: "Next task",
        action: "clear",
        turn: 0,
        above: { tokens: 0 },
      },
      authorize: () => {},
      allowClear: true,
    });

    await lose();
    await app.supervisor.abortProcess(busy.id);
    await vi.waitFor(() =>
      expect(
        metadata.creations.statusForSession(parseYaSessionId(cleared.sessionId))
          ?.state,
      ).toBe(outcome),
    );
    expect(launches).toHaveLength(before + starts);
  },
);

/** Files a session under a new project that is not the worktree's. */
async function moveToOther(sessionId: string) {
  const other = join(root, "other");
  await mkdir(other);
  const projectId = toUrlProjectId(other);
  await read(await request(`${sessionId}/project`, { projectId }, "PUT"));
  const inOther = (path: string, body?: object) =>
    app.app.request(`/api/projects/${projectId}/sessions/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "X-Yep-Anywhere": "true" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { other, projectId, inOther };
}

it.each([
  ["the session YA started there", false],
  // A copy also records the folder it was made in, as a sandbox path.
  ["a fork of it", true],
])(
  "starts the successors of %s where it was moved",
  async (_name, forkFirst) => {
    let sessionId = await startedByYa();
    if (forkFirst) {
      ({ sessionId } = await read(await request(`${sessionId}/fork`, {})));
      expect(metadata.getMetadata(sessionId)).toMatchObject({
        sandboxLevel: "none",
        sandboxProjectPath: worktree,
      });
    }
    const { other, projectId, inOther } = await moveToOther(sessionId);

    for (const [action, body] of [
      ["fork", {}],
      ["clone", {}],
      ["restart", { restartMode: "fork" }],
      ["restart", { restartMode: "handoff" }],
    ] as const) {
      const result = await read(await inOther(`${sessionId}/${action}`, body));
      // Clone has never answered with a project.
      if (action !== "clone") expect(result.projectId).toBe(projectId);
      const saved = metadata.getMetadata(result.sessionId);
      expect(saved?.worktreePath).toBeUndefined();
      expect(saved?.sandboxProjectPath ?? other).toBe(other);
      if (action !== "restart")
        await read(
          await inOther(`${result.sessionId}/resume`, { message: "on" }),
        );
      expect(launches.at(-1)?.cwd).toBe(other);
      await stop(result.sessionId);
    }
  },
);

it("hands off a moved sandboxed session where it was moved once its worktree is deleted", async () => {
  const sessionId = await startedByYa();
  await seedSavedMetadata(metadata, sessionId, {
    sandboxLevel: "project-write",
    sandboxProjectPath: worktree,
  });
  const { other, projectId, inOther } = await moveToOther(sessionId);
  const deps = {
    scanner: app.scanner,
    sessionMetadataService: metadata,
    // Where it started is saved, so no transcript is searched for.
    readerFactory: vi.fn(),
  };
  // Its sandbox keeps the worktree, wherever the session is listed.
  expect(await openHandoffPlace(deps, sessionId, projectId)).toMatchObject({
    folder: worktree,
  });

  await rm(worktree, { recursive: true });
  expect(await openHandoffPlace(deps, sessionId, projectId)).toMatchObject({
    projectId,
    folder: other,
    target: { projectId, path: other, deletedWorktreePath: worktree },
  });
  const refused = await inOther(`${sessionId}/fork`, {});
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    reason: "project-folder-missing",
  });
});
