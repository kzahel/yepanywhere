import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  EMPTY_LIMITED_USER_GRANTS,
  type ProviderName,
} from "@yep-anywhere/shared";
import {
  agentCatalogInput,
  agentCatalogRequest,
  parseAgentCatalogReply,
} from "../../src/agent-api/controller-protocol.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { getLogger } from "../../src/logging/logger.js";
import { ApiAttachmentUploads } from "../../src/core-api/attachment-uploads.js";
import { receiptSchema } from "../../src/core-api/command-contracts.js";
import type {
  ApiLaunchContext,
  ApiSession,
  Operation,
} from "../../src/core-api/contracts.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import { apiSessionState } from "../../src/core-api/owned-sessions.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import {
  fixturePeerGrant,
  PeerDirectory,
} from "../../src/peer-api/directory.js";
import { ProjectStoragePolicy } from "../../src/projects/projectStoragePolicy.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { taskDelivery } from "../../src/routes/task-boundary.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { ProviderMemoryCapacityError } from "../../src/sdk/providers/provider-memory-budget.mjs";
import type { StartSessionOptions } from "../../src/sdk/providers/types.js";
import * as sandbox from "../../src/session-sandbox.js";
import type { AgentAuthRouter } from "../../src/services/AgentAuthRouter.js";
import { RouterUnavailable } from "../../src/services/agent-auth-router-control.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import {
  RetryableSessionLaunchError,
  Supervisor,
} from "../../src/supervisor/Supervisor.js";
import { AutomatedLaunchGuard } from "../../src/supervisor/automated-launch-guard.js";
import { ProviderStartupUnavailable } from "../../src/supervisor/provider-launch-admission.js";
import { sessionLaunchPlace } from "../../src/supervisor/session-launch-folder.js";
import { encodeProjectId } from "../../src/supervisor/types.js";
import { getProjectAttachmentUploadDir } from "../../src/uploads/manager.js";
import { createControllableIterator } from "../process.test-support.js";
import { apiCommand } from "../support/api-command-request.js";
import { controlledProvider } from "../support/scripted-provider.js";
import { routerFixtureFor } from "../utils/agent-auth-router-fixture.js";
import {
  addWorktree,
  createRepository,
} from "../utils/git-worktree-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  seedLegacyExecutor,
  seedSavedMetadata,
} from "../utils/session-metadata-database.js";

const cleanup: (() => Promise<void>)[] = [];
const routerFixture = routerFixtureFor(cleanup);
const server = "/v0/servers/self";
const sessionId = "stopped-session";
const sessionPath = `${server}/sessions/${sessionId}`;
const prompt = "Continue the session";
const model = "fixture-model";
const savedSettings = {
  permissionMode: "acceptEdits",
  requestedModel: model,
  serviceTier: "priority",
  thinking: { type: "adaptive" },
  effort: "high",
} as const;

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    closeTestDiscoveryDatabases();
    vi.restoreAllMocks();
  }
});

