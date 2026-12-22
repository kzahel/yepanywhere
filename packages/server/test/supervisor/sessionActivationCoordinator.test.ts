import { describe, expect, it, vi } from "vitest";
import {
  legacyGatewayServiceEntry,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { ClaudeGatewayProvider } from "../../src/sdk/providers/claude-gateway.js";
import { codexOSSProvider } from "../../src/sdk/providers/index.js";
import { Process } from "../../src/supervisor/Process.js";
import {
  SessionActivationCoordinator,
  type SessionActivationCoordinatorOptions,
} from "../../src/supervisor/SessionActivationCoordinator.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function coordinator(
  overrides: Partial<SessionActivationCoordinatorOptions> = {},
): SessionActivationCoordinator {
  return new SessionActivationCoordinator({
    defaultPermissionMode: "default",
    getProcess: () => undefined,
    getProcessForSession: () => undefined,
    unregisterProcess: () => {},
    assertProviderOwnershipSettled: () => {},
    assertSessionSandboxSettings: () => {},
    restartProcess: async () => null,
    ...overrides,
  });
}

describe("SessionActivationCoordinator", () => {
  it.each(["codex", "antigravity", "claude-gateway", "claude-ollama"] as const)(
    "restores the saved %s provider variant on a cold resume",
    async (provider) => {
      const readSessionProvider = vi.fn(async () => ({
        provider: "claude" as const,
      }));
      const state = coordinator({
        readSessionProvider,
        sessionMetadataService: {
          getProvider: () => provider,
          getEffectiveLaunchSettings: () => undefined,
          getRequestedModel: () => undefined,
        } as unknown as NonNullable<
          SessionActivationCoordinatorOptions["sessionMetadataService"]
        >,
      });
      const resolved = await state.resolveColdLaunchSettings(
        toUrlProjectId("/project"),
        "session",
      );
      expect(resolved.modelSettings.providerName).toBe(provider);
      expect(readSessionProvider).not.toHaveBeenCalled();
    },
  );

  it("uses the identity variant before the transcript family and falls back to discovery for legacy sessions", async () => {
    const readSessionProvider = vi.fn(async () => ({
      provider: "codex" as const,
    }));
    const state = coordinator({
      readSessionProvider,
      sessionMetadataService: {
        identities: {
          resolveYa: (id: string) =>
            id === "legacy"
              ? undefined
              : {
                  provider: "claude-gateway",
                  native: { family: "claude" },
                },
        },
        getEffectiveLaunchSettings: () => undefined,
        getRequestedModel: () => undefined,
      } as unknown as NonNullable<
        SessionActivationCoordinatorOptions["sessionMetadataService"]
      >,
    });
    const project = toUrlProjectId("/project");
    const bound = await state.resolveColdLaunchSettings(
      project,
      "2f7b4c18-f538-4d8d-a726-9767b77f6362",
    );
    expect(bound.modelSettings.providerName).toBe("claude-gateway");
    expect(readSessionProvider).not.toHaveBeenCalled();
    const legacy = await state.resolveColdLaunchSettings(project, "legacy");
    expect(legacy.modelSettings.providerName).toBe("codex");
  });

  it("snapshots after queued changes and uses applied effort rather than an unsent selection", async () => {
    const gate = deferred<void>();
    const process = {
      id: "process-1",
      sessionId: "source",
      isTerminated: false,
      permissionMode: "bypassPermissions",
      requestedModel: "default",
      resolvedModel: "resolved-source",
      model: "default",
      thinking: { type: "adaptive" },
      appliedEffort: "high",
      effort: "max",
      serviceTier: "priority",
    } as unknown as Process;
    const state = coordinator({ getProcessForSession: () => process });
    const change = state.enqueueConfiguration("source", async () => {
      await gate.promise;
      Object.assign(process, {
        permissionMode: "default",
        appliedEffort: "low",
      });
    });
    const snapshot = state.snapshotLaunchSettings(
      "project" as never,
      "source",
      "claude",
    );
    gate.resolve();
    await change;
    expect(await snapshot).toEqual({
      permissionMode: "default",
      requestedModel: "resolved-source",
      thinking: { type: "adaptive" },
      effort: "low",
      serviceTier: "priority",
    });
  });

  it("exposes one settled activation result to concurrent waiters", async () => {
    const activationGate = deferred<Process>();
    const state = coordinator();

    const activation = state.startActivation(
      "session-1",
      () => activationGate.promise,
    );
    const waiter = state.waitForActivation("session-1");
    let waiterSettled = false;
    void waiter.finally(() => {
      waiterSettled = true;
    });

    await Promise.resolve();
    expect(waiterSettled).toBe(false);

    const process = { id: "process-1" } as Process;
    activationGate.resolve(process);
    await expect(activation).resolves.toBe(process);
    await expect(waiter).resolves.toBe(true);
    await expect(state.waitForActivation("session-1")).resolves.toBe(false);
  });

  it("flushes the latest standing policy before reload and propagates write failures", async () => {
    const gate = deferred<void>();
    const writes: string[] = [];
    let fail = false;
    const state = coordinator({
      sessionMetadataService: {
        recordEffectiveLaunchSettings: async (
          _id: string,
          value: { permissionMode: string },
        ) => {
          writes.push(value.permissionMode);
          if (fail) throw new Error("disk unavailable");
        },
        flushPendingWrites: async () => {
          writes.push("flushed");
        },
      } as unknown as NonNullable<
        SessionActivationCoordinatorOptions["sessionMetadataService"]
      >,
    });
    const process = {
      id: "process-1",
      sessionId: "session-1",
      permissionMode: "bypassPermissions",
    } as Process;
    const pending = state.enqueueConfiguration("session-1", async () => {
      await gate.promise;
      Object.assign(process, { permissionMode: "default" });
    });
    const reload = state.prepareForServerReload(process);
    expect(writes).toEqual([]);
    gate.resolve();
    await pending;
    await reload;
    expect(writes).toEqual(["default", "flushed"]);
    fail = true;
    await expect(state.prepareForServerReload(process)).rejects.toThrow(
      "disk unavailable",
    );
    expect(writes).toEqual(["default", "flushed", "default"]);
  });

  describe("stopping process launch settings", () => {
    function stoppingFixture() {
      const gate = deferred<void>();
      const writes: string[] = [];
      let owner: Process | undefined;
      const state = coordinator({
        getProcessForSession: () => owner,
        sessionMetadataService: {
          recordEffectiveLaunchSettings: async (
            _id: string,
            value: { permissionMode: string },
          ) => {
            writes.push(value.permissionMode);
          },
        } as unknown as NonNullable<
          SessionActivationCoordinatorOptions["sessionMetadataService"]
        >,
      });
      const process = {
        id: "process-1",
        sessionId: "session-1",
        permissionMode: "default",
        isTerminated: false,
      } as Process;
      owner = process;
      // A configuration transition still running holds the scheduled save.
      const busy = state.enqueueConfiguration("session-1", () => gate.promise);
      Object.assign(process, { permissionMode: "plan" });
      state.scheduleLaunchSettingsPersistence(process, "permissionMode");
      const stop = (successor?: Process) => {
        Object.assign(process, { isTerminated: true });
        owner = successor;
        state.discardProcess(process);
      };
      return { state, process, writes, gate, busy, stop };
    }

    it("saves a mode change whose scheduled save the stop overtook", async () => {
      const { state, process, writes, gate, busy, stop } = stoppingFixture();

      const settled = state.settleStoppingProcessLaunchSettings(process);
      expect(state.settleStoppingProcessLaunchSettings(process)).toBe(settled);
      stop();
      gate.resolve();
      await busy;
      await settled;

      expect(writes).toEqual(["plan"]);
    });

    it("leaves the session to a successor that owns it by then", async () => {
      const { state, process, writes, gate, busy, stop } = stoppingFixture();

      const settled = state.settleStoppingProcessLaunchSettings(process);
      stop({ id: "process-2", sessionId: "session-1" } as Process);
      gate.resolve();
      await busy;
      await settled;

      expect(writes).toEqual([]);
    });
  });

  it("runs configuration transitions in request order", async () => {
    const firstGate = deferred<void>();
    const state = coordinator();
    const transitions: string[] = [];

    const first = state.enqueueConfiguration("session-1", async () => {
      transitions.push("first-start");
      await firstGate.promise;
      transitions.push("first-end");
      return 1;
    });
    const second = state.enqueueConfiguration("session-1", async () => {
      transitions.push("second");
      return 2;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(transitions).toEqual(["first-start"]);

    firstGate.resolve();
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    expect(transitions).toEqual(["first-start", "first-end", "second"]);
  });

  it("preserves appliedEffort when normalizing Antigravity thinking during an active turn", async () => {
    let appliedEffort: string | undefined;
    let queuedEffort: string | undefined;
    let thinking: unknown;
    const process = {
      id: "process-1",
      sessionId: "session-1",
      projectPath: "/tmp/proj",
      provider: "antigravity",
      permissionMode: "default",
      state: { type: "in-turn" },
      isTerminated: false,
      hasUnverifiedProviderOwnership: false,
      requestedModel: "gemini-4-neon",
      resolvedModel: "gemini-4-neon",
      model: "gemini-4-neon",
      get thinking() {
        return thinking;
      },
      get effort() {
        return queuedEffort ?? appliedEffort;
      },
      get appliedEffort() {
        return appliedEffort;
      },
      supportsSetModel: true,
      supportsEffortChange: true,
      supportsThinkingModeChange: false,
      supportsServiceTierChange: false,
      supportsInterrupt: true,
      getProviderRuntimeStatus: () => null,
      supportedModels: async () => [
        {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
      ],
      setEffort: async (next?: string) => {
        // Active turn queues without mutating appliedEffort yet.
        queuedEffort = next;
        return true;
      },
      updateThinkingConfig: (nextThinking: unknown, nextEffort?: string) => {
        thinking = nextThinking;
        appliedEffort = nextEffort;
      },
    } as unknown as Process;

    const state = coordinator({ getProcess: () => process });
    await state.reconfigureProcess("process-1", {
      thinking: { type: "adaptive", display: "summarized" },
      effort: "low",
    });

    expect(thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(appliedEffort).toBeUndefined();
    expect(queuedEffort).toBe("low");
  });

  it("keeps Codex combined changes on restart", async () => {
    let restarted = false;
    const codexSetModel = async () => {
      throw new Error("should not call live setModel on combined Codex switch");
    };
    const codexProcess = {
      id: "codex-1",
      sessionId: "session-codex",
      projectPath: "/tmp/proj",
      provider: "codex",
      permissionMode: "default",
      state: { type: "idle" },
      isTerminated: false,
      hasUnverifiedProviderOwnership: false,
      requestedModel: "gpt-6.2-sol",
      resolvedModel: "gpt-6.2-sol",
      model: "gpt-6.2-sol",
      thinking: { type: "adaptive", display: "summarized" },
      effort: "xhigh",
      appliedEffort: "xhigh",
      supportsSetModel: true,
      supportsEffortChange: true,
      supportsThinkingModeChange: false,
      supportsServiceTierChange: false,
      supportsInterrupt: true,
      getProviderRuntimeStatus: () => null,
      setModel: codexSetModel,
      setEffort: async () => true,
    } as unknown as Process;
    const codexCoordinator = coordinator({
      getProcess: () => codexProcess,
      restartProcess: async () => {
        restarted = true;
        return codexProcess;
      },
    });
    await codexCoordinator.reconfigureProcess("codex-1", {
      model: "gpt-6.1-terra",
      requestedModel: "gpt-6.1-terra",
      thinking: { type: "adaptive", display: "summarized" },
      effort: "medium",
    });
    expect(restarted).toBe(true);
  });

  it.each(["qualified legacy ID", "bare ID that later collides"] as const)(
    "switches live only within the Claude Gateway service for a %s",
    async (launch) => {
      const model = "org/shared-model";
      const startedBare = launch === "bare ID that later collides";
      const services = ["svc-a", "svc-b"].map((id) => ({
        ...legacyGatewayServiceEntry(`https://${id}.example.test`),
        id,
        effortLevels: ["low" as const],
      }));
      await ClaudeGatewayProvider.configureGatewayServices({
        services,
        defaultServiceId: "svc-a",
      });
      let defaultModels = startedBare ? ["other"] : ["other", model];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          Response.json({
            data: (url.startsWith(services[0]!.url)
              ? defaultModels
              : ["other", model]
            ).map((id) => ({ id })),
          }),
        ),
      );
      const provider = new ClaudeGatewayProvider({
        ensureReady: async () => null,
      });
      try {
        await provider.getAvailableModels();
        const requestedModel = startedBare ? model : `svc-b::${model}`;
        const route = await provider.resolveLaunchGatewayRoute(requestedModel);
        expect(route?.serviceId).toBe("svc-b");
        if (startedBare) {
          defaultModels = ["other", model];
          await provider.getAvailableModels();
          expect(ClaudeGatewayProvider.qualifiedIdsForBareModel(model)).toEqual(
            [`svc-a::${model}`, `svc-b::${model}`],
          );
        }

        const live: Array<string | undefined> = [];
        const restarts: Array<string | undefined> = [];
        const gatewayProcess = {
          id: "gateway-1",
          sessionId: "session-gateway",
          projectPath: "/tmp/proj",
          provider: "claude-gateway",
          permissionMode: "default",
          state: { type: "idle" },
          isTerminated: false,
          hasUnverifiedProviderOwnership: false,
          gatewayServiceId: startedBare ? route?.serviceId : undefined,
          requestedModel,
          resolvedModel: model,
          model: requestedModel,
          supportsSetModel: true,
          supportsEffortChange: true,
          supportsThinkingModeChange: false,
          supportsServiceTierChange: false,
          supportsInterrupt: true,
          getProviderRuntimeStatus: () => null,
          setModel: async (next?: string) => {
            live.push(next);
            return true;
          },
        } as unknown as Process;
        const gatewayCoordinator = coordinator({
          getProcess: () => gatewayProcess,
          restartProcess: async (_process, _path, _mode, settings) => {
            restarts.push(settings.model);
            return gatewayProcess;
          },
        });

        await gatewayCoordinator.reconfigureProcess("gateway-1", {
          model: "svc-b::other",
        });
        await gatewayCoordinator.reconfigureProcess("gateway-1", {
          model: "svc-a::other",
        });
        expect({ live, restarts }).toEqual({
          live: ["svc-b::other"],
          restarts: ["svc-a::other"],
        });
      } finally {
        await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
        vi.unstubAllGlobals();
      }
    },
  );

  it("restarts Codex OSS to resolve a default model from its resume source", async () => {
    const process = {
      id: "codex-oss-1",
      sessionId: "session-local",
      projectPath: "/tmp/project",
      provider: "codex-oss",
      permissionMode: "default",
      state: { type: "idle" },
      requestedModel: "vllm::prior-model",
      gatewayServiceId: "vllm",
      supportsSetModel: true,
      getProviderRuntimeStatus: () => null,
      setModel: vi.fn(),
    } as unknown as Process;
    const restartProcess = vi.fn(async () => process);
    const state = coordinator({ getProcess: () => process, restartProcess });
    const resolveRoute = vi
      .spyOn(codexOSSProvider, "resolveLaunchGatewayRoute")
      .mockRejectedValue(new Error("No gateway route without the saved model"));
    try {
      await state.reconfigureProcess(process.id, {
        model: undefined,
        requestedModel: "default",
      });
      expect(resolveRoute).not.toHaveBeenCalled();
      expect(process.setModel).not.toHaveBeenCalled();
      expect(restartProcess).toHaveBeenCalledWith(
        process,
        process.projectPath,
        "default",
        expect.objectContaining({
          model: undefined,
          requestedModel: "default",
        }),
      );
    } finally {
      resolveRoute.mockRestore();
    }
  });

  it("validates Antigravity reset-to-default against the default catalog entry and allows active-turn fixed-effort switch", async () => {
    const modelCalls: Array<string | undefined> = [];
    const effortCalls: Array<string | undefined> = [];
    let currentState: { type: string } = { type: "idle" };
    let currentModel = "gemini-pro-orchestrator-neon";
    let currentEffort: string | undefined;
    const process = {
      id: "agy-2",
      sessionId: "session-agy-2",
      projectPath: "/tmp/proj",
      provider: "antigravity",
      permissionMode: "default",
      get state() {
        return currentState;
      },
      isTerminated: false,
      hasUnverifiedProviderOwnership: false,
      get requestedModel() {
        return currentModel;
      },
      get resolvedModel() {
        return currentModel;
      },
      get model() {
        return currentModel;
      },
      thinking: { type: "adaptive", display: "summarized" },
      get effort() {
        return currentEffort;
      },
      get appliedEffort() {
        return currentEffort;
      },
      supportsSetModel: true,
      supportsEffortChange: true,
      supportsThinkingModeChange: false,
      supportsServiceTierChange: false,
      supportsInterrupt: true,
      getProviderRuntimeStatus: () => null,
      supportedModels: async () => [
        {
          id: "default",
          name: "Antigravity default",
          isDefault: true,
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
        {
          id: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
          supportsEffort: false,
          supportsAdaptiveThinking: false,
        },
      ],
      setModelAndEffort: async (next: { model?: string; effort?: string }) => {
        modelCalls.push(next.model);
        effortCalls.push(next.effort);
        currentModel = next.model ?? "default";
        currentEffort = next.effort;
        return true;
      },
      updateThinkingConfig: () => {},
    } as unknown as Process;

    const state = coordinator({ getProcess: () => process });
    // Fixed-effort model -> Antigravity default with medium effort must validate
    // against "default", not the old fixed-effort model.
    await state.reconfigureProcess("agy-2", {
      model: undefined,
      requestedModel: "default",
      thinking: { type: "adaptive", display: "summarized" },
      effort: "medium",
    });
    expect(modelCalls).toEqual([undefined]);
    expect(effortCalls).toEqual(["medium"]);

    // Active-turn switch back to fixed-effort model with Auto clears override
    // live without throwing 409.
    currentState = { type: "in-turn" };
    await state.reconfigureProcess("agy-2", {
      model: "gemini-pro-orchestrator-neon",
      requestedModel: "gemini-pro-orchestrator-neon",
      thinking: { type: "adaptive", display: "summarized" },
      effort: undefined,
    });
    expect(modelCalls).toEqual([undefined, "gemini-pro-orchestrator-neon"]);
    expect(effortCalls).toEqual(["medium", undefined]);
  });

  it("holds concurrent input during an Antigravity combined switch and clears rejected pending effort on rollback", async () => {
    const queue = new MessageQueue();
    const inputIterator = queue.generator();
    const modelStarted = deferred<void>();
    const modelGate = deferred<void>();
    const promptDelivered = deferred<void>();
    const ops: string[] = [];
    let rejectNextEffort = true;
    const process = new Process(
      (async function* () {
        yield {
          type: "system" as const,
          subtype: "init",
          session_id: "agy-real",
          model: "gemini-4-neon",
        };
        yield { type: "result" as const, session_id: "agy-real" };
        for await (const msg of inputIterator) {
          ops.push(`prompt:${String(msg.message.content)}`);
          yield { type: "result" as const, session_id: "agy-real" };
          if (msg.message.content === "concurrent-turn")
            promptDelivered.resolve();
        }
      })(),
      {
        projectPath: "/tmp/proj",
        projectId: toUrlProjectId("/tmp/proj"),
        sessionId: "agy-real",
        idleTimeoutMs: 60_000,
        queue,
        abortFn: () => {
          void inputIterator.return();
        },
        provider: "antigravity",
        model: "gemini-4-neon",
        requestedModel: "gemini-4-neon",
        thinking: { type: "adaptive", display: "summarized" },
        effort: "high",
        effortUpdatesActiveTurn: true,
        supportedModelsFn: async () => [],
        setModelFn: async (next) => {
          ops.push(`setModel:${next}`);
          if (next === "claude-opus-5-5") {
            modelStarted.resolve();
            await modelGate.promise;
          }
        },
        setEffortFn: async (next) => {
          ops.push(`setEffort:${next}`);
          if (rejectNextEffort && next === "low") {
            rejectNextEffort = false;
            throw new Error("effort rejected");
          }
        },
      },
    );
    try {
      await process.waitForProviderSessionId(1000);
      await new Promise<void>((resolve) => {
        if (process.state.type === "idle") {
          resolve();
          return;
        }
        const unsubscribe = process.subscribe((event) => {
          if (event.type === "state-change" && event.state.type === "idle") {
            unsubscribe();
            resolve();
          }
        });
      });
      const state = coordinator({ getProcess: () => process });

      // Start combined switch; queue ordinary input and attempt explicit Steer
      // of a queued patient entry while setModel is still awaiting.
      const patientDeferred = process.deferMessage(
        {
          text: "patient-turn",
          tempId: "patient-1",
          metadata: { deliveryIntent: "patient" },
        },
        { promoteIfReady: false },
      );
      expect(patientDeferred.success).toBe(true);
      const failedSwitch = state.reconfigureProcess("agy-real", {
        model: "claude-opus-5-5",
        requestedModel: "claude-opus-5-5",
        thinking: { type: "adaptive", display: "summarized" },
        effort: "low",
      });
      await modelStarted.promise;
      expect(process.queueMessage({ text: "concurrent-turn" }).success).toBe(
        true,
      );
      const blockedSteer =
        process.steerPatientDeferredMessagesThrough("patient-1");
      expect(blockedSteer.success).toBe(false);
      expect(blockedSteer.error).toMatch(
        /configuration change is in progress/i,
      );
      expect(
        process
          .getDeferredQueueSummary()
          .some((entry) => entry.tempId === "patient-1"),
      ).toBe(true);
      // Neither input may reach the provider queue before the switch settles.
      expect(ops).toEqual(["setModel:claude-opus-5-5"]);

      modelGate.resolve();
      await expect(failedSwitch).rejects.toThrow("effort rejected");

      // Both model and effort rolled back cleanly, no rejected pending effort
      // remains, and the held message now dispatches cleanly.
      expect(process.resolvedModel).toBe("gemini-4-neon");
      expect(process.effort).toBe("high");
      expect(process.appliedEffort).toBe("high");
      await promptDelivered.promise;
      expect(ops).toEqual([
        "setModel:claude-opus-5-5",
        "setEffort:low",
        "setModel:gemini-4-neon",
        "setEffort:high",
        "prompt:concurrent-turn",
      ]);
      expect(process.getDeferredQueueSummary()).toMatchObject([
        { tempId: "patient-1", metadata: { deliveryIntent: "patient" } },
      ]);
    } finally {
      await process.abort();
    }
  });

  it("keeps queued work paused when an Antigravity rollback fails until a later switch recovers", async () => {
    const queue = new MessageQueue();
    const inputIterator = queue.generator();
    const ordinaryDelivered = deferred<void>();
    const promptDelivered = deferred<void>();
    const ops: string[] = [];
    let failRollbackModel = true;
    let rejectModelChange = true;
    const process = new Process(
      (async function* () {
        yield {
          type: "system" as const,
          subtype: "init",
          session_id: "agy-rollback-fail",
          model: "gemini-4-neon",
        };
        yield { type: "result" as const, session_id: "agy-rollback-fail" };
        for await (const msg of inputIterator) {
          ops.push(`prompt:${String(msg.message.content)}`);
          yield { type: "result" as const, session_id: "agy-rollback-fail" };
          if (msg.message.content === "held-after-rollback-fail")
            ordinaryDelivered.resolve();
          if (msg.message.content === "patient-after-rollback-fail")
            promptDelivered.resolve();
        }
      })(),
      {
        projectPath: "/tmp/proj",
        projectId: toUrlProjectId("/tmp/proj"),
        sessionId: "agy-rollback-fail",
        idleTimeoutMs: 60_000,
        queue,
        abortFn: () => {
          void inputIterator.return();
        },
        provider: "antigravity",
        model: "gemini-4-neon",
        requestedModel: "gemini-4-neon",
        thinking: { type: "adaptive", display: "summarized" },
        effort: "high",
        effortUpdatesActiveTurn: true,
        supportedModelsFn: async () => [],
        setModelFn: async (next) => {
          ops.push(`setModel:${next}`);
          if (rejectModelChange && next === "claude-opus-5-5") {
            rejectModelChange = false;
            throw new Error("second native model command rejected");
          }
          if (failRollbackModel && next === "gemini-4-neon") {
            failRollbackModel = false;
            throw new Error("model rollback failed");
          }
        },
        setEffortFn: async (next) => {
          ops.push(`setEffort:${next}`);
        },
      },
    );
    try {
      await process.waitForProviderSessionId(1000);
      await new Promise<void>((resolve) => {
        if (process.state.type === "idle") {
          resolve();
          return;
        }
        const unsubscribe = process.subscribe((event) => {
          if (event.type === "state-change" && event.state.type === "idle") {
            unsubscribe();
            resolve();
          }
        });
      });
      const state = coordinator({ getProcess: () => process });

      await expect(
        state.reconfigureProcess("agy-rollback-fail", {
          model: "claude-opus-5-5",
          requestedModel: "claude-opus-5-5",
          thinking: { type: "adaptive", display: "summarized" },
          effort: "high",
        }),
      ).rejects.toThrow(/configuration rollback failed/);

      // Queued input and explicit Steer must remain paused under the partially
      // applied model until a later configuration switch recovers cleanly.
      expect(process.resolvedModel).toBe("gemini-4-neon");
      expect(
        process.queueMessage({ text: "held-after-rollback-fail" }).success,
      ).toBe(true);
      expect(
        process.deferMessage(
          {
            text: "patient-after-rollback-fail",
            tempId: "patient-2",
            metadata: { deliveryIntent: "patient" },
          },
          { promoteIfReady: false },
        ).success,
      ).toBe(true);
      expect(
        process.steerPatientDeferredMessagesThrough("patient-2").success,
      ).toBe(false);
      await Promise.resolve();
      expect(ops.some((op) => op.startsWith("prompt:"))).toBe(false);

      // Recovery switch succeeds and resumes held work under the recovered pair.
      await state.reconfigureProcess("agy-rollback-fail", {
        model: "gemini-4-neon",
        requestedModel: "gemini-4-neon",
        thinking: { type: "adaptive", display: "summarized" },
        effort: "high",
      });
      await ordinaryDelivered.promise;
      expect(process.getDeferredQueueSummary()).toMatchObject([
        { tempId: "patient-2", metadata: { deliveryIntent: "patient" } },
      ]);
      expect(
        process.promoteEligiblePatientDeferredMessages({
          quietSinceMs: Date.now() - 2_000,
        }).promoted,
      ).toBe(true);
      await promptDelivered.promise;
      expect(ops.slice(-2)).toEqual([
        "prompt:held-after-rollback-fail",
        "prompt:patient-after-rollback-fail",
      ]);
    } finally {
      await process.abort();
    }
  });
});
