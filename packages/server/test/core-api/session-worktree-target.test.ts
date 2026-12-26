import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  parseYaSessionId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import type { ApiReceipt } from "../../src/core-api/command-contracts.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import type {
  ApiPrincipal,
  PeerPrincipal,
} from "../../src/core-api/peer-policy.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { encodeProjectId } from "../../src/projects/paths.js";
import type { WorktreeFoldPolicy } from "../../src/projects/project-worktree-links.js";
import type { StartSessionOptions } from "../../src/sdk/providers/types.js";
import { createUploadRoutes } from "../../src/routes/upload.js";
import { taskDelivery } from "../../src/routes/task-boundary.js";
import type { AgentAuthRouter } from "../../src/services/AgentAuthRouter.js";
import { routerCreditsRequired } from "../../src/services/agent-auth-router-control.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import {
  MessageQueue,
  type QueuedSDKUserMessage,
} from "../../src/sdk/messageQueue.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { getProjectAttachmentUploadDir } from "../../src/uploads/manager.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { createControllableIterator } from "../process.test-support.js";
import { createApp } from "../setup/create-app.js";
import { apiCommand } from "../support/api-command-request.js";
import { controlledProvider } from "../support/scripted-provider.js";
import {
  addWorktree,
  createRepository,
  git,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

const posixIt = it.skipIf(process.platform === "win32");
const server = "/v0/servers/self";
const cleanups: (() => Promise<unknown>)[] = [];
let root: string;
let main: string;
let worktree: string;
let launches: StartSessionOptions[];
let inputs: QueuedSDKUserMessage[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-v0-worktree-")));
  main = await createRepository(join(root, "project"));
  worktree = await addWorktree(main, join(root, "project-feature"), "feature");
  launches = [];
  inputs = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  closeTestDiscoveryDatabases();
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Claude's adapter boundary; `started` stands in for what the CLI writes. */
function scriptedProvider(
  started: (options: StartSessionOptions) => Promise<void> = async () => {},
) {
  return controlledProvider({
    async startSession(options) {
      launches.push(options);
      await started(options);
      const sessionId = (options.resumeSessionId ?? options.newSessionId)!;
      const native = createControllableIterator();
      const queue = new MessageQueue();
      void (async () => {
        for await (const input of queue) {
          inputs.push(input);
          options.onNativeInputConsumed?.(sessionId, input.uuid!);
        }
      })();
      native.push({ type: "system", subtype: "init", session_id: sessionId });
      return {
        queue,
        iterator: native.iterator,
        abort: async () => native.finish(),
      };
    },
  });
}

it("starts, lists and resumes a session in a named worktree through the whole app", async () => {
  const claudeConfig = join(root, "claude");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);
  const dataDir = join(root, "data");
  const projectId = encodeProjectId(main);
  const metadata = createTestSessionMetadataService(dataDir);
  const projects = new ProjectMetadataService({ dataDir });
  const settings = new ServerSettingsService({ dataDir });
  await Promise.all([
    metadata.initialize(),
    projects.initialize(),
    settings.initialize(),
  ]);
  await projects.addProject(projectId, main);
  await settings.updateSettings({ agentApiManagementEnabled: true });
  const eventBus = new EventBus();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  cleanups.push(async () => release());
  const { app, supervisor, ...instance } = createApp({
    provider: scriptedProvider(async ({ newSessionId, cwd }) => {
      if (!newSessionId) return;
      await held;
      const folder = join(
        claudeConfig,
        "projects",
        cwd.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      await mkdir(folder, { recursive: true });
      const path = join(folder, `${newSessionId}.jsonl`);
      await writeFile(
        path,
        `${JSON.stringify({
          type: "user",
          uuid: "11111111-1111-4111-8111-111111111111",
          parentUuid: null,
          sessionId: newSessionId,
          cwd,
          timestamp: "2026-12-26T00:00:00.000Z",
          message: { role: "user", content: "Work here" },
        })}\n`,
      );
      // As the provider's own watcher reports it.
      eventBus.emit({
        type: "file-change",
        provider: "claude",
        path,
        relativePath: relative(join(claudeConfig, "projects"), path),
        changeType: "create",
        timestamp: new Date().toISOString(),
        fileType: "session",
      });
    }),
    dataDir,
    projectsDir: join(claudeConfig, "projects"),
    eventBus,
    sessionMetadataService: metadata,
    projectMetadataService: projects,
    serverSettingsService: settings,
    authDisabled: true,
    externalSessionsEnabled: false,
    projectScanCacheTtlMs: 0,
  });
  cleanups.push(() => instance.disposeSessionReaders());
  // The server mounts these beside the app, once it has its WebSocket upgrade.
  const storagePolicy = new ProjectStoragePolicy({
    dataDir,
    getMode: () => "app-data",
  });
  app.route(
    "/api",
    createUploadRoutes({
      scanner: instance.scanner,
      upgradeWebSocket: () => async () => new Response(),
      storagePolicy,
      sessionMetadataService: metadata,
    }),
  );
  const headers = { "X-Yep-Anywhere": "true" };
  const get = async (path: string) => {
    const response = await app.request(path, { headers });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const post = (path: string, body: object) => {
    const command = apiCommand(body);
    return app.request(path, {
      ...command,
      method: "POST",
      headers: { ...command.headers, ...headers },
    });
  };
  const settle = (receiptId: string) =>
    vi.waitFor(async () => {
      const receipt = await get(`${server}/receipts/${receiptId}`);
      expect(["accepted", "failed"]).toContain(receipt.state);
      return receipt as ApiReceipt;
    });

  expect(await get(`${server}/capabilities`)).toMatchObject({
    createSessionWorktree: true,
  });
  const operation = (await get("/v0/schema?operation=createSession")).paths[
    "/v0/servers/{serverId}/sessions"
  ].post;
  expect(
    operation.requestBody.content["application/json"].schema.properties
      .worktreePath,
  ).toMatchObject({ type: "string", minLength: 1, maxLength: 4096 });
  const help = await app.request("/v0/help?operation=createSession", {
    headers,
  });
  expect(await help.text()).toContain("createSessionWorktree");

  const bytes = Buffer.from("attached notes");
  const uploaded = await post(
    `${server}/projects/${projectId}/attachments?offset=0`,
    {
      requestId: "worktree-upload",
      name: "notes.txt",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      data: bytes.toString("base64"),
    },
  );
  const { attachmentId } = await uploaded.json();
  // Windows keeps the path it was given, so only elsewhere may a link name it.
  let requested = worktree;
  if (process.platform !== "win32") {
    requested = join(root, "link-to-feature");
    await symlink(worktree, requested);
  }
  const body = {
    requestId: "worktree-create",
    projectId,
    worktreePath: requested,
    provider: "claude",
    prompt: "Work here",
    attachmentIds: [attachmentId],
  };
  const created = await post(`${server}/sessions`, body);
  expect(created.status, await created.clone().text()).toBe(202);
  const { id } = await created.json();
  const reserved = await vi.waitFor(async () => {
    const { sessionId } = await get(`${server}/receipts/${id}`);
    expect(sessionId).toBeTypeOf("string");
    return sessionId;
  });
  const launching = await get(`${server}/sessions/${reserved}`);
  expect(launching).toMatchObject({ state: "launching", projectId });
  expect(launching).not.toHaveProperty("worktreePath");
  release();
  const accepted = await settle(id);
  expect(accepted).toMatchObject({ state: "accepted", projectId });
  const sessionId = parseYaSessionId(accepted.sessionId!);

  expect(launches.at(-1)?.cwd).toBe(worktree);
  expect(metadata.getMetadata(sessionId)).toMatchObject({
    workingProjectId: projectId,
    worktreePath: worktree,
  });
  // The launch itself links the worktree, before any scan names the folder.
  await vi.waitFor(() =>
    expect(metadata.worktreeLinks.linkOf(worktree)?.ownerPath).toBe(main),
  );
  const [attached] =
    metadata.creations.getForSession(sessionId)!.request!.attachments!.files;
  expect(attached).toMatchObject({ originalName: "notes.txt" });
  await vi.waitFor(() => expect(inputs).toHaveLength(1));
  const [, file] = /\(<([^>]+notes\.txt)>\)/.exec(
    String(inputs[0]!.message.content),
  )!;
  expect(await readFile(file!, "utf8")).toBe("attached notes");
  expect(dirname(file!)).toBe(
    await getProjectAttachmentUploadDir(worktree, sessionId, storagePolicy),
  );

  // A client asks for it by the project the session is listed under.
  const served = await app.request(
    `/api/projects/${projectId}/sessions/${sessionId}/upload/${encodeURIComponent(basename(file!))}`,
    { headers },
  );
  expect(served.status, await served.clone().text()).toBe(200);
  expect(await served.text()).toBe("attached notes");

  const expected = { id: sessionId, projectId, worktreePath: worktree };
  const stop = () => supervisor.abortSessionWithVerification(sessionId);
  const isListed = async () => {
    await vi.waitFor(async () =>
      expect((await get(`${server}/sessions`)).items).toEqual([
        expect.objectContaining(expected),
      ]),
    );
    expect(await get(`${server}/sessions/${sessionId}`)).toMatchObject(
      expected,
    );
    expect((await get(`${server}/projects`)).items).toEqual([
      expect.objectContaining({ id: projectId }),
    ]);
  };
  await isListed();
  await stop();
  await isListed();

  const resume = async (requestId: string) => {
    const response = await post(`${server}/sessions/${sessionId}/resume`, {
      requestId,
      prompt: "Go on",
    });
    expect(response.status, await response.clone().text()).toBe(202);
    return settle((await response.json()).id);
  };
  expect(await resume("worktree-resume")).toMatchObject({ state: "accepted" });
  expect(launches.at(-1)).toMatchObject({
    cwd: worktree,
    resumeSessionId: sessionId,
  });
  expect(supervisor.getProcessForSession(sessionId)).toMatchObject({
    projectId,
    projectPath: worktree,
  });
  await stop();

  await rm(worktree, { recursive: true });
  const refused = await resume("worktree-resume-gone");
  expect(refused.state).toBe("failed");
  expect(refused.failure?.message).toContain("project-folder-missing");
  expect(refused.failure?.message).toContain(worktree);
  expect(launches).toHaveLength(2);
  await isListed();

  // A retry names the request as sent, whatever became of the worktree.
  expect(await (await post(`${server}/sessions`, body)).json()).toMatchObject({
    id,
  });
  for (const worktreePath of [main, undefined])
    expect(
      (await post(`${server}/sessions`, { ...body, worktreePath })).status,
    ).toBe(409);

  const target = { projectId, provider: "claude", prompt: "Work in main" };
  const inMain = await post(`${server}/sessions`, {
    ...target,
    requestId: "main-create",
  });
  const { sessionId: mainId } = await settle((await inMain.json()).id);
  const namesNoWorktree = async () => {
    const row = await vi.waitFor(async () => {
      const { items } = await get(`${server}/sessions`);
      const found = items.find((item: { id: string }) => item.id === mainId);
      expect(found).toMatchObject({ projectId });
      return found;
    });
    expect(row).not.toHaveProperty("worktreePath");
    expect(await get(`${server}/sessions/${mainId}`)).not.toHaveProperty(
      "worktreePath",
    );
  };
  await namesNoWorktree();
  await supervisor.abortSessionWithVerification(mainId!);
  await namesNoWorktree();

  const schedule = (requestId: string, extra: object) =>
    post(`${server}/schedules`, {
      requestId,
      name: "Later",
      reason: "User asked: work on this next year",
      when: {
        kind: "once",
        at: new Date(Date.now() + 86_400_000).toISOString(),
      },
      target: { kind: "new_session", ...target, ...extra },
    });
  const unscheduled = await schedule("worktree-schedule", {
    worktreePath: worktree,
  });
  expect(unscheduled.status).toBe(400);
  expect(await unscheduled.json()).toMatchObject({
    error: { code: "invalid_request" },
  });
  expect((await schedule("main-schedule", {})).status).toBe(202);
});

/** The command path with a chosen caller, one worker and one granted project. */
async function setup({
  projectPath = main,
  mayFoldWorktree,
  maxQueueSize,
  routerLaunch,
}: {
  projectPath?: string;
  mayFoldWorktree?: WorktreeFoldPolicy;
  maxQueueSize?: number;
  routerLaunch?: () => Promise<undefined>;
} = {}) {
  const dataDir = join(root, "data");
  const metadata = createTestSessionMetadataService(dataDir);
  await metadata.initialize();
  const supervisor = new Supervisor({
    provider: scriptedProvider(),
    ...(routerLaunch
      ? {
          agentAuthRouter: {
            launch: routerLaunch,
            validateSessionSettings: () => {},
            switchedAway: () => false,
            cancel: async () => {},
          } as unknown as AgentAuthRouter,
        }
      : {}),
    sessionMetadataService: metadata,
    maxWorkers: 1,
    maxQueueSize,
    idlePreemptThresholdMs: 60_000,
  });
  const store = new ApiReceiptStore(openTestDiscoveryDatabase(dataDir));
  const commands = new SessionCommands(
    "target",
    store,
    nativeSessionCommandOwner({
      supervisor,
      creations: metadata.creations,
      sessionMetadataService: metadata,
      globalInstructions: () => undefined,
      projectDirectoryExists: (path) =>
        stat(path).then(
          (entry) => entry.isDirectory(),
          () => false,
        ),
      taskDelivery: taskDelivery(supervisor, metadata, async () => {}),
      mayFoldWorktree,
      recordWorktree: (path, owner) =>
        metadata.worktreeLinks.record(path, owner, () => true),
    }),
    () => true,
  );
  const projectId = encodeProjectId(projectPath);
  const otherId = encodeProjectId(join(root, "other"));
  const core = new CoreApi("target", {
    commands,
    mayFoldWorktree,
    projects: async () => ({
      items: [
        { id: projectId, name: "Project", path: projectPath },
        { id: otherId, name: "Other", path: join(root, "other") },
      ],
    }),
    providers: async () => [
      {
        id: "claude",
        name: "Claude",
        supportsSteering: true,
        supportsPermissionMode: true,
      },
    ],
    sessions: async () => ({
      items: created.map((id) => ({
        id,
        projectId: metadata.getMetadata(id)!.workingProjectId!,
        provider: "claude",
        title: null,
        updatedAt: "",
        state: supervisor.getProcessForSession(id) ? "in-turn" : "not-running",
      })),
    }),
  });
  const created: string[] = [];
  cleanups.push(async () => {
    commands.close();
    for (const { id } of supervisor.getQueueInfo())
      supervisor.cancelQueuedRequest(id);
    await commands.idle();
    for (const process of supervisor.getAllProcesses())
      await supervisor.abortProcess(process.id);
    await supervisor.stopBackgroundTasks();
    store.close();
  });
  let requests = 0;
  const settled = async (receipt: unknown) => {
    await commands.idle();
    return store.get((receipt as ApiReceipt).id)!;
  };
  return {
    metadata,
    projectId,
    otherId,
    store,
    supervisor,
    async create(
      worktreePath: string,
      caller: ApiPrincipal = SUPERUSER,
      project: string = projectId,
    ) {
      const receipt = await core.read("createSession", caller, {
        body: {
          requestId: `worktree-${++requests}`,
          projectId: project,
          worktreePath,
          provider: "claude",
          prompt: "Work here",
        },
      });
      const outcome = await settled(receipt);
      if (outcome.sessionId) created.push(outcome.sessionId);
      return outcome;
    },
    stop: (sessionId: string | null) =>
      supervisor.abortSessionWithVerification(sessionId!),
    resume: async (
      sessionId: string,
      caller: ApiPrincipal = SUPERUSER,
      prompt = "Go on",
    ) =>
      settled(
        await core.read("resumeSession", caller, {
          sessionId,
          body: { requestId: `worktree-${++requests}`, prompt },
        }),
      ),
  };
}

const refusal = {
  code: "invalid_request",
  status: 400,
  message: expect.stringContaining("linked Git worktree"),
};

it("refuses every folder that is not a linked worktree of the project", async () => {
  const other = await createRepository(join(root, "other"));
  const plain = join(root, "plain");
  const forged = join(root, "forged");
  await Promise.all([mkdir(plain), mkdir(forged)]);
  // Claims the real worktree's registration, which names another folder.
  await writeFile(
    join(forged, ".git"),
    await readFile(join(worktree, ".git"), "utf8"),
  );
  await git(main, "submodule", "add", "-q", other, "lib");
  const bare = join(root, "bare.git");
  await git(main, "clone", "-q", "--bare", main, bare);
  const f = await setup();
  for (const path of [
    main,
    plain,
    forged,
    other,
    bare,
    join(main, "lib"),
    join(root, "missing"),
    join(worktree, ".git"),
    join(worktree, "packages"),
    await addWorktree(other, join(root, "other-feature"), "feature"),
    await addWorktree(bare, join(root, "bare-feature"), "bare-feature"),
    "project-feature",
    "../project-feature",
    `${worktree}\0`,
  ])
    await expect(f.create(path), path).rejects.toMatchObject(refusal);
  expect(launches).toHaveLength(0);
  expect(f.metadata.worktreeLinks.list()).toEqual([]);
});

posixIt(
  "follows links before it decides, and never out of the worktree",
  async () => {
    const other = await createRepository(join(root, "other"));
    const app = join("packages", "app");
    const f = await setup({ projectPath: join(main, app) });
    const outside = join(root, "outside");
    await symlink(join(other, app), outside);
    await expect(f.create(outside)).rejects.toMatchObject(refusal);
    // The project is a subfolder, so its worktree folder is that subfolder.
    await expect(f.create(worktree)).rejects.toMatchObject(refusal);
    const escaped = join(root, "project-escaped");
    await addWorktree(main, escaped, "escaped");
    await rm(join(escaped, app), { recursive: true });
    await symlink(join(other, app), join(escaped, app));
    await expect(f.create(join(escaped, app))).rejects.toMatchObject(refusal);

    expect(await f.create(join(worktree, app))).toMatchObject({
      state: "accepted",
      projectId: f.projectId,
    });
    expect(launches.map(({ cwd }) => cwd)).toEqual([join(worktree, app)]);
  },
);

it("refuses a worktree that access rules keep a project of its own", async () => {
  let answer: () => boolean = () => false;
  const f = await setup({ mayFoldWorktree: async () => answer() });
  await expect(f.create(worktree)).rejects.toMatchObject(refusal);
  answer = () => {
    throw new Error("undecided");
  };
  await expect(f.create(worktree)).rejects.toMatchObject(refusal);
  answer = () => true;
  expect(await f.create(worktree)).toMatchObject({ state: "accepted" });
});

const peer = (projects: string[]): PeerPrincipal => ({
  kind: "peer",
  serverId: "source",
  credentialId: "fixture-credential",
  projects,
  operations: ["createSession", "resumeSession", "session"],
  sourceSessionId: null,
  sourceLaunchId: null,
  signal: new AbortController().signal,
  assertActive() {},
});

it("confines a peer to worktrees of the projects it was granted", async () => {
  const other = await createRepository(join(root, "other"));
  const otherWorktree = await addWorktree(
    other,
    join(root, "other-feature"),
    "feature",
  );
  const f = await setup();
  const caller = peer([f.projectId]);
  const told = await Promise.all(
    [otherWorktree, join(root, "missing")].map((path) =>
      f.create(path, caller).catch((error: Error) => error.message),
    ),
  );
  // The same words for a folder that exists and one that does not.
  expect(told[0]).toBe(told[1]);
  expect(told[0]).not.toContain(root);
  await expect(
    f.create(otherWorktree, caller, f.otherId),
  ).rejects.toMatchObject({ code: "project_not_found" });
  await expect(
    f.create(worktree, {
      kind: "limited",
      username: "reader",
      grants: {
        ...EMPTY_LIMITED_USER_GRANTS,
        newSessionProjects: [f.projectId],
      },
      locked: true,
      switched: false,
      via: "direct",
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect(launches).toHaveLength(0);

  expect(await f.create(worktree, caller)).toMatchObject({
    state: "accepted",
    projectId: f.projectId,
  });
  expect(launches.map(({ cwd }) => cwd)).toEqual([worktree]);
});

it.each([
  "removed",
  "replaced by a folder",
  "replaced by a link to another worktree",
] as const)(
  "refuses a queued peer launch whose worktree was %s",
  async (change) => {
    if (process.platform === "win32" && change.includes("link")) return;
    const second = await addWorktree(main, join(root, "second"), "second");
    const f = await setup();
    const caller = peer([f.projectId]);
    const running = await f.create(second, caller);
    const queued = await f.create(worktree, caller);
    expect(queued).toMatchObject({ state: "queued" });

    await rm(worktree, { recursive: true });
    if (change === "replaced by a folder") await mkdir(worktree);
    if (change === "replaced by a link to another worktree")
      await symlink(second, worktree);
    await f.supervisor.abortSessionWithVerification(running.sessionId!);

    await vi.waitFor(() =>
      expect(f.store.get(queued.id)).toMatchObject({
        state: "failed",
        delivery: "unknown",
        failure: {
          code: "worktree_unavailable",
          message: expect.stringContaining(worktree),
        },
      }),
    );
    expect(
      f.metadata.creations.getForSession(parseYaSessionId(queued.sessionId!))
        ?.attempt,
    ).toMatchObject({ state: "failed", delivery: "not-admitted" });
    expect(launches.map(({ cwd }) => cwd)).toEqual([second]);
  },
);

/** Each way a folder stops being the worktree a session was started in. */
const changes = [
  "kept as its own project",
  "replaced by a folder",
  "replaced by a link to another worktree",
  "recreated for another repository",
] as const;

async function replaceWorktree(
  change: Exclude<(typeof changes)[number], "kept as its own project">,
) {
  await rm(worktree, { recursive: true });
  if (change === "replaced by a folder") await mkdir(worktree);
  else if (change === "recreated for another repository")
    await addWorktree(
      await createRepository(join(root, "other")),
      worktree,
      "feature",
    );
  else
    await symlink(
      await addWorktree(main, join(root, "sibling"), "sibling"),
      worktree,
    );
}

it.each(changes)(
  "refuses a peer's resume, at once or queued, in a worktree %s",
  async (change) => {
    if (process.platform === "win32" && change.includes("link")) return;
    const second = await addWorktree(main, join(root, "second"), "second");
    let folds = true;
    const f = await setup({ mayFoldWorktree: () => folds });
    const caller = peer([f.projectId]);
    const { sessionId } = await f.create(worktree, caller);
    await f.stop(sessionId);
    const holder = await f.create(second, caller);
    const queued = await f.resume(sessionId!, caller);
    expect(queued).toMatchObject({ state: "queued" });

    if (change === "kept as its own project") folds = false;
    else await replaceWorktree(change);
    await f.stop(holder.sessionId);
    const refused = {
      state: "failed",
      failure: {
        code: "worktree_unavailable",
        message: expect.stringContaining(worktree),
      },
    };
    await vi.waitFor(() =>
      expect(f.store.get(queued.id)).toMatchObject(refused),
    );
    expect(await f.resume(sessionId!, caller)).toMatchObject(refused);
    expect(launches.map(({ cwd }) => cwd)).toEqual([worktree, second]);

    if (change !== "kept as its own project") return;
    folds = true;
    expect(await f.resume(sessionId!, caller)).toMatchObject({
      state: "accepted",
    });
  },
);

it.each(["starts", "is refused", "is cancelled"] as const)(
  "reports a queued /clear only once its session %s",
  async (outcome) => {
    const second = await addWorktree(main, join(root, "second"), "second");
    const f = await setup();
    const { sessionId } = await f.create(worktree);
    await f.stop(sessionId);
    const holder = await f.create(second);
    const queued = await f.resume(sessionId!, SUPERUSER, "/clear\nNext task");
    expect(queued).toMatchObject({ state: "queued", sessionId });

    if (outcome === "is refused") await replaceWorktree("replaced by a folder");
    if (outcome === "is cancelled")
      f.supervisor.cancelQueuedRequest(queued.queueId!);
    await f.stop(holder.sessionId);
    const receipt = await vi.waitFor(() => {
      const current = f.store.get(queued.id)!;
      expect(current.state).not.toBe("queued");
      return current;
    });
    if (outcome === "starts") {
      expect(receipt.state).toBe("accepted");
      expect([sessionId, holder.sessionId]).not.toContain(receipt.sessionId);
      await vi.waitFor(() =>
        expect(f.store.get(queued.id)?.delivery).toBe("consumed"),
      );
    } else
      expect(receipt).toMatchObject({
        state: "failed",
        sessionId,
        failure:
          outcome === "is refused"
            ? {
                code: "worktree_unavailable",
                message: expect.stringContaining(worktree),
              }
            : {
                code: "admission_rejected",
                message: expect.stringContaining("cancelled"),
              },
      });
    expect(launches.map(({ cwd }) => cwd)).toEqual([
      worktree,
      second,
      ...(outcome === "starts" ? [worktree] : []),
    ]);
  },
);

it("resumes a session moved to another project in the worktree it was created in", async () => {
  const f = await setup();
  const { sessionId } = await f.create(worktree);
  await f.stop(sessionId);
  await f.metadata.setWorkingProject(
    sessionId!,
    encodeProjectId(join(root, "other")),
    encodeProjectId(worktree),
  );
  expect(await f.resume(sessionId!)).toMatchObject({
    state: "accepted",
    projectId: f.otherId,
  });
  expect(launches.map(({ cwd }) => cwd)).toEqual([worktree, worktree]);
  await f.stop(sessionId);

  await replaceWorktree("replaced by a folder");
  expect(await f.resume(sessionId!)).toMatchObject({
    state: "failed",
    failure: { code: "worktree_unavailable" },
  });
});

it("remembers only the worktrees a session started in", async () => {
  const second = await addWorktree(main, join(root, "second"), "second");
  const third = await addWorktree(main, join(root, "third"), "third");
  const f = await setup({ maxQueueSize: 1 });
  const linked = () =>
    f.metadata.worktreeLinks.list().map(({ worktreePath }) => worktreePath);
  const holder = await f.create(second);
  await vi.waitFor(() => expect(linked()).toEqual([second]));
  const cancelled = await f.create(worktree);
  expect(cancelled).toMatchObject({ state: "queued" });
  expect(await f.create(third)).toMatchObject({ state: "failed" });
  f.supervisor.cancelQueuedRequest(cancelled.queueId!);
  await vi.waitFor(() =>
    expect(f.store.get(cancelled.id)?.state).not.toBe("queued"),
  );
  await f.stop(holder.sessionId);
  expect(linked()).toEqual([second]);
});

it("reports a router's refusal the same at once and from the queue", async () => {
  const second = await addWorktree(main, join(root, "second"), "second");
  let refuse = true;
  const f = await setup({
    routerLaunch: async () => {
      if (refuse) throw routerCreditsRequired(["12.5"]);
      return undefined;
    },
  });
  const refused = {
    state: "failed",
    failure: {
      code: "credits_required",
      message: expect.stringContaining("routerAllowCredits: true"),
    },
  };
  expect(await f.create(worktree)).toMatchObject(refused);
  refuse = false;
  const holder = await f.create(second);
  const queued = await f.create(worktree);
  expect(queued).toMatchObject({ state: "queued" });
  refuse = true;
  await f.stop(holder.sessionId);
  await vi.waitFor(() => expect(f.store.get(queued.id)).toMatchObject(refused));
  // Neither refused launch files the worktree under the project.
  expect(f.metadata.worktreeLinks.linkOf(worktree)).toBeUndefined();
});