async function setup(
  options: {
    provider?: ProviderName;
    router?: AgentAuthRouter;
    maxWorkers?: number;
    launchGuard?: AutomatedLaunchGuard;
    reportNativeId?: (sessionId: string) => string;
    beforeProviderStart?: (
      options: StartSessionOptions,
    ) => void | Promise<void>;
    idlePreemptThresholdMs?: number;
    onProviderStop?: () => void;
  } = {},
) {
  const providerName = options.provider ?? "claude";
  const root = await mkdtemp(join(tmpdir(), "ya-v0-resume-"));
  cleanup.push(async () => {
    closeTestDiscoveryDatabases();
    await rm(root, { recursive: true, force: true });
  });
  const projectPath = join(root, "project");
  await mkdir(projectPath);
  const projectId = encodeProjectId(projectPath);
  const metadata =
    options.router?.metadata ?? createTestSessionMetadataService(root);
  await metadata.initialize();
  await metadata.setProvider(sessionId, providerName);
  await metadata.recordEffectiveLaunchSettings(sessionId, savedSettings);
  const queues = new Map<string, MessageQueue>();
  const startSession = vi.fn(async (launch: StartSessionOptions) => {
    await options.beforeProviderStart?.(launch);
    const id = launch.resumeSessionId ?? launch.publicSessionId!;
    const queue = new MessageQueue();
    const native = createControllableIterator();
    const nativeId = options.reportNativeId?.(id) ?? id;
    const reportInit = () =>
      native.push({
        type: "system",
        subtype: "init",
        session_id: nativeId,
      });
    if (nativeId !== id) {
      // The provider can read the prompt before reporting its native session.
      void queue[Symbol.asyncIterator]().next().then(reportInit);
    } else {
      reportInit();
    }
    queues.set(id, queue);
    return {
      queue,
      iterator: native.iterator,
      abort: async () => {
        options.onProviderStop?.();
        native.finish();
      },
    };
  });
  const provider = Object.assign(controlledProvider({ startSession }), {
    name: providerName,
    // A created session's native store must match its provider.
    getNewSessionNamespace: async () => ({
      family: providerName,
      storageScope: root,
    }),
  });
  const supervisor = new Supervisor({
    provider,
    sessionMetadataService: metadata,
    maxWorkers: options.maxWorkers,
    idlePreemptThresholdMs: options.idlePreemptThresholdMs ?? 60_000,
    agentAuthRouter: options.router,
  });
  const db = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(db);
  const store = new ApiReceiptStore(db);
  const policy = new ProjectStoragePolicy({
    dataDir: root,
    getMode: () => "app-data",
  });
  const projectDirectoryExists = vi.fn((path: string) =>
    stat(path).then(
      (info) => info.isDirectory(),
      () => false,
    ),
  );
  let enabled = true;
  const commands = new SessionCommands(
    "server",
    store,
    nativeSessionCommandOwner({
      supervisor,
      taskDelivery: taskDelivery(supervisor, metadata, async () => {
        throw new Error("Unexpected numbered rewind");
      }),
      sessionMetadataService: metadata,
      globalInstructions: () => "Global instructions",
      attachmentStoragePolicy: policy,
      projectDirectoryExists,
      agentAuthRouter: options.router,
    }),
    () => enabled,
    undefined,
    undefined,
    new ApiAttachmentUploads(root),
    options.launchGuard,
  );
  cleanup.push(async () => {
    commands.close();
    for (const pending of supervisor.getQueueInfo())
      supervisor.cancelQueuedRequest(pending.id);
    await commands.idle();
    for (const process of supervisor.getAllProcesses())
      await supervisor.abortProcess(process.id);
    await supervisor.stopBackgroundTasks();
    store.close();
    db.close();
  });

  let state = "not-running";
  let complete = true;
  let caller: ApiPrincipal = SUPERUSER;
  let launch: ApiLaunchContext | undefined;
  let offersProvider = true;
  const core = new CoreApi("server", {
    projects: async () => ({
      items: [{ id: projectId, name: "Fixture", path: projectPath }],
    }),
    providers: async () =>
      offersProvider
        ? [
            {
              id: providerName,
              name: providerName,
              supportsSteering: false,
              supportsPermissionMode: true,
            },
          ]
        : [],
    sessions: async () => {
      const process = supervisor.getProcessForSession(sessionId);
      const session: ApiSession = {
        id: sessionId,
        projectId,
        provider: "claude",
        title: null,
        updatedAt: "",
        state: process ? apiSessionState(process) : state,
      };
      return { items: [session], catalog: { complete, refreshing: !complete } };
    },
    commands,
  });
  const app = new Hono<{
    Variables: { yaPrincipal: ApiPrincipal; yaApiLaunch: ApiLaunchContext };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", caller);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route(
    "/v0",
    createV0Routes({
      async read(operation, principal, input) {
        if (!input?.launch || operation !== "resumeSession")
          return core.read(operation, principal, input);
        const frame = agentCatalogRequest.parse({
          operation,
          input: agentCatalogInput(input),
        });
        return parseAgentCatalogReply(
          operation,
          input,
          await core.read(frame.operation, principal, frame.input),
        ).data;
      },
    }),
  );
  const post = (path: string, body: object) =>
    app.request(path, { method: "POST", ...apiCommand(body) });
  const resume = (requestId: string, body: object = { prompt }) =>
    post(`${sessionPath}/resume`, { ...body, requestId });
  const submit = async (requestId: string, body?: object) => {
    const response = await resume(requestId, body);
    expect(response.status, await response.clone().text()).toBe(202);
    return receiptSchema.parse(await response.json());
  };
  const receipt = async (id: string) => {
    const response = await app.request(`${server}/receipts/${id}`);
    expect(response.status).toBe(200);
    return receiptSchema.parse(await response.json());
  };
  const upload = async () => {
    const content = Buffer.from("attachment bytes");
    const response = await post(
      `${server}/projects/${projectId}/attachments?offset=0`,
      {
        requestId: "attachment-upload",
        name: "notes.txt",
        size: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
        data: content.toString("base64"),
      },
    );
    expect(response.status).toBe(202);
    const { attachmentId } = await response.json();
    expect(attachmentId).toBeTypeOf("string");
    return attachmentId as string;
  };
  return {
    app,
    commands,
    core,
    metadata,
    post,
    projectId,
    projectPath,
    policy,
    projectDirectoryExists,
    queues,
    receipt,
    resume,
    startSession,
    submit,
    supervisor,
    upload,
    authenticate(principal: ApiPrincipal, context?: ApiLaunchContext) {
      caller = principal;
      launch = context;
    },
    disable: () => {
      enabled = false;
    },
    setProviderConfigured: (configured: boolean) => {
      offersProvider = configured;
    },
    catalog(value: string, ready: boolean) {
      state = value;
      complete = ready;
    },
    occupy: async () => {
      const process = await supervisor.resumeSession("occupier", projectPath, {
        text: "hold worker",
      });
      if (!("id" in process)) throw new Error("Expected an occupying worker");
      return () => supervisor.abortProcess(process.id);
    },
  };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(response.headers.get("X-YA-Receipt")).toBeNull();
}

it.each(["/new-task", "/clear"])(
  "resumes a stopped worker for %s and follows the actual destination",
  async (header) => {
    const f = await setup();
    f.authenticate(SUPERUSER, {
      id: "parent",
      launchId: "managed",
      management: true,
    });
    const body = { prompt: header + "\nUser representative: Next" };
    const accepted = await f.submit("new-task-stopped", body);
    await f.commands.idle();
    const result = await f.receipt(accepted.id);
    expect(result).toMatchObject({ state: "accepted" });
    if (header === "/clear") expect(result.sessionId).not.toBe(sessionId);
    else expect(result.sessionId).toBe(sessionId);
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model,
        permissionMode: savedSettings.permissionMode,
        effort: savedSettings.effort,
        globalInstructions: "Global instructions",
      }),
    );
    const queue = f.queues.get(result.sessionId!);
    expect(queue?.depth).toBe(1);
    const input = await queue![Symbol.asyncIterator]().next();
    expect(input.value?.message.content).toBe("User representative: Next");
    expect(await f.receipt(accepted.id)).toMatchObject({
      delivery: "consumed",
    });
    expect((await f.submit("new-task-stopped", body)).id).toBe(accepted.id);
  },
);

