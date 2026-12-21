import {
  parseNativeSessionId,
  parseYaSessionId,
  type ProviderName,
} from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../src/sdk/messageQueue.js";
import type { HostedProviderRuntimeInfo } from "../src/sdk/providers/provider-runtime-host.js";
import type {
  AgentProvider,
  HostedNativeOwnerLink,
  StartSessionOptions,
} from "../src/sdk/providers/types.js";
import { Supervisor } from "../src/supervisor/Supervisor.js";

const mockListHostedProviderRuntimes = vi.hoisted(() =>
  vi.fn<() => Promise<HostedProviderRuntimeInfo[]>>(),
);
const mockHostedAntigravityOwnerLink = vi.hoisted(() =>
  vi.fn<() => HostedNativeOwnerLink>(),
);

vi.mock(
  "../src/sdk/providers/provider-runtime-host.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/sdk/providers/provider-runtime-host.js")
      >();
    return {
      ...actual,
      listHostedProviderRuntimes: mockListHostedProviderRuntimes,
    };
  },
);

vi.mock(
  "../src/sdk/providers/antigravity-owners.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../src/sdk/providers/antigravity-owners.js")
      >();
    return {
      ...actual,
      hostedAntigravityOwnerLink: mockHostedAntigravityOwnerLink,
    };
  },
);

import { SUPERUSER } from "../src/auth/principal.js";
import { serverAgentApiAdmission } from "../src/server-agent-api-admission.js";
import { holdQueueRecoveryAdmission } from "../src/server-restart-control.js";
import { reattachProviderRuntimes } from "../src/server-provider-reattach.js";

function makeRuntime(
  sessionId: string | undefined,
  providerName: ProviderName = "claude",
  overrides: Partial<HostedProviderRuntimeInfo> = {},
): HostedProviderRuntimeInfo {
  return {
    hostProtocolVersion: 3,
    runtimeId: `rt-${sessionId ?? "unbound"}`,
    sessionId,
    harness: providerName,
    providerSessionId: sessionId,
    providerName,
    projectPath: "/tmp/project",
    socketPath: "/tmp/rt.sock",
    pid: 12345,
    processGroupId: 12345,
    providerProcessGroupIds: [],
    state: "detached",
    startedAt: new Date().toISOString(),
    reattach: {
      permissionMode: "default",
    },
    worker: {
      queueDepth: 0,
      capabilities: {
        probeLiveness: false,
        getProviderActivity: false,
        getProviderRetention: false,
        refreshPromptCache: false,
        publishAgentctlSessionId: false,
        steer: false,
        setMaxThinkingTokens: false,
        setEffort: false,
        setSessionOptions: false,
        interrupt: false,
        supportedModels: false,
        supportedCommands: false,
        setModel: false,
        runProviderCommand: false,
      },
    },
    acceptsSessionTurns: true,
    ...overrides,
  };
}

function makeOwnerLink() {
  const link: HostedNativeOwnerLink = {
    expect: vi.fn(),
    update: vi.fn(),
    end: vi.fn(),
  };
  return link;
}

function makeHostedProvider(
  startSession: AgentProvider["startSession"],
  runtimeOwner: AgentProvider["runtimeOwner"] = "host",
): AgentProvider {
  return {
    name: "antigravity",
    displayName: "Antigravity",
    runtimeOwner,
    supportsPermissionMode: true,
    supportsThinkingToggle: false,
    supportsSlashCommands: false,
    supportsSteering: false,
    isInstalled: async () => true,
    isAuthenticated: async () => true,
    getAuthStatus: async () => ({
      installed: true,
      authenticated: true,
      enabled: true,
    }),
    getAvailableModels: async () => [],
    startSession,
  };
}

