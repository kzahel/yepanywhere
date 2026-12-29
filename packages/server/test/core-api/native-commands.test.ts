import { Hono } from "hono";
import { SUPERUSER } from "../../src/auth/principal.js";
import { CoreApi } from "../../src/core-api/service.js";
import type { ApiLaunchContext } from "../../src/core-api/contracts.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { apiCommand } from "../support/api-command-request.js";
import { getLogger } from "../../src/logging/logger.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import {
  Process,
  createControllableIterator,
} from "../process.test-support.js";
import { afterEach, expect, it, vi } from "vitest";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import {
  RouterRefusedBeforeProvider,
  routerCreditsRequired,
} from "../../src/services/agent-auth-router-control.js";
import {
  createSessionRequest,
  type CreateSessionRequest,
  inputRequest,
} from "../../src/core-api/command-contracts.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import type {
  AgentProvider,
  StartSessionOptions,
} from "../../src/sdk/providers/types.js";
import { encodeProjectId } from "../../src/projects/paths.js";

const warnings = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
afterEach(() => {
  for (const [fields, message] of warnings.mock.calls) {
    expect(message).toMatch(/^Process terminated:/);
    expect(fields).toMatchObject({ reason: "provider stream completed" });
  }
  warnings.mockClear();
});

it.each(["superuser", "peer"] as const)(
  "uses native admission and queued input with API provenance independent of %s creator",
  async (principal) => {
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const store = new ApiReceiptStore(database);
    const root = await mkdtemp(join(tmpdir(), "ya-native-api-source-"));
    const metadata = new SessionMetadataService({ database, dataDir: root });
    await metadata.initialize();
    let options: StartSessionOptions | undefined;
    let starts = 0,
      steers = 0;
    const consumed: string[] = [];
    const deliveredText: string[] = [];
    const provenanceCountsAtStart: number[] = [];
    const creatorCountsAtStart: number[] = [];
    let releaseFirst!: () => void;
    const firstTurn = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstConsumed!: () => void;
    const firstInput = new Promise<void>(
      (resolve) => (firstConsumed = resolve),
    );
    let nextConsumed!: () => void;
    const secondInput = new Promise<void>(
      (resolve) => (nextConsumed = resolve),
    );
    const nativeId = "00000000-0000-4000-8000-000000000042";
    const provider = {
      name: "codex",
      getAuthStatus: async () => ({
        installed: true,
        authenticated: true,
        enabled: true,
      }),
      getNewSessionNamespace: async () => ({
        family: "codex" as const,
        storageScope: root,
      }),
      async startSession(request: StartSessionOptions) {
        starts++;
        creatorCountsAtStart.push(
          metadata.relationships.index.list({
            resource: {
              kind: "session",
              serverId: "A",
              sessionId: request.publicSessionId!,
            },
            direction: "incoming",
            type: "created_session",
          }).edges.length,
        );
        provenanceCountsAtStart.push(
          Object.values(metadata.getAllMetadata()).filter(
            (m) => m.creationProvenance?.surface === "api",
          ).length,
        );
        if (starts > 1) throw new Error("Scripted queued startup failure");
        const saved = database
          .cached("SELECT extra FROM session_metadata WHERE session_id=?")
          .get<{ extra: string }>(request.publicSessionId!);
        expect(JSON.parse(saved!.extra)).toMatchObject({
          labels: ["triage", "agent"],
          inboxVisibility: "attention-only",
        });
        options = request;
        const queue = new MessageQueue();
        const incoming = queue.generator();
        const iterator = (async function* () {
          yield {
            type: "system" as const,
            subtype: "init" as const,
            session_id: nativeId,
          };
          for await (const message of incoming) {
            request.onNativeInputConsumed?.(nativeId, message.uuid!);
            consumed.push(message.uuid!);
            deliveredText.push(
              typeof message.message.content === "string"
                ? message.message.content
                : message.message.content
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join(""),
            );
            if (consumed.length === 2) nextConsumed();
            if (consumed.length === 1) {
              firstConsumed();
              await firstTurn;
            }
            yield {
              type: "result" as const,
              subtype: "success" as const,
              session_id: nativeId,
            };
          }
        })();
        return {
          queue,
          iterator,
          steer: async () => {
            steers++;
            return true;
          },
          abort: async () => {
            releaseFirst();
            await incoming.return();
          },
        };
      },
    } as unknown as AgentProvider;
    const supervisor = new Supervisor({
      provider,
      sessionMetadataService: metadata,
      defaultPermissionMode: "default",
      maxWorkers: 1,
    });
    const nativeOwner = nativeSessionCommandOwner({
      supervisor,
      creations: metadata.creations,
      globalInstructions: () => "Fixture guidance",
    });
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => (failed = resolve));
    const owner: typeof nativeOwner = {
      ...nativeOwner,
      start: (
        project,
        request,
        receipt,
        settled,
        onFailed,
        onConsumed,
        admitted,
        authorize,
      ) =>
        nativeOwner.start(
          project,
          request,
          receipt,
          settled,
          () => {
            onFailed();
            failed();
          },
          onConsumed,
          admitted,
          authorize,
        ),
    };
    const commands = new SessionCommands("A", store, owner, () => true);
    const launch = {
      id: "parent",
      launchId: "launch",
      management: true as const,
    };
    try {
      const project = {
        id: encodeProjectId(root),
        name: "Fixture",
        path: root,
      };
      const request = createSessionRequest.parse({
        requestId: "native-review-1",
        idleTimeoutSeconds: 42,
        projectId: project.id,
        provider: "codex",
        model: "fixture-model",
        thinking: "on:high",
        permissionMode: "bypassPermissions",
        prompt: "/clear",
        apiClient: "learn-harness",
        labels: [" TRIAGE ", "agent", "triage"],
        inboxVisibility: "attention-only",
        bootInstructions: { text: "Fixture boot" },
      });
      const creator =
        principal === "peer"
          ? {
              serverId: "peer-source",
              sessionId: "parent",
              launchId: "peer-launch",
              principal: { kind: "peer" as const },
              authentication: {
                credentialId: "fixture-peer",
                generation: 1,
                sessionAttribution: "source-attested" as const,
              },
            }
          : undefined;
      const receipt = commands.create(project, request, launch, creator);
      await commands.idle();
      await firstInput;
      const publicId = store.get(receipt.id)!.sessionId!;
      expect(publicId).not.toBe(nativeId);
      expect(deliveredText).toEqual(["/clear"]);
      expect(
        metadata.creations.get({ kind: "superuser" }, receipt.id),
      ).toMatchObject({
        sessionId: publicId,
        initialInputId: receipt.id,
        request: {
          input: { nativeReceiptId: receipt.id, idleTimeoutSeconds: 42 },
        },
        attempt: { delivery: "consumed" },
      });
      expect(store.get(receipt.id)).toMatchObject({
        state: "accepted",
        sessionId: publicId,
        delivery: "consumed",
        completion: "unknown",
        creator: { sessionId: "parent" },
      });
      expect(metadata.getMetadata(publicId)?.creationProvenance).toEqual({
        surface: "api",
      });
      const reopened = new SessionMetadataService({ database, dataDir: root });
      await reopened.initialize();
      expect(reopened.getMetadata(publicId)?.creationProvenance).toEqual({
        surface: "api",
      });
      expect(reopened.getMetadata(publicId)).toMatchObject({
        apiClient: "learn-harness",
        bootInstructions: { text: "Fixture boot" },
      });
      expect(store.get(receipt.id)?.creator.principal.kind).toBe(principal);
      expect(options).toMatchObject({
        model: "fixture-model",
        effort: "high",
        permissionMode: "bypassPermissions",
        globalInstructions: "Fixture guidance",
        withoutMcpServers: true,
        bootInstructions: {
          source: { text: "Fixture boot" },
          apiClient: "learn-harness",
        },
      });
      if (principal === "peer") {
        const named = commands.create(
          project,
          createSessionRequest.parse({
            requestId: "native-review-path",
            projectId: project.id,
            provider: "codex",
            prompt: "x",
            bootInstructions: { path: "/etc/hostname" },
          }),
          launch,
          creator,
        );
        await commands.idle();
        expect(store.get(named.id)).toMatchObject({ state: "failed" });
      }
      const nativeProcess = supervisor.getProcessForSession(publicId)!;
      expect(supervisor.getProcessForSession(nativeId)).toBeUndefined();
      expect(nativeProcess.hasAcceptedApiInput(receipt.id)).toBe(true);
      const session = {
        id: publicId,
        projectId: project.id,
        provider: "codex",
        title: null,
        updatedAt: "",
        state: "in-turn",
      };
      const input = inputRequest.parse({
        requestId: "native-input-1",
        type: "prompt",
        text: "Follow up",
      });
      const sent = await commands.input(session, input, launch);
      expect(sent).toMatchObject({
        state: "accepted",
        delivery: "unknown",
        completion: "unknown",
        input: { type: "prompt", delivery: "deferred", status: "queued" },
      });
      expect((await commands.input(session, input, launch)).id).toBe(sent.id);
      // Held in YA's queue during the active turn, not the native input queue.
      expect(nativeProcess.getInfo().queueDepth).toBe(0);
      expect(
        nativeProcess
          .getDeferredQueueSummary()
          .map((item) => [item.tempId, item.metadata?.origin]),
      ).toEqual([[sent.id, "coordination"]]);
      expect(commands.inputs(publicId, true)).toMatchObject([
        {
          id: sent.id,
          receiptId: sent.id,
          type: "prompt",
          delivery: "deferred",
          status: "queued",
          cancellable: true,
          text: "Follow up",
          creator: { origin: "coordination" },
        },
      ]);
      expect(steers).toBe(0);
      const before = await commands.follow(sent.id, {});
      const waiting = commands.follow(sent.id, {
        after: before.cursor,
        waitMs: "4000",
      });
      releaseFirst();
      await secondInput;
      expect(store.get(sent.id)).toMatchObject({
        delivery: "consumed",
        completion: "unknown",
        input: { status: "released" },
      });
      expect((await waiting).changed).toBe(true);
      expect(consumed).toEqual([receipt.id, sent.id]);
      expect(starts).toBe(1);
      expect(steers).toBe(0);
      store.update(receipt.id, { state: "uncertain", sessionId: null });
      expect(await commands.receipt(receipt.id)).toMatchObject({
        state: "accepted",
        sessionId: publicId,
        delivery: "consumed",
      });
      const queued = commands.create(
        project,
        {
          ...request,
          requestId: "native-review-2",
        },
        launch,
        creator,
      );
      await commands.idle();
      expect(store.get(queued.id)?.state).toBe("queued");
      await supervisor.abortProcess(nativeProcess.id);
      await failure;
      expect(store.get(queued.id)).toMatchObject({
        state: "uncertain",
        failure: { code: "launch_uncertain" },
      });
      expect(await commands.input(session, input, launch)).toMatchObject({
        id: sent.id,
        delivery: "consumed",
      });
      await expect(
        commands.input(
          session,
          { ...input, requestId: "native-input-2" },
          launch,
        ),
      ).rejects.toThrow("incumbent active native owner");
      expect(starts).toBe(2);
      // Assert outside the expected failure path: no swallowed provider assertion.
      expect(provenanceCountsAtStart).toEqual([1, 2]);
      expect(creatorCountsAtStart).toEqual([1, 1]);
    } finally {
      releaseFirst();
      commands.close();
      await Promise.all(
        supervisor
          .getAllProcesses()
          .map((process) => supervisor.abortProcess(process.id)),
      );
      await supervisor.stopBackgroundTasks();
      store.close();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("preserves batched input identities, rejects false push evidence, and tears down pending monitors on abort", async () => {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const store = new ApiReceiptStore(database);
  const queue = new MessageQueue();
  const subscriptions = new Set<() => void>();
  const subscribe = queue.subscribeYielded.bind(queue);
  vi.spyOn(queue, "subscribeYielded").mockImplementation((listener) => {
    const off = subscribe(listener);
    const release = () => {
      subscriptions.delete(release);
      off();
    };
    subscriptions.add(release);
    return release;
  });
  const controlled = createControllableIterator();
  const process = new Process(controlled.iterator, {
    projectPath: "/fixture",
    projectId: "p" as import("@yep-anywhere/shared").UrlProjectId,
    sessionId: "target",
    provider: "codex",
    queue,
    abortFn: async () => controlled.finish(),
  });
  const owner = nativeSessionCommandOwner({
    supervisor: {
      startSession: async () => {
        throw new Error("Unexpected launch");
      },
      getAllProcesses: () => [process],
      getProcessForSession: (id) => (id === "target" ? process : undefined),
    },
    globalInstructions: () => undefined,
  });
  let commands = new SessionCommands("A", store, owner, () => true);
  const session = {
    id: "target",
    projectId: "p",
    provider: "codex",
    title: null,
    updatedAt: "",
    state: "in-turn",
  };
  try {
    const push = vi.spyOn(queue, "push").mockImplementationOnce(() => {
      throw new Error("push rejected");
    });
    const failed = await commands.input(
      session,
      inputRequest.parse({
        requestId: "rejected-push",
        type: "prompt",
        delivery: "steer",
        text: "Rejected",
      }),
    );
    expect(queue.depth).toBe(0);
    expect(process.hasAcceptedApiInput(failed.id)).toBe(false);
    expect(await commands.receipt(failed.id)).toMatchObject({
      state: "uncertain",
      delivery: "uncertain",
    });
    push.mockRestore();
    const first = await commands.input(
      session,
      inputRequest.parse({
        requestId: "batched-first",
        type: "prompt",
        delivery: "steer",
        text: "First",
      }),
    );
    const second = await commands.input(
      session,
      inputRequest.parse({
        requestId: "batched-second",
        type: "prompt",
        delivery: "steer",
        text: "Second",
      }),
    );
    const combined = queue.concatDrain({ interrupted: true })!;
    expect(store.get(first.id)?.delivery).toBe("unknown");
    expect(store.get(second.id)?.delivery).toBe("unknown");
    queue.push(combined);
    const input = queue.generator();
    await input.next();
    await input.return();
    expect(store.get(first.id)?.delivery).toBe("consumed");
    expect(store.get(second.id)?.delivery).toBe("consumed");
    expect(process.hasConsumedApiInput(second.id)).toBe(true);
    const pending = await commands.input(
      session,
      inputRequest.parse({
        requestId: "aborted-input",
        type: "prompt",
        delivery: "steer",
        text: "Not consumed",
      }),
    );
    commands.close();
    commands = new SessionCommands("A", store, owner, () => true);
    // A replacement controller over the same process's receipts reattaches
    // the incumbent owner's evidence; delivery is still awaited.
    const recovered = await commands.follow(pending.id, { waitMs: "0" });
    expect(recovered.receipt?.delivery).toBe("unknown");
    const reattached = commands.follow(pending.id, { after: recovered.cursor });
    const resumedInput = queue.generator();
    await resumedInput.next();
    await resumedInput.return();
    expect(await reattached).toMatchObject({
      changed: true,
      receipt: { delivery: "consumed" },
    });
    const cancelled = await commands.input(
      session,
      inputRequest.parse({
        requestId: "cancelled-input",
        type: "prompt",
        delivery: "steer",
        text: "Cancel this",
      }),
    );
    const cancelBefore = await commands.follow(cancelled.id, { waitMs: "0" });
    const cancelledWait = commands.follow(cancelled.id, {
      after: cancelBefore.cursor,
    });
    expect(process.cancelUnconfirmedSteerMessage(cancelled.id)).toBe(true);
    expect(await cancelledWait).toMatchObject({
      changed: true,
      receipt: { delivery: "uncertain" },
    });
    expect(process.hasAcceptedApiInput(cancelled.id)).toBe(false);
    expect(await commands.receipt(cancelled.id)).toHaveProperty(
      "delivery",
      "uncertain",
    );
    expect(subscriptions.size).toBe(1); // Only Process's incumbent queue observer remains.
    const aborted = await commands.input(
      session,
      inputRequest.parse({
        requestId: "final-aborted",
        type: "prompt",
        delivery: "steer",
        text: "Never consumed",
      }),
    );
    expect(subscriptions.size).toBeGreaterThan(0);
    await process.abort();
    expect(store.get(aborted.id)).toMatchObject({
      state: "accepted",
      delivery: "uncertain",
    });
    expect(subscriptions.size).toBe(0);
  } finally {
    controlled.finish();
    await process.abort();
    commands.close();
    store.close();
    database.close();
  }
});

it("inherits routing by default and honors explicit pool and Direct choices", async () => {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const store = new ApiReceiptStore(database);
  const startSession = vi.fn(async (..._args: unknown[]) => ({
    sessionId: "child",
  }));
  const owner = nativeSessionCommandOwner({
    supervisor: {
      startSession,
      getAllProcesses: () => [],
      getProcessForSession: () => undefined,
    } as never,
    globalInstructions: () => undefined,
    projectDirectoryExists: async (path) => path !== "/removed",
    callerLaunch: (id) =>
      id === "parent"
        ? {
            model: "claude-opus-4-8",
            routerBinding: {
              id: "parent-pin",
              routerId: "router",
              accountId: "acct",
              provider: "claude",
              poolId: "pool",
              poolName: "Work-claude",
              policy: "weekly-pace",
              claudeAiConnectors: true,
            },
          }
        : undefined,
  });
  const commands = new SessionCommands("A", store, owner, () => true);
  const project = { id: "p", name: "Fixture", path: "/fixture" };
  const launch = {
    id: "parent",
    launchId: "launch",
    management: true as const,
  };
  const api = new CoreApi("A", {
    commands,
    projects: async () => ({ items: [project] }),
    providers: async () =>
      ["claude", "codex", "pi", "claude-gateway", "codex-oss"].map((id) => ({
        id,
        name: id,
        supportsSteering: true,
        supportsPermissionMode: true,
      })),
    sessions: async () => ({ items: [] }),
  });
  const app = new Hono<{
    Variables: { yaPrincipal: typeof SUPERUSER; yaApiLaunch: ApiLaunchContext };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", SUPERUSER);
    c.set("yaApiLaunch", launch);
    await next();
  });
  app.route("/v0", createV0Routes(api));
  try {
    const create = async (
      requestId: string,
      provider: CreateSessionRequest["provider"],
      extra: Record<string, unknown> = {},
    ) => {
      const response = await app.request("/v0/servers/self/sessions", {
        method: "POST",
        ...apiCommand({
          requestId,
          projectId: project.id,
          provider,
          prompt: "child work",
          ...extra,
        }),
      });
      expect(response.status, await response.clone().text()).toBe(202);
      const receipt = await response.json();
      await commands.idle();
      return store.get(receipt.id);
    };
    expect(await create("routed-child", "claude")).toMatchObject({
      state: "accepted",
      sessionId: "child",
    });
    // The caller's claude.ai connectors stay with the caller.
    expect(startSession.mock.calls[0]![3]).not.toHaveProperty(
      "routerClaudeAiConnectors",
    );
    // A fresh pick from the caller's pool with its policy and model.
    expect(startSession.mock.calls[0]![3]).toMatchObject({
      providerName: "claude",
      model: "claude-opus-4-8",
      routerId: "router",
      routerPoolId: "pool",
      routerPolicy: "weekly-pace",
    });
    expect(startSession.mock.calls[0]![3]).not.toHaveProperty(
      "routerAccountId",
    );
    expect(await create("other-provider", "codex")).toMatchObject({
      state: "failed",
      failure: {
        code: "admission_rejected",
        message: expect.stringContaining(
          'The caller uses the "Work-claude" pool for claude. To start codex, set routing to "direct".',
        ),
      },
    });
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(
      await create("explicit-pool", "codex", {
        routerId: "work-router",
        routerPoolId: "other-pool",
        routerPolicy: "weekly-pace",
        model: "release-model",
        thinking: "on:high",
        serviceTier: "priority",
        permissionMode: "plan",
        routerAllowCredits: true,
        routerSessionSize: "large",
      }),
    ).toMatchObject({ state: "accepted" });
    for (const inheritedOnly of ["routerAllowCredits", "routerSessionSize"])
      expect(startSession.mock.calls[0]![3]).not.toHaveProperty(inheritedOnly);
    expect(startSession.mock.calls[1]![2]).toBe("plan");
    expect(startSession.mock.calls[1]![3]).toMatchObject({
      providerName: "codex",
      routerId: "work-router",
      routerPoolId: "other-pool",
      routerPolicy: "weekly-pace",
      model: "release-model",
      effort: "high",
      serviceTier: "priority",
      routerAllowCredits: true,
      routerSessionSize: "large",
    });
    for (const extra of [
      { provider: "codex", routerAccountId: "acct" },
      { provider: "claude", routerPoolId: "pool" },
      { provider: "codex", routing: "direct" },
    ])
      expect(
        createSessionRequest.safeParse({
          requestId: "credits",
          projectId: "p",
          prompt: "work",
          routerAllowCredits: true,
          ...extra,
        }).success,
      ).toBe(false);
    const validRequest = (extra: Record<string, unknown>) =>
      createSessionRequest.safeParse({
        requestId: "session-size",
        projectId: "p",
        prompt: "work",
        ...extra,
      }).success;
    for (const routerSessionSize of ["small", "standard", "large"])
      for (const provider of ["claude", "codex", "antigravity"])
        expect(
          validRequest({ provider, routerPoolId: "pool", routerSessionSize }),
        ).toBe(true);
    for (const extra of [
      { provider: "claude", routerPoolId: "pool", routerSessionSize: "huge" },
      { provider: "claude", routerPoolId: "pool", routerSessionSize: "" },
      { provider: "claude", routerSessionSize: "small" },
      {
        provider: "codex",
        routerAccountId: "acct",
        routerSessionSize: "small",
      },
      { provider: "codex", routing: "direct", routerSessionSize: "small" },
      {
        provider: "codex",
        routing: "direct",
        routerPoolId: "pool",
        routerSessionSize: "small",
      },
    ])
      expect(validRequest(extra)).toBe(false);
    for (const extra of [
      { routerId: "work-router" },
      { routing: "direct", routerId: "work-router", routerPoolId: "pool" },
      { routerId: "bad\nrouter", routerPoolId: "pool" },
    ])
      expect(validRequest({ provider: "codex", ...extra })).toBe(false);
    expect(startSession.mock.calls[1]![3]).not.toHaveProperty(
      "routerAccountId",
      "acct",
    );
    // The router has no default model, so an explicit selection must name one.
    expect(
      await create("explicit-pool-no-model", "codex", {
        routerPoolId: "other-pool",
      }),
    ).toMatchObject({
      state: "failed",
      failure: {
        code: "admission_rejected",
        message: expect.stringContaining("Name a model"),
      },
    });
    expect(startSession).toHaveBeenCalledTimes(2);
    // The catalog keeps a project whose directory is gone; nothing can start.
    const removed = commands.create(
      { id: "gone", name: "Removed", path: "/removed" },
      createSessionRequest.parse({
        requestId: "removed-directory",
        projectId: "gone",
        provider: "claude",
        prompt: "child work",
      }),
      launch,
    );
    await commands.idle();
    expect(store.get(removed.id)).toMatchObject({
      state: "failed",
      failure: {
        code: "admission_rejected",
        message: expect.stringContaining("no longer exists"),
      },
    });
    expect(startSession).toHaveBeenCalledTimes(2);
    for (const provider of ["claude", "codex"] as const) {
      expect(
        await create(`direct-${provider}`, provider, { routing: "direct" }),
      ).toMatchObject({ state: "accepted" });
      const settings = startSession.mock.lastCall![3];
      expect(settings).toMatchObject({
        providerName: provider,
        model: undefined,
      });
      expect(settings).not.toHaveProperty("routerPoolId");
      expect(settings).not.toHaveProperty("routerAccountId");
      expect(settings).not.toHaveProperty("routerPolicy");
    }
    expect(startSession).toHaveBeenCalledTimes(4);
    expect(
      await create("default-router-pool", "claude", {
        routerPoolId: "default-pool",
        model: "release-model",
      }),
    ).toMatchObject({ state: "accepted" });
    expect(startSession.mock.lastCall![3]).toMatchObject({
      routerId: undefined,
      routerPoolId: "default-pool",
    });
    startSession.mockImplementationOnce(async () => {
      throw new RouterRefusedBeforeProvider(routerCreditsRequired(["12.5"]));
    });
    expect(
      await create("credits-only", "codex", {
        routerPoolId: "other-pool",
        model: "release-model",
      }),
    ).toMatchObject({
      state: "failed",
      failure: {
        code: "credits_required",
        message: expect.stringContaining("routerAllowCredits: true"),
      },
    });
    for (const [provider, model] of [
      ["pi", "ya-thor/Qwen/Qwen4-35B-A3B-FP8"],
      ["claude-gateway", "thor::Qwen/Qwen4-35B-A3B-FP8"],
      ["codex-oss", "Qwen/Qwen4-35B-A3B-FP8"],
    ] as const) {
      expect(
        await create(`local-${provider}`, provider, {
          model,
          thinking: "on:high",
        }),
      ).toMatchObject({ state: "accepted", sessionId: "child" });
      const settings = startSession.mock.lastCall![3];
      expect(settings).toMatchObject({
        providerName: provider,
        model,
        requestedModel: model,
        effort: "high",
        thinking: { type: "adaptive" },
      });
      for (const field of [
        "routerId",
        "routerPoolId",
        "routerAccountId",
        "routerPolicy",
      ])
        expect(settings).not.toHaveProperty(field);
    }

    expect(
      await create("direct-pi-default", "pi", { routing: "direct" }),
    ).toMatchObject({ state: "accepted" });
    expect(startSession.mock.lastCall![3]).toMatchObject({
      providerName: "pi",
      model: undefined,
    });

    startSession.mockClear();
    for (const [provider, extra] of [
      ["pi", { routerPoolId: "pool" }],
      ["claude-gateway", { routerAccountId: "account" }],
      ["codex-oss", { routing: "direct", routerPoolId: "pool" }],
      ["claude-ollama", {}], // Recognized launch provider, disabled in this fixture.
    ] as const) {
      const response = await app.request("/v0/servers/self/sessions", {
        method: "POST",
        ...apiCommand({
          requestId: `refused-${provider}`,
          projectId: project.id,
          provider,
          model: "release-model",
          prompt: "child work",
          ...extra,
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("invalid_request");
    }
    expect(startSession).not.toHaveBeenCalled();
  } finally {
    store.close();
    database.close();
  }
});

it("refuses an ambiguous Claude Gateway model as failed, not uncertain", async () => {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const store = new ApiReceiptStore(database);
  const root = await mkdtemp(join(tmpdir(), "ya-native-api-refusal-"));
  const metadata = new SessionMetadataService({ database, dataDir: root });
  await metadata.initialize();
  const startSession = vi.fn(async () => {
    throw new Error("A refused launch must not reach the provider");
  });
  const provider = {
    name: "claude-gateway",
    getAuthStatus: async () => ({
      installed: true,
      authenticated: true,
      enabled: true,
    }),
    getNewSessionNamespace: async () => ({
      family: "claude" as const,
      storageScope: root,
    }),
    // Two services advertise the model, so the union names it only qualified.
    getAvailableModels: async () => [
      { id: "thor-04::Qwen/Qwen4-35B-A3B-FP8", name: "Qwen (thor-04)" },
      { id: "thor-05::Qwen/Qwen4-35B-A3B-FP8", name: "Qwen (thor-05)" },
    ],
    startSession,
  } as unknown as AgentProvider;
  const supervisor = new Supervisor({
    provider,
    sessionMetadataService: metadata,
    defaultPermissionMode: "default",
    maxWorkers: 1,
  });
  const owner = nativeSessionCommandOwner({
    supervisor,
    creations: metadata.creations,
    globalInstructions: () => undefined,
  });
  const commands = new SessionCommands("A", store, owner, () => true);
  try {
    const project = { id: encodeProjectId(root), name: "Fixture", path: root };
    const receipt = commands.create(
      project,
      createSessionRequest.parse({
        requestId: "ambiguous-gateway-model",
        projectId: project.id,
        provider: "claude-gateway",
        model: "Qwen/Qwen4-35B-A3B-FP8",
        prompt: "child work",
      }),
      { id: "parent", launchId: "launch", management: true as const },
    );
    await commands.idle();
    expect(store.get(receipt.id)).toMatchObject({
      state: "failed",
      failure: {
        code: "startup-unavailable",
        message:
          'Model "Qwen/Qwen4-35B-A3B-FP8" is served by more than one Claude Gateway service; name one of: thor-04::Qwen/Qwen4-35B-A3B-FP8, thor-05::Qwen/Qwen4-35B-A3B-FP8',
      },
    });
    expect(startSession).not.toHaveBeenCalled();
    expect(
      metadata.creations.get({ kind: "superuser" }, receipt.id)?.attempt,
    ).toMatchObject({ state: "failed", failure: "launch-refused" });
  } finally {
    await supervisor.stopBackgroundTasks();
    store.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