it.each(["claude", "codex", "antigravity"] as const)(
  "resumes %s with stored settings and reports consumption of the exact prompt",
  async (provider) => {
    const f = await setup({ provider });
    f.authenticate(SUPERUSER, {
      id: "parent",
      launchId: "managed",
      management: true,
    });
    const accepted = await f.submit("preserve-settings");
    expect(accepted).toMatchObject({
      kind: "resumeSession",
      projectId: f.projectId,
      sessionId,
      requestedSessionId: sessionId,
      creator: { sessionId: "parent" },
    });
    await f.commands.idle();
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cwd: f.projectPath,
        resumeSessionId: sessionId,
        model,
        globalInstructions: "Global instructions",
        permissionMode: savedSettings.permissionMode,
        thinking: savedSettings.thinking,
        effort: savedSettings.effort,
        serviceTier: savedSettings.serviceTier,
      }),
    );
    expect(f.supervisor.getProcessForSession(sessionId)?.provider).toBe(
      provider,
    );
    expect(await f.receipt(accepted.id)).toMatchObject({
      state: "accepted",
      delivery: "unknown",
    });
    const queued = await f.queues
      .get(sessionId)!
      [Symbol.asyncIterator]()
      .next();
    expect(queued.value).toMatchObject({
      message: { content: prompt },
      uuid: accepted.id,
    });
    expect(await f.receipt(accepted.id)).toMatchObject({
      state: "accepted",
      delivery: "consumed",
    });
    expect((await f.submit("preserve-settings")).id).toBe(accepted.id);
    await expectError(
      await f.resume("preserve-settings", { prompt: "Different" }),
      409,
      "request_id_conflict",
    );
    await expectError(
      await f.resume("rejected-while-running"),
      409,
      "session_already_running",
    );
    await f.supervisor.abortSessionWithVerification(sessionId);
    // A rejected preflight leaves the key available for an intentional new admission.
    expect(
      (await f.submit("rejected-while-running", { prompt: "Resume again" })).id,
    ).not.toBe(accepted.id);
  },
);

it.each([
  ["claude", "filed"],
  ["codex", "filed"],
  ["antigravity", "started"],
  ["grok", "started"],
  ["pi", "started"],
  ["claude", "worktree"],
  ["antigravity", "worktree"],
] as const)(
  "clears a moved %s session into its %s folder, keeping only a worktree",
  async (provider, expected) => {
    const f = await setup({ provider });
    const startedIn = join(dirname(f.projectPath), "started-here");
    await mkdir(startedIn);
    await seedSavedMetadata(f.metadata, sessionId, {
      workingProjectId: f.projectId,
      transcriptProjectId: encodeProjectId(startedIn),
      ...(expected === "worktree" ? { worktreePath: startedIn } : {}),
    });
    const { sessionId: cleared } = await taskDelivery(
      f.supervisor,
      f.metadata,
      async () => {},
    )({
      sessionId,
      projectId: f.projectId,
      projectPath: f.projectPath,
      settings: { providerName: provider },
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
    const folder = expected === "filed" ? f.projectPath : startedIn;
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cwd: folder }),
    );
    expect(cleared).not.toBe(sessionId);
    expect(f.metadata.getMetadata(cleared)).toMatchObject({
      workingProjectId: f.projectId,
    });
    expect(f.metadata.getMetadata(cleared)?.worktreePath).toBe(
      expected === "worktree" ? startedIn : undefined,
    );
    // Its next resume finds the folder its conversation belongs to.
    expect(sessionLaunchPlace(f.metadata, cleared, f.projectPath)).toEqual({
      folder,
      projectId: f.projectId,
    });
  },
);

it.each(["claude", "codex", "antigravity", "grok", "pi"] as const)(
  "resumes a %s worktree session there, and refuses once it is gone",
  async (provider) => {
    const f = await setup({ provider });
    await createRepository(f.projectPath);
    const worktreePath = await addWorktree(
      f.projectPath,
      join(await realpath(dirname(f.projectPath)), "project-feature"),
      "feature",
    );
    await seedSavedMetadata(f.metadata, sessionId, {
      worktreePath,
      workingProjectId: f.projectId,
      transcriptProjectId: encodeProjectId(worktreePath),
    });
    const accepted = await f.submit("worktree-resume");
    await f.commands.idle();
    expect(await f.receipt(accepted.id)).toMatchObject({
      state: "accepted",
      projectId: f.projectId,
    });
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cwd: worktreePath }),
    );
    expect(f.supervisor.getProcessForSession(sessionId)).toMatchObject({
      projectId: f.projectId,
      projectPath: worktreePath,
    });
    await f.supervisor.abortSessionWithVerification(sessionId);

    await rm(worktreePath, { recursive: true });
    const refused = await f.submit("worktree-removed");
    await f.commands.idle();
    const { state, failure } = await f.receipt(refused.id);
    expect(state).toBe("failed");
    expect(failure?.code).toBe("admission_rejected");
    expect(failure?.message).toContain("project-folder-missing");
    expect(failure?.message).toContain(worktreePath);
    expect(f.startSession).toHaveBeenCalledOnce();
  },
);

it("runs a resumed worktree session as the worktree's, under whichever project lists it", async () => {
  const f = await setup({});
  const worktreePath = join(dirname(f.projectPath), "project-feature");
  await mkdir(worktreePath);
  const worktreeId = encodeProjectId(worktreePath);
  await seedSavedMetadata(f.metadata, sessionId, {
    transcriptProjectId: worktreeId,
  });
  const links = f.metadata.worktreeLinks;
  await links.record(worktreePath, f.projectPath, () => true);
  const accepted = await f.submit("folded-resume");
  await f.commands.idle();
  expect(await f.receipt(accepted.id)).toMatchObject({
    state: "accepted",
    projectId: f.projectId,
  });
  const process = f.supervisor.getProcessForSession(sessionId);
  expect(process).toMatchObject({
    projectPath: worktreePath,
    launchProjectId: worktreeId,
    projectId: f.projectId,
  });
  await links.record(worktreePath, f.projectPath, () => false);
  expect(process?.projectId).toBe(worktreeId);
});

