import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionMetadataService } from "../src/metadata/index.js";
import type { Process } from "../src/supervisor/Process.js";
import { SessionActivationCoordinator } from "../src/supervisor/SessionActivationCoordinator.js";
import type { Supervisor } from "../src/supervisor/Supervisor.js";

const mockHasHostedProviderRuntime = vi.hoisted(() =>
  vi.fn<(sessionId: string) => boolean>(),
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
      hasHostedProviderRuntime: mockHasHostedProviderRuntime,
    };
  },
);

import { shutdownProviderSessions } from "../src/server-provider-shutdown.js";

function makeProcess(
  sessionId: string,
  overrides: {
    canDetach?: boolean;
    detachError?: Error;
    abortError?: Error;
    abortResult?: { verifiedStopped: boolean };
    permissionMode?: Process["permissionMode"];
  } = {},
) {
  const detachForServerReload = vi.fn(async () => {
    if (overrides.detachError) throw overrides.detachError;
  });
  const abort = vi.fn(async () => {
    if (overrides.abortError) throw overrides.abortError;
    return overrides.abortResult ?? { verifiedStopped: true };
  });
  const process = {
    id: `proc-${sessionId}`,
    sessionId,
    provider: "antigravity",
    permissionMode: overrides.permissionMode ?? "default",
    requestedModel: "gemini-pro",
    serviceTier: undefined,
    thinking: undefined,
    appliedEffort: "high",
    queueDepth: 0,
    state: { type: "in-turn" },
    queuedCompactionBlocksInput: false,
    hasVolatileDeferredMessages: () => false,
    canDetachForServerReload: () => overrides.canDetach ?? true,
    detachForServerReload,
    abort,
    waitForPatientQueuePersistenceIdle: vi.fn(async () => undefined),
    getProviderRetentionSnapshot: () => ({ retained: false, reasons: [] }),
    isRetainingProviderWork: () => false,
    getLivenessSnapshot: () => ({ derivedStatus: "active" }),
  } as unknown as Process;
  return { process, detachForServerReload, abort };
}

function makeSupervisor(
  processes: Process[],
  prepareForServerReload: (process: Process) => Promise<void>,
  hasMatchingPersistedLaunchSettings: (process: Process) => boolean = () =>
    false,
): Supervisor {
  return {
    stopBackgroundTasks: vi.fn(async () => undefined),
    getAllProcesses: () => processes,
    getWorkerActivity: () => ({ queueLength: 0 }),
    prepareForServerReload: vi.fn(prepareForServerReload),
    hasMatchingPersistedLaunchSettings: vi.fn(
      hasMatchingPersistedLaunchSettings,
    ),
  } as unknown as Supervisor;
}