describe("reattachProviderRuntimes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockListHostedProviderRuntimes.mockReset();
    mockHostedAntigravityOwnerLink.mockReset();
  });

  it("reattaches with bounded concurrency (max 6) and retainedRuntimeOnly", async () => {
    const runtimes = Array.from({ length: 10 }, (_, index) =>
      makeRuntime(`session-${index + 1}`),
    );
    mockListHostedProviderRuntimes.mockResolvedValue(runtimes);

    let inFlight = 0;
    let maxInFlight = 0;
    const pending: Array<() => void> = [];
    const seenOptions: Array<unknown> = [];

    const reactivateSession = vi.fn(
      async (
        _projectPath: string,
        _sessionId: string,
        _permissionMode?: unknown,
        _modelSettings?: unknown,
        options?: unknown,
      ) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenOptions.push(options);
        await new Promise<void>((resolve) => {
          pending.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
        return {} as never;
      },
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const run = reattachProviderRuntimes(
      { reactivateSession: reactivateSession as never },
      { getEffectiveLaunchSettings: () => undefined },
    );

    await vi.waitFor(() => expect(pending.length).toBe(6));
    expect(maxInFlight).toBe(6);

    while (pending.length > 0 || reactivateSession.mock.calls.length < 10) {
      const release = pending.shift();
      if (release) release();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const complete = await run;
    expect(complete).toBe(true);
    expect(reactivateSession).toHaveBeenCalledTimes(10);
    expect(maxInFlight).toBe(6);
    expect(seenOptions).toEqual(
      Array.from({ length: 10 }, () => ({ retainedRuntimeOnly: true })),
    );
    logSpy.mockRestore();
  });

  it("marks incomplete and releases held Antigravity owner links when retained reattach fails or runtime is unbound", async () => {
    const links: HostedNativeOwnerLink[] = [];
    mockHostedAntigravityOwnerLink.mockImplementation(() => {
      const link = makeOwnerLink();
      links.push(link);
      return link;
    });

    const runtimes = [
      makeRuntime("ya_agy-ok", "antigravity", {
        binding: {
          version: 1,
          sessionId: parseYaSessionId("ya_agy-ok"),
          native: {
            family: "antigravity",
            storageScope: "/tmp/agy-scope",
            id: parseNativeSessionId("conv-ok"),
          },
        },
      }),
      makeRuntime("ya_agy-reaped", "antigravity", {
        binding: {
          version: 1,
          sessionId: parseYaSessionId("ya_agy-reaped"),
          native: {
            family: "antigravity",
            storageScope: "/tmp/agy-scope",
            id: parseNativeSessionId("conv-reaped"),
          },
        },
      }),
      makeRuntime(undefined, "antigravity", {
        binding: {
          version: 1,
          sessionId: parseYaSessionId("ya_agy-unbound"),
          native: {
            family: "antigravity",
            storageScope: "/tmp/agy-scope",
            id: parseNativeSessionId("conv-unbound"),
          },
        },
      }),
    ];
    mockListHostedProviderRuntimes.mockResolvedValue(runtimes);

    const reactivateSession = vi.fn(
      async (_projectPath: string, sessionId: string) => {
        if (sessionId === "ya_agy-reaped") {
          throw new Error(
            "Retained provider owner is unavailable; hosted cold continuation is not qualified",
          );
        }
        return {} as never;
      },
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const complete = await reattachProviderRuntimes(
      { reactivateSession: reactivateSession as never },
      { getEffectiveLaunchSettings: () => undefined },
    );

    expect(complete).toBe(false);
    expect(reactivateSession).toHaveBeenCalledTimes(2);
    expect(links).toHaveLength(3);
    // Every Antigravity conversation is held before reattachment begins.
    expect(links[0]?.expect).toHaveBeenCalledWith(
      {
        family: "antigravity",
        storageScope: "/tmp/agy-scope",
        id: "conv-ok",
      },
      true,
    );
    expect(links[0]?.end).not.toHaveBeenCalled();
    expect(links[1]?.end).toHaveBeenCalledWith("unattached");
    expect(links[2]?.end).toHaveBeenCalledWith("unattached");
    expect(errorSpy).toHaveBeenCalledWith(
      "[ProviderRuntimeHost] Failed to reattach session ya_agy-reaped:",
      expect.any(Error),
    );
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("skips readInstructionHistory and forwards retainedRuntimeOnly through Supervisor without cold spawning", async () => {
    const readInstructionHistory = vi.fn(async () => []);
    let capturedStartOptions: StartSessionOptions | undefined;
    const hostedStartSession = vi.fn(async (options: StartSessionOptions) => {
      capturedStartOptions = options;
      const queue = new MessageQueue();
      let finishIterator: (() => void) | undefined;
      let alive = true;
      return {
        iterator: (async function* () {
          await new Promise<void>((resolve) => {
            finishIterator = resolve;
          });
        })(),
        queue,
        abort: () => {
          alive = false;
          finishIterator?.();
        },
        isProcessAlive: () => alive,
      };
    });
    const hostedProvider = makeHostedProvider(hostedStartSession, "host");
    const instructionSettings = {
      providers: { antigravity: true },
      pathPrefix: "topics",
      pattern: "*.md",
      delayTurns: 0,
    };
    const supervisor = new Supervisor({
      provider: hostedProvider,
      maxWorkers: 1,
      getInstructionRestorationSettings: () => instructionSettings,
      readInstructionHistory,
    });

    try {
      const first = await supervisor.reactivateSession(
        "/tmp/project",
        "retained-session-1",
        "default",
        { providerName: "antigravity" },
        { retainedRuntimeOnly: true },
      );
      // Even at maxWorkers capacity, retainedRuntimeOnly reattach must not
      // fail or preempt already-reattached sibling workers.
      const second = await supervisor.reactivateSession(
        "/tmp/project",
        "retained-session-2",
        "default",
        { providerName: "antigravity" },
        { retainedRuntimeOnly: true },
      );
      expect(readInstructionHistory).not.toHaveBeenCalled();
      expect(capturedStartOptions?.retainedRuntimeOnly).toBe(true);
      expect(first.isTerminated).toBe(false);
      expect(second.isTerminated).toBe(false);
      await supervisor.abortProcess(first.id);
      await supervisor.abortProcess(second.id);
    } finally {
      await supervisor.stopBackgroundTasks();
    }

    const localStartSession = vi.fn();
    const localProvider = makeHostedProvider(localStartSession, "local");
    const localSupervisor = new Supervisor({
      provider: localProvider,
      getInstructionRestorationSettings: () => instructionSettings,
      readInstructionHistory,
    });

    try {
      await expect(
        localSupervisor.reactivateSession(
          "/tmp/project",
          "missing-retained-session",
          "default",
          { providerName: "antigravity" },
          { retainedRuntimeOnly: true },
        ),
      ).rejects.toThrow("Retained provider owner is unavailable");
      expect(localStartSession).not.toHaveBeenCalled();
      expect(readInstructionHistory).not.toHaveBeenCalled();
    } finally {
      await localSupervisor.stopBackgroundTasks();
    }
  });

  it("holds Agent API read admission across multi-wave reattach even without queue recovery and preserves an outer queue hold", async () => {
    const runtimes = Array.from({ length: 8 }, (_, index) =>
      makeRuntime(`session-${index}`),
    );
    mockListHostedProviderRuntimes.mockResolvedValue(runtimes);
    const wave2Gate = Promise.withResolvers<void>();
    const wave1Done = Promise.withResolvers<void>();
    let wave1Completed = 0;

    const read = vi.fn(async () => ({ ok: true }));
    const gatedRead = serverAgentApiAdmission(read);
    const supervisor = {
      reactivateSession: vi.fn(async (_projectPath: string, id: string) => {
        if (id === "session-7") {
          await wave2Gate.promise;
          throw new Error("simulated wave-2 failure");
        }
        wave1Completed++;
        if (wave1Completed >= 1) wave1Done.resolve();
      }),
    };
    const metadata = { getEffectiveLaunchSettings: () => undefined };

    const reattachPromise = reattachProviderRuntimes(
      supervisor as never,
      metadata,
    );
    await wave1Done.promise;

    // While wave-1 sessions have already reattached and wave-2 is still pending,
    // Agent API reads must get 503 controller_unavailable rather than stale not-running.
    await expect(
      gatedRead("followSession", SUPERUSER, {
        serverId: "self",
        sessionId: "session-7",
      }),
    ).rejects.toMatchObject({ status: 503, code: "controller_unavailable" });
    expect(read).not.toHaveBeenCalled();

    wave2Gate.resolve();
    expect(await reattachPromise).toBe(false);

    // Admission reopens cleanly after reattach settles (even with a failed worker).
    expect(
      await gatedRead("followSession", SUPERUSER, {
        serverId: "self",
        sessionId: "session-0",
      }),
    ).toEqual({ ok: true });

    // An outer queue recovery hold remains intact after reattach finishes.
    holdQueueRecoveryAdmission(true);
    try {
      mockListHostedProviderRuntimes.mockResolvedValue([
        makeRuntime("session-only"),
      ]);
      const okSupervisor = { reactivateSession: vi.fn(async () => {}) };
      expect(
        await reattachProviderRuntimes(okSupervisor as never, metadata),
      ).toBe(true);
      await expect(
        gatedRead("followSession", SUPERUSER, {
          serverId: "self",
          sessionId: "session-only",
        }),
      ).rejects.toMatchObject({ status: 503, code: "controller_unavailable" });
    } finally {
      holdQueueRecoveryAdmission(false);
    }
  });
});