it.skipIf(process.platform === "win32")(
  "uses the account switched while stopped",
  async () => {
    const router = await routerFixture(true);
    router.secondAccount([
      {
        id: model,
        name: "Fixture",
        supportsEffort: true,
        supportedReasoningEfforts: [
          { reasoningEffort: "high", description: "High" },
        ],
      },
    ]);
    await router.connector.connect(router.socketPath);
    const f = await setup({ provider: "codex", router: router.connector });
    // The tested router fixture offers the model without a service tier.
    await f.metadata.recordEffectiveLaunchSettings(sessionId, {
      ...savedSettings,
      serviceTier: null,
    });
    const pool = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    await router.connector.launch(sessionId, "codex", model, undefined, pool);
    const switched = await f.post(`${sessionPath}/router-account`, {
      requestId: "switch-router",
      routerPoolId: pool,
      routerAccountId: "account-b",
    });
    expect(switched.status).toBe(202);
    await f.commands.idle();
    const switchReceipt = await f.receipt((await switched.json()).id);
    expect(switchReceipt, JSON.stringify(switchReceipt.failure)).toMatchObject({
      state: "accepted",
      result: { routerBinding: { accountId: "account-b" } },
    });
    const resume = await f.submit("resume-switched");
    await f.commands.idle();
    expect(await f.receipt(resume.id)).toMatchObject({ state: "accepted" });
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        routerLaunch: expect.objectContaining({ accountId: "account-b" }),
        model,
        thinking: savedSettings.thinking,
        effort: "high",
        permissionMode: "acceptEdits",
      }),
    );

    await f.supervisor.abortSessionWithVerification(sessionId);
    router.lapseLogin();
    const refused = await f.submit("resume-router-refused");
    await f.commands.idle();
    expect(await f.receipt(refused.id)).toMatchObject({
      state: "failed",
      failure: { code: "login_required" },
    });
    expect(f.startSession).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32")(
  "creates an unpinned pool session on the router offering it and reports an ambiguous pool",
  async () => {
    const home = await routerFixture(true);
    const work = await routerFixture(true);
    work.identity();
    const pool = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
    home.offerPools([]);
    work.offerPools([pool]);
    await home.connector.connect(home.socketPath, { label: "Home" });
    await home.connector.connect(work.socketPath, { label: "Work" });
    const f = await setup({ provider: "codex", router: home.connector });
    const create = async (requestId: string) => {
      const response = await f.post(`${server}/sessions`, {
        requestId,
        projectId: f.projectId,
        provider: "codex",
        prompt,
        model,
        routerPoolId: pool,
      });
      expect(response.status, await response.clone().text()).toBe(202);
      const { id } = await response.json();
      await f.commands.idle();
      return f.receipt(id);
    };
    const created = await create("unpinned-pool");
    expect(created, JSON.stringify(created.failure)).toMatchObject({
      state: "accepted",
    });
    expect(
      f.metadata.getMetadata(created.sessionId!)?.routerBinding,
    ).toMatchObject({ routerId: "replacement", poolId: pool });

    home.offerPools([pool]);
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const ambiguous = await create("ambiguous-pool");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent_auth_router_refused",
        routerStatus: 409,
      }),
      "Agent Auth Router refused a new session before provider start",
    );
    expect(ambiguous).toMatchObject({
      state: "failed",
      failure: {
        code: "router_ambiguous",
        message: expect.stringContaining("Work (replacement)"),
      },
    });
    expect(f.startSession).toHaveBeenCalledOnce();
  },
);

it("resumes with a persisted project-write sandbox and stages attachment-only input", async () => {
  const f = await setup();
  const workingPath = join(f.projectPath, "worktree");
  await mkdir(workingPath);
  await f.metadata.setSessionSandbox(sessionId, {
    level: "project-write",
    networkFirewall: true,
    stateKey: "saved-state",
    projectPath: workingPath,
    projectId: f.projectId,
  });
  const enforcement = {
    requested: "project-write",
    effective: "project-write",
    state: "enforced",
    networkFirewall: true,
  } as const;
  const prepare = vi.spyOn(sandbox, "prepareSessionSandbox").mockResolvedValue({
    enforcement,
    stateKey: "saved-state",
    projectPath: workingPath,
    transcriptDir: workingPath,
    sessionEnvBridgeDirectory: workingPath,
    openTranscriptDirectory: vi.fn(),
    withSessionEnvBridge: vi.fn(),
    wrapSpawn: vi.fn(),
  });
  const attachmentId = await f.upload();
  const admitted = await f.submit("attachment-resume", {
    prompt: "",
    attachmentIds: [attachmentId],
  });
  await f.commands.idle();
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      level: "project-write",
      networkFirewall: true,
      stateKey: "saved-state",
      projectPath: workingPath,
    }),
  );
  expect(
    f.supervisor.getProcessForSession(sessionId)?.sandboxEnforcement,
  ).toEqual(enforcement);
  const directory = await getProjectAttachmentUploadDir(
    workingPath,
    sessionId,
    f.policy,
  );
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  expect(await readFile(join(directory, files[0]!), "utf8")).toBe(
    "attachment bytes",
  );
  const input = await f.queues.get(sessionId)![Symbol.asyncIterator]().next();
  expect(input.value).toMatchObject({
    message: { content: expect.stringContaining(join(directory, files[0]!)) },
  });
  expect(await f.receipt(admitted.id)).toMatchObject({
    state: "accepted",
    delivery: "consumed",
  });
});