describe("shutdownProviderSessions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockHasHostedProviderRuntime.mockReset();
  });

  it("detaches on SIGHUP prepare timeout/failure only when persisted launch settings match live policy", async () => {
    mockHasHostedProviderRuntime.mockReturnValue(true);
    const stalledMatching = makeProcess("session-stalled-matching");
    const failingMatching = makeProcess("session-failing-matching");
    const supervisor = makeSupervisor(
      [stalledMatching.process, failingMatching.process],
      async (p) => {
        if (p.sessionId === "session-stalled-matching") {
          await new Promise<void>(() => {});
        }
        throw new Error("metadata flush failed");
      },
      () => true,
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    const startedAt = Date.now();
    const orderly = await shutdownProviderSessions(
      "SIGHUP",
      supervisor,
      undefined,
      { prepareTimeoutMs: 40 },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(orderly).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(stalledMatching.detachForServerReload).toHaveBeenCalledOnce();
    expect(stalledMatching.abort).not.toHaveBeenCalled();
    expect(failingMatching.detachForServerReload).toHaveBeenCalledOnce();
    expect(failingMatching.abort).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("aborts instead of detaching on SIGHUP prepare timeout/failure when persisted launch settings are stale", async () => {
    mockHasHostedProviderRuntime.mockReturnValue(true);
    const stalledStale = makeProcess("session-stalled-stale", {
      permissionMode: "default",
    });
    const failingStale = makeProcess("session-failing-stale", {
      permissionMode: "default",
    });
    const supervisor = makeSupervisor(
      [stalledStale.process, failingStale.process],
      async (p) => {
        if (p.sessionId === "session-stalled-stale") {
          await new Promise<void>(() => {});
        }
        throw new Error("metadata flush failed");
      },
      () => false,
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const orderly = await shutdownProviderSessions(
      "SIGHUP",
      supervisor,
      undefined,
      { prepareTimeoutMs: 40 },
    );

    expect(orderly).toBe(false);
    expect(stalledStale.detachForServerReload).not.toHaveBeenCalled();
    expect(stalledStale.abort).toHaveBeenCalledOnce();
    expect(failingStale.detachForServerReload).not.toHaveBeenCalled();
    expect(failingStale.abort).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      "[Shutdown] Error aborting session session-stalled-stale:",
      expect.any(Error),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[Shutdown] Error aborting session session-failing-stale:",
      expect.any(Error),
    );
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("checks durable committed launch settings against live process policy in SessionActivationCoordinator", () => {
    let pendingWrite = false;
    let persisted = {
      schemaVersion: 1 as const,
      revision: 1,
      permissionMode: "default" as const,
      requestedModel: "gemini-pro",
      serviceTier: null,
      thinking: null,
      effort: "high" as const,
    };
    const metadataService = {
      getEffectiveLaunchSettings: () => persisted,
      hasPendingMetadataWrite: () => pendingWrite,
    } as unknown as SessionMetadataService;
    const coordinator = new SessionActivationCoordinator({
      defaultPermissionMode: "default",
      sessionMetadataService: metadataService,
      getProcess: () => undefined,
      getProcessForSession: () => undefined,
      unregisterProcess: () => undefined,
      assertProviderOwnershipSettled: () => undefined,
      assertSessionSandboxSettings: () => undefined,
      restartProcess: async () => null,
    });

    const { process } = makeProcess("session-check", {
      permissionMode: "default",
    });
    expect(coordinator.hasMatchingPersistedLaunchSettings(process)).toBe(true);

    // Uncommitted in-memory mutation is not yet durable.
    pendingWrite = true;
    expect(coordinator.hasMatchingPersistedLaunchSettings(process)).toBe(false);
    pendingWrite = false;

    // Persisted bypassPermissions while live process was tightened to default.
    persisted = {
      ...persisted,
      permissionMode: "bypassPermissions" as never,
    };
    expect(coordinator.hasMatchingPersistedLaunchSettings(process)).toBe(false);
  });

  it("does not abort a hosted detachable worker when detachForServerReload fails on SIGHUP", async () => {
    mockHasHostedProviderRuntime.mockReturnValue(true);
    const hosted = makeProcess("session-detach-err", {
      detachError: new Error("worker socket closed"),
    });
    const supervisor = makeSupervisor([hosted.process], async () => undefined);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const orderly = await shutdownProviderSessions(
      "SIGHUP",
      supervisor,
      undefined,
      { prepareTimeoutMs: 50 },
    );

    expect(orderly).toBe(false);
    expect(hosted.detachForServerReload).toHaveBeenCalledOnce();
    expect(hosted.abort).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      "[Shutdown] Error detaching session session-detach-err:",
      expect.any(Error),
    );
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("keeps the abort fallback and error log for non-SIGHUP or non-detachable sessions", async () => {
    mockHasHostedProviderRuntime.mockImplementation(
      (sessionId) => sessionId === "session-non-detachable",
    );
    const nonDetachable = makeProcess("session-non-detachable", {
      canDetach: false,
    });
    const nonHosted = makeProcess("session-non-hosted", {
      canDetach: true,
    });
    const sighupSupervisor = makeSupervisor(
      [nonDetachable.process, nonHosted.process],
      async () => {
        throw new Error("save failed");
      },
      () => true,
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    expect(
      await shutdownProviderSessions("SIGHUP", sighupSupervisor, undefined, {
        prepareTimeoutMs: 50,
      }),
    ).toBe(false);
    expect(nonDetachable.detachForServerReload).not.toHaveBeenCalled();
    expect(nonDetachable.abort).toHaveBeenCalledOnce();
    expect(nonHosted.detachForServerReload).not.toHaveBeenCalled();
    expect(nonHosted.abort).toHaveBeenCalledOnce();

    mockHasHostedProviderRuntime.mockReturnValue(true);
    const sigtermHosted = makeProcess("session-sigterm", { canDetach: true });
    const sigtermSupervisor = makeSupervisor(
      [sigtermHosted.process],
      async () => {
        throw new Error("save failed");
      },
      () => true,
    );
    expect(
      await shutdownProviderSessions("SIGTERM", sigtermSupervisor, undefined),
    ).toBe(false);
    expect(sigtermHosted.detachForServerReload).not.toHaveBeenCalled();
    expect(sigtermHosted.abort).toHaveBeenCalledOnce();

    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