it("rejects invalid bodies before admission and distinguishes missing, launching and stopped sessions", async () => {
  const f = await setup();
  for (const body of [
    { prompt: "  " },
    { prompt, model },
    { prompt, provider: "codex" },
    { prompt, routerPoolId: "pool" },
    { prompt, permissionMode: "plan" },
    { prompt, sandboxLevel: "none" },
    { prompt, bootInstructions: { text: "override" } },
    { prompt: "x".repeat(100_001) },
  ]) {
    await expectError(
      await f.resume("validate-resume", body),
      400,
      "invalid_request",
    );
  }
  await expectError(await f.resume("short"), 400, "invalid_request");
  await expectError(
    await f.post(`${sessionPath}/resume`, { prompt }),
    400,
    "invalid_request",
  );
  await expectError(
    await f.post(`${sessionPath}/inputs`, {
      type: "prompt",
      text: prompt,
      requestId: "no-auto-resume",
    }),
    409,
    "session_not_running",
  );
  f.catalog("launching", false);
  await expectError(
    await f.resume("validate-resume"),
    409,
    "session_not_ready",
  );
  const missing = () =>
    f.post(`${server}/sessions/unknown/resume`, {
      prompt,
      requestId: "missing-session",
    });
  await expectError(await missing(), 503, "catalog_not_ready");
  f.catalog("not-running", true);
  await expectError(await missing(), 404, "session_not_found");
  expect(f.startSession).not.toHaveBeenCalled();
  expect((await f.submit("validate-resume")).kind).toBe("resumeSession");
});

it("advertises resume and enforces management and peer session grants", async () => {
  const f = await setup();
  const path = "/v0/servers/{serverId}/sessions/{sessionId}/resume";
  const capabilities = await (
    await f.app.request(`${server}/capabilities`)
  ).json();
  expect(capabilities).toMatchObject({
    revision: "2026-12-31.1",
    operations: expect.arrayContaining(["resumeSession"]),
  });
  const schema = await (
    await f.app.request("/v0/schema?operation=resumeSession")
  ).json();
  expect(schema.paths[path].post).toMatchObject({
    operationId: "resumeSession",
    parameters: expect.arrayContaining([
      expect.objectContaining({
        name: "Idempotency-Key",
        required: true,
        schema: expect.objectContaining({ minLength: 8, maxLength: 128 }),
      }),
    ]),
    requestBody: {
      content: {
        "application/json": {
          schema: {
            required: ["prompt"],
            additionalProperties: false,
          },
        },
      },
    },
    responses: { 202: expect.any(Object) },
  });
  expect(await (await f.app.request("/v0/help")).text()).toContain(
    `POST ${path}`,
  );
  expect(
    await (await f.app.request("/v0/help?operation=resumeSession")).text(),
  ).toContain("server-account execution acknowledgement");
  const access = async () =>
    (await (await f.app.request(`${server}/access`)).json()).operations;
  const key = "management-resume";
  f.authenticate({
    kind: "limited",
    username: "limited",
    grants: EMPTY_LIMITED_USER_GRANTS,
    switched: false,
    locked: true,
    via: "direct",
  });
  expect(await access()).not.toContain("resumeSession");
  await expectError(await f.resume(key), 403, "forbidden");
  f.authenticate(SUPERUSER, { id: "parent", launchId: "read-only" });
  expect(await access()).not.toContain("resumeSession");
  await expectError(await f.resume(key), 403, "forbidden");

  const grants: Operation[][] = [
    ["session"],
    ["resumeSession"],
    ["session", "resumeSession"],
  ];
  for (const [index, operations] of grants.entries()) {
    const token = String(index).repeat(32);
    const peers = new PeerDirectory([
      fixturePeerGrant(
        "peer",
        token,
        [f.projectId],
        ["access", "receipt", ...operations],
      ),
    ]);
    const auth = peers.authenticate(token, {
      sessionId: "peer-parent",
      launchId: "peer-launch",
    });
    try {
      f.authenticate(auth.principal);
      if (operations.length < 2) {
        expect(await access()).not.toContain("resumeSession");
        await expectError(await f.resume(key), 403, "forbidden");
      } else {
        expect(await access()).toContain("resumeSession");
        const response = await f.submit(key);
        await f.commands.idle();
        expect(await f.receipt(response.id)).toMatchObject({
          state: "accepted",
          creator: { serverId: "peer", sessionId: "peer-parent" },
        });
        await expectError(
          await f.resume(key, { prompt: "Different" }),
          409,
          "request_id_conflict",
        );
        const narrowed = { ...auth.principal, projects: [] };
        f.authenticate(narrowed);
        await expectError(
          await f.resume(key, { prompt: "Different" }),
          404,
          "receipt_not_found",
        );
      }
    } finally {
      auth.release();
      peers.close();
    }
  }
});

it("starts API resumes in the automated tier and limits their rate per caller", async () => {
  let now = 0;
  const f = await setup({
    launchGuard: new AutomatedLaunchGuard({ limit: "1,1", now: () => now }),
  });
  const first = await f.submit("rate-first");
  await f.commands.idle();
  expect(await f.receipt(first.id)).toMatchObject({ state: "accepted" });
  expect(f.startSession.mock.calls[0]![0].admissionTier).toBe("automated");
  await f.supervisor.abortSessionWithVerification(sessionId);

  const refused = await f.submit("rate-second");
  expect(refused).toMatchObject({
    state: "failed",
    failure: { code: "automated_launch_rate_limited" },
  });
  // Replaying a refused key returns its receipt and spends nothing.
  now += 60_000;
  expect((await f.submit("rate-second")).id).toBe(refused.id);
  expect(f.startSession).toHaveBeenCalledTimes(1);
  const retried = await f.submit("rate-third");
  await f.commands.idle();
  expect(await f.receipt(retried.id)).toMatchObject({ state: "accepted" });

  // A person resuming the same session is never counted.
  for (let i = 0; i < 3; i++) {
    await f.supervisor.abortSessionWithVerification(sessionId);
    await f.supervisor.resumeSession(sessionId, f.projectPath, {
      text: "typed in the browser",
    });
  }
  expect(f.startSession).toHaveBeenCalledTimes(5);
  expect(f.startSession.mock.calls.at(-1)![0].admissionTier).toBe(
    "interactive",
  );
});

it("reports safe failed receipts and discards staged files on pre-spawn memory refusal", async () => {
  const f = await setup({
    beforeProviderStart: () => {
      throw new ProviderMemoryCapacityError(
        "private path and provider details",
      );
    },
  });
  const attachmentId = await f.upload();
  const admitted = await f.submit("memory-refused", {
    prompt,
    attachmentIds: [attachmentId],
  });
  await f.commands.idle();
  const result = await f.receipt(admitted.id);
  expect(result).toMatchObject({
    state: "failed",
    failure: { code: "capacity_unavailable" },
    delivery: "unknown",
  });
  expect(result.failure?.message).not.toContain("private");
  const directory = await getProjectAttachmentUploadDir(
    f.projectPath,
    sessionId,
    f.policy,
  );
  expect(await readdir(directory)).toEqual([]);

  f.setProviderConfigured(false);
  const unconfigured = await f.submit("unconfigured-provider");
  await f.commands.idle();
  expect(await f.receipt(unconfigured.id)).toMatchObject({
    state: "failed",
    failure: {
      code: "admission_rejected",
      message: expect.stringContaining("not configured"),
    },
  });
  await f.metadata.setProvider(
    sessionId,
    // Saved by a version that still had this provider.
    "gemini" as ProviderName,
  );
  const retired = await f.submit("retired-provider");
  await f.commands.idle();
  expect(await f.receipt(retired.id)).toMatchObject({
    state: "failed",
    failure: { code: "retired_provider" },
  });
  await f.metadata.setProvider(sessionId, "claude");
  f.setProviderConfigured(true);
  await seedLegacyExecutor(f.metadata, sessionId, "old-host");
  const remote = await f.submit("removed-executor");
  await f.commands.idle();
  expect(await f.receipt(remote.id)).toMatchObject({
    state: "failed",
    failure: {
      code: "admission_rejected",
      message: expect.stringContaining("SSH executors"),
    },
  });
  await seedLegacyExecutor(f.metadata, sessionId, undefined);
  await rm(f.projectPath, { recursive: true });
  const missing = await f.submit("directory-missing");
  await f.commands.idle();
  expect(await f.receipt(missing.id)).toMatchObject({
    state: "failed",
    failure: {
      code: "admission_rejected",
      message: expect.stringContaining("directory"),
    },
  });
  expect(f.startSession).toHaveBeenCalledOnce();
});

it("fails pre-spawn startup refusals and removes staged attachment files", async () => {
  const f = await setup({
    beforeProviderStart: () => {
      throw new ProviderStartupUnavailable("private startup details");
    },
  });
  const attachmentId = await f.upload();
  const admitted = await f.submit("unavailable-startup", {
    prompt,
    attachmentIds: [attachmentId],
  });
  await f.commands.idle();
  const receipt = await f.receipt(admitted.id);
  expect(receipt).toMatchObject({
    state: "failed",
    delivery: "unknown",
    failure: { code: "startup-unavailable" },
  });
  expect(receipt.failure?.message).not.toContain("private");
  const directory = await getProjectAttachmentUploadDir(
    f.projectPath,
    sessionId,
    f.policy,
  );
  expect(await readdir(directory)).toEqual([]);
});

it.each([
  new RetryableSessionLaunchError("startup confirmation was lost"),
  new RouterUnavailable(409, "router pin changed after start"),
])("recovers a consumed resume after an ambiguous %s", async (error) => {
  const resume = Supervisor.prototype.resumeSession;
  const dispatch = vi.spyOn(Supervisor.prototype, "resumeSession");
  const f = await setup();
  dispatch.mockImplementationOnce(
    async (id, path, message, mode, settings, options) => {
      await resume.call(f.supervisor, id, path, message, mode, settings, {
        ...options,
        onStarted: undefined,
      });
      await f.queues.get(id)![Symbol.asyncIterator]().next();
      throw error;
    },
  );
  const attachmentId = await f.upload();
  const body = { prompt, attachmentIds: [attachmentId] };
  const admitted = await f.submit("ambiguous-resume", body);
  await f.commands.idle();
  expect(await f.submit("ambiguous-resume", body)).toMatchObject({
    id: admitted.id,
    state: "uncertain",
    delivery: "uncertain",
    failure: { code: "launch_uncertain" },
  });
  const directory = await getProjectAttachmentUploadDir(
    f.projectPath,
    sessionId,
    f.policy,
  );
  expect(await readdir(directory)).toHaveLength(1);
  expect(await f.receipt(admitted.id)).toMatchObject({
    state: "accepted",
    delivery: "consumed",
  });
  expect(f.startSession).toHaveBeenCalledOnce();
});

it("reports an unverified provider shutdown as session_not_ready before admission", async () => {
  const f = await setup();
  const process = await f.supervisor.resumeSession(sessionId, f.projectPath, {
    text: "Original",
  });
  if (!("id" in process)) throw new Error("Expected the incumbent worker");
  const terminated = vi
    .spyOn(process, "isTerminated", "get")
    .mockReturnValue(true);
  const unverified = vi
    .spyOn(process, "hasUnverifiedProviderOwnership", "get")
    .mockReturnValue(true);
  const key = "provider-shutdown";
  try {
    await expectError(await f.resume(key), 409, "session_not_ready");
  } finally {
    unverified.mockRestore();
    terminated.mockRestore();
  }
  await f.supervisor.abortSessionWithVerification(sessionId);
  await f.submit(key, { prompt: "Resume after verified shutdown" });
  await f.commands.idle();
  expect(f.startSession).toHaveBeenCalledTimes(2);
});

it.each([
  "accepted",
  "forbidden",
  "admission_rejected",
  "launch_uncertain",
] as const)(
  "settles queued resumes when a worker is available (%s)",
  async (outcome) => {
    const f = await setup({
      maxWorkers: 1,
      reportNativeId: (id) =>
        outcome === "launch_uncertain" && id === sessionId
          ? "different-native-session"
          : id,
    });
    const release = await f.occupy();
    const body =
      outcome === "launch_uncertain"
        ? { prompt, attachmentIds: [await f.upload()] }
        : { prompt };
    const initial = await f.submit("queued-resume", body);
    await f.commands.idle();
    expect(await f.receipt(initial.id)).toMatchObject({
      state: "queued",
      queueId: expect.any(String),
    });
    expect((await f.submit("queued-resume", body)).id).toBe(initial.id);
    await expectError(
      await f.resume("different-queued-resume"),
      409,
      "session_already_running",
    );
    if (outcome === "forbidden") f.disable();
    if (outcome === "admission_rejected")
      await rm(f.projectPath, { recursive: true });
    await release();
    const state =
      outcome === "accepted"
        ? "accepted"
        : outcome === "launch_uncertain"
          ? "uncertain"
          : "failed";
    await vi.waitFor(
      async () => {
        const receipt = await f.receipt(initial.id);
        expect(receipt.state).toBe(state);
        if (outcome !== "accepted") expect(receipt.failure?.code).toBe(outcome);
      },
      { timeout: 5000 },
    );
    if (outcome === "accepted") {
      await f.queues.get(sessionId)![Symbol.asyncIterator]().next();
      expect(await f.receipt(initial.id)).toMatchObject({
        delivery: "consumed",
      });
    } else if (outcome === "launch_uncertain") {
      expect(f.supervisor.getProcessForSession(sessionId)).toBeUndefined();
      expect(f.queues.get(sessionId)?.hasYieldedApiInput(initial.id)).toBe(
        true,
      );
      const directory = await getProjectAttachmentUploadDir(
        f.projectPath,
        sessionId,
        f.policy,
      );
      expect(await readdir(directory)).toHaveLength(1);
    } else {
      expect(f.startSession).toHaveBeenCalledOnce();
    }
  },
);

it("fails a queued peer resume and removes its attachments if the grant is revoked", async () => {
  const f = await setup({ maxWorkers: 1 });
  const release = await f.occupy();
  const token = "queued-peer-resume".repeat(2);
  const grant = fixturePeerGrant(
    "peer",
    token,
    [f.projectId],
    ["session", "uploadAttachment", "resumeSession", "receipt"],
  );
  const peers = new PeerDirectory([grant]);
  const auth = peers.authenticate(token, {
    sessionId: "peer-parent",
    launchId: "peer-launch",
  });
  try {
    f.authenticate(auth.principal);
    const attachmentId = await f.upload();
    const admitted = await f.submit("queued-peer-resume", {
      prompt,
      attachmentIds: [attachmentId],
    });
    await f.commands.idle();
    expect(await f.receipt(admitted.id)).toMatchObject({ state: "queued" });
    const directory = await getProjectAttachmentUploadDir(
      f.projectPath,
      sessionId,
      f.policy,
    );
    expect(await readdir(directory)).toHaveLength(1);

    auth.release();
    peers.revoke(grant.id);
    f.authenticate(SUPERUSER);
    await release();
    await vi.waitFor(
      async () => {
        expect(await f.receipt(admitted.id)).toMatchObject({
          state: "failed",
          failure: { code: "unauthorized" },
        });
      },
      { timeout: 5000 },
    );
    expect(await readdir(directory)).toEqual([]);
    expect(f.startSession).toHaveBeenCalledOnce();
  } finally {
    auth.release();
    peers.close();
  }
});

it.each([
  ["comes to belong to another project", "working project changed"],
  ["stops belonging to any project", "working project changed"],
  ["is no longer where the session runs", "working directory changed"],
])("fails a queued peer resume if its worktree %s", async (change, message) => {
  const f = await setup({ maxWorkers: 1 });
  const folders = dirname(f.projectPath);
  const worktree = join(folders, "worktree");
  const second = join(folders, "second-worktree");
  const other = join(folders, "other");
  await Promise.all([worktree, second, other].map((path) => mkdir(path)));
  const links = f.metadata.worktreeLinks;
  await links.record(worktree, f.projectPath, () => true);
  await links.record(second, f.projectPath, () => true);
  // As the user started it: nothing is saved but the folder it began in.
  await seedSavedMetadata(f.metadata, sessionId, {
    transcriptProjectId: encodeProjectId(worktree),
  });
  const release = await f.occupy();
  const token = "queued-worktree-resume".repeat(2);
  const grant = fixturePeerGrant(
    "peer",
    token,
    [f.projectId],
    ["session", "resumeSession", "receipt"],
  );
  const peers = new PeerDirectory([grant]);
  const auth = peers.authenticate(token, {
    sessionId: "peer-parent",
    launchId: "peer-launch",
  });
  try {
    f.authenticate(auth.principal);
    const admitted = await f.submit("queued-worktree-resume");
    await f.commands.idle();
    expect(await f.receipt(admitted.id)).toMatchObject({ state: "queued" });

    if (change.startsWith("comes"))
      await links.record(worktree, other, () => true);
    else if (change.startsWith("stops"))
      await links.record(worktree, f.projectPath, () => false);
    else
      await seedSavedMetadata(f.metadata, sessionId, {
        transcriptProjectId: encodeProjectId(second),
      });
    await release();
    f.authenticate(SUPERUSER);
    await vi.waitFor(
      async () =>
        expect(await f.receipt(admitted.id)).toMatchObject({
          state: "failed",
          failure: { message: expect.stringContaining(message) },
        }),
      { timeout: 5000 },
    );
    // Only the worker that held the place ever started.
    expect(f.startSession).toHaveBeenCalledOnce();
  } finally {
    auth.release();
    peers.close();
  }
});

it("does not start a refused resume whose grant ended while memory was reclaimed", async () => {
  const token = "reclaimed-peer-resume".repeat(2);
  let revoke = () => {};
  const f = await setup({
    idlePreemptThresholdMs: 0,
    onProviderStop: () => revoke(),
    beforeProviderStart: (launch) => {
      if (launch.resumeSessionId === sessionId)
        throw new ProviderMemoryCapacityError();
    },
  });
  const idle = await f.supervisor.reactivateSession(f.projectPath, "idle");
  await vi.waitFor(() =>
    expect(
      idle.viewerLifecycle.reapEligibleSince()?.getTime() ?? Infinity,
    ).toBeLessThan(Date.now()),
  );
  const grant = fixturePeerGrant(
    "peer",
    token,
    [f.projectId],
    ["session", "resumeSession", "receipt"],
  );
  const peers = new PeerDirectory([grant]);
  const auth = peers.authenticate(token, {
    sessionId: "peer-parent",
    launchId: "peer-launch",
  });
  revoke = () => {
    auth.release();
    peers.revoke(grant.id);
  };
  try {
    f.authenticate(auth.principal);
    const admitted = await f.submit("reclaimed-peer-resume");
    await f.commands.idle();
    f.authenticate(SUPERUSER);
    expect(await f.receipt(admitted.id)).toMatchObject({
      state: "failed",
      failure: { code: "unauthorized" },
    });
    // The idle worker stopped, but the refused start was never repeated.
    expect(idle.isTerminated || !f.supervisor.getProcess(idle.id)).toBe(true);
    expect(f.startSession.mock.calls.map(([o]) => o.resumeSessionId)).toEqual([
      "idle",
      sessionId,
    ]);
  } finally {
    auth.release();
    peers.close();
  }
});

it("bounds concurrent native resume admission while retaining the rejected retry key", async () => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const f = await setup();
  f.projectDirectoryExists.mockReturnValue(promise);
  try {
    const receipts = await Promise.all(
      Array.from({ length: 17 }, (_, index) =>
        f.submit(`capacity-resume-${index}`),
      ),
    );
    const refused = receipts.filter((receipt) => receipt.state === "failed");
    expect(refused).toMatchObject([{ failure: { code: "command_capacity" } }]);
    expect((await f.submit(refused[0]!.requestId)).id).toBe(refused[0]!.id);
    expect(f.startSession).not.toHaveBeenCalled();
  } finally {
    resolve(true);
    await f.commands.idle();
  }
  expect(f.startSession).toHaveBeenCalledOnce();
});

it("fails a resume that loses the activation race without sending to the incumbent", async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const f = await setup({ beforeProviderStart: () => gate });
  const incumbent = f.supervisor.resumeSession(sessionId, f.projectPath, {
    text: "Incumbent prompt",
  });
  try {
    await vi.waitFor(() => expect(f.startSession).toHaveBeenCalledOnce(), {
      timeout: 5000,
    });
    const receipt = await f.submit("lost-activation-race");
    await vi.waitFor(
      () => expect(f.projectDirectoryExists).toHaveBeenCalled(),
      { timeout: 5000 },
    );
    release();
    await incumbent;
    await f.commands.idle();
    expect(await f.receipt(receipt.id)).toMatchObject({
      state: "failed",
      failure: { code: "session_already_running" },
    });
    const queue = f.queues.get(sessionId)!;
    expect(queue.depth).toBe(1);
    const input = await queue[Symbol.asyncIterator]().next();
    expect(input.value).toMatchObject({
      message: { content: "Incumbent prompt" },
    });
  } finally {
    release();
    await incumbent;
  }
});

it("exposes launching state to session reads and follow while a resume receipt is dispatching", async () => {
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const f = await setup({ beforeProviderStart: () => gate });
  try {
    const admitted = await f.submit("resume-launching-follow");
    expect(admitted.state).toBe("dispatching");

    // Immediate session detail & follow observe launching rather than stale not-running
    const detailRes = await f.app.request(sessionPath);
    expect(detailRes.status).toBe(200);
    expect(await detailRes.json()).toMatchObject({
      id: sessionId,
      state: "launching",
    });

    const initialFollowRes = await f.app.request(`${sessionPath}/follow`);
    expect(initialFollowRes.status).toBe(200);
    const initialFollow = await initialFollowRes.json();
    expect(initialFollow).toMatchObject({
      changed: true,
      session: { id: sessionId, state: "launching" },
    });

    const waitingFollow = f.app.request(
      `${sessionPath}/follow?after=${initialFollow.cursor}&waitMs=4000`,
    );
    release();
    const wokenRes = await waitingFollow;
    expect(wokenRes.status).toBe(200);
    expect(await wokenRes.json()).toMatchObject({
      changed: true,
      session: { id: sessionId, state: "in-turn" },
    });
    await f.commands.idle();
  } finally {
    release();
  }
});
