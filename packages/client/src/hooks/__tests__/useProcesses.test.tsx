import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetClientQueryControllerForTests } from "../../lib/clientQueryController";
import { resetClientSummaryStoreForTests } from "../../lib/clientSummaryStore";
import {
  resetProcessesForTests,
  type ProcessInfo,
  useProcesses,
} from "../useProcesses";

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    fetchJSON: vi.fn(),
    isRemoteClient: vi.fn(() => false),
    remoteState: {
      connection: null as { connection: object | null } | null,
    },
    activityBus: {
      on: vi.fn((event: string, handler: (data: unknown) => void) => {
        let set = handlers.get(event);
        if (!set) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(handler);
        return () => handlers.get(event)?.delete(handler);
      }),
      emit(event: string, data?: unknown) {
        for (const handler of handlers.get(event) ?? []) {
          handler(data);
        }
      },
      reset() {
        handlers.clear();
      },
    },
  };
});

vi.mock("../../api/client", () => ({
  fetchJSON: mocks.fetchJSON,
}));

vi.mock("../../lib/activityBus", () => ({
  activityBus: { on: mocks.activityBus.on },
}));

vi.mock("../../lib/connection", () => ({
  isRemoteClient: mocks.isRemoteClient,
}));

vi.mock("../../contexts/RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => mocks.remoteState.connection,
}));

const STARTED_AT = "2026-06-29T00:00:00.000Z";

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
}

function processInfo(
  sessionId: string,
  overrides: Partial<ProcessInfo> = {},
): ProcessInfo {
  return {
    id: `process-${sessionId}`,
    sessionId,
    projectId: "project-1" as ProcessInfo["projectId"],
    projectPath: "/tmp/project",
    projectName: "Project",
    state: "idle",
    startedAt: STARTED_AT,
    queueDepth: 0,
    sessionTitle: `Session ${sessionId}`,
    provider: "claude",
    ...overrides,
  };
}

function processesResponse(processes: ProcessInfo[] = []) {
  return {
    processes,
    terminatedProcesses: [],
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  resetClientSummaryStoreForTests();
  resetClientQueryControllerForTests();
  resetProcessesForTests();
  mocks.fetchJSON.mockReset();
  mocks.fetchJSON.mockResolvedValue(processesResponse());
  mocks.isRemoteClient.mockReset();
  mocks.isRemoteClient.mockReturnValue(false);
  mocks.remoteState.connection = null;
  mocks.activityBus.reset();
  mocks.activityBus.on.mockClear();
});

afterEach(() => {
  cleanup();
  resetProcessesForTests();
  resetClientQueryControllerForTests();
  resetClientSummaryStoreForTests();
  vi.useRealTimers();
});

describe("useProcesses", () => {
  it("fetches the process list once on mount and does not poll", async () => {
    mocks.fetchJSON.mockResolvedValue(
      processesResponse([processInfo("session-1")]),
    );

    const hook = renderHook(() => useProcesses());

    await settle();
    expect(hook.result.current.loading).toBe(false);
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
    expect(mocks.fetchJSON).toHaveBeenCalledWith(
      "/processes?includeTerminated=true",
    );
    expect(hook.result.current.processes).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
  });

  it("coalesces wake and reconnect refreshes", async () => {
    mocks.fetchJSON.mockResolvedValue(processesResponse());
    const hook = renderHook(() => useProcesses());
    await settle();
    expect(hook.result.current.loading).toBe(false);

    await act(async () => {
      mocks.activityBus.emit("refresh");
      mocks.activityBus.emit("reconnect");
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await settle();
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(2);
  });

  it("refreshes when a provider child session is created", async () => {
    const hook = renderHook(() => useProcesses());
    await settle();
    expect(hook.result.current.loading).toBe(false);

    await act(async () => {
      mocks.activityBus.emit("file-change", {
        type: "file-change",
        provider: "claude",
        relativePath: "project/parent/subagents/agent-child.meta.json",
        path: "/tmp/agent-child.meta.json",
        fileType: "agent-session",
        changeType: "create",
        timestamp: "2026-06-29T00:00:01.000Z",
      });
      await vi.advanceTimersByTimeAsync(500);
    });
    await settle();

    expect(mocks.fetchJSON).toHaveBeenCalledTimes(2);
  });

  it("does not refetch processes for session content updates", async () => {
    const hook = renderHook(() => useProcesses());
    await settle();
    expect(hook.result.current.loading).toBe(false);

    await act(async () => {
      mocks.activityBus.emit("session-updated", {
        type: "session-updated",
        sessionId: "session-1",
        projectId: "project-1",
        messageCount: 3,
        timestamp: "2026-08-23T00:00:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
  });

  it("patches custom titles from metadata events before refetching", async () => {
    mocks.fetchJSON.mockResolvedValue(
      processesResponse([
        processInfo("session-1", { sessionTitle: "Old title" }),
      ]),
    );

    const hook = renderHook(() => useProcesses());
    await settle();
    expect(hook.result.current.loading).toBe(false);

    act(() => {
      mocks.activityBus.emit("session-metadata-changed", {
        type: "session-metadata-changed",
        sessionId: "session-1",
        title: "Custom title",
        timestamp: "2026-06-29T00:00:01.000Z",
      });
    });

    expect(hook.result.current.processes[0]?.sessionTitle).toBe("Custom title");
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
  });

  it("stops calling a child running when held work leaves it out, without refetching", async () => {
    const running = (id: string) => ({
      id,
      parentSessionId: "session-1",
      updatedAt: STARTED_AT,
      status: "running" as const,
    });
    mocks.fetchJSON.mockResolvedValue(
      processesResponse([
        processInfo("session-1", {
          providerChildren: [running("a1"), running("a2")],
        }),
        processInfo("session-2", { providerChildren: [running("b1")] }),
      ]),
    );
    const hook = renderHook(() => useProcesses());
    await settle();
    const statuses = () =>
      hook.result.current.processes.map(({ providerChildren }) =>
        providerChildren?.map(({ status }) => status),
      );
    const phase = (providerPhase: object | null) =>
      act(() =>
        mocks.activityBus.emit("session-provider-phase-changed", {
          type: "session-provider-phase-changed",
          sessionId: "session-1",
          projectId: "project-1",
          providerPhase,
          timestamp: STARTED_AT,
        }),
      );
    phase(null);
    expect(statuses()).toEqual([["running", "running"], ["running"]]);
    phase({ phase: "background", work: [{ id: "a2", kind: "subagent" }] });
    expect(statuses()).toEqual([[undefined, "running"], ["running"]]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
  });

  it("orders child reports and list reads by when each began", async () => {
    const list = (status?: "running" | "completed") =>
      processesResponse([
        processInfo("session-1", {
          providerChildren: [
            {
              id: "a1",
              parentSessionId: "session-1",
              updatedAt: STARTED_AT,
              ...(status && { status }),
            },
          ],
        }),
      ]);
    const answers: Array<(list: ReturnType<typeof processesResponse>) => void> =
      [];
    mocks.fetchJSON.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    const hook = renderHook(() => useProcesses());
    const status = () =>
      hook.result.current.processes[0]?.providerChildren?.[0]?.status;
    const tick = () => act(() => vi.advanceTimersByTimeAsync(10));
    const report = async (...states: string[]) => {
      act(() =>
        mocks.activityBus.emit("session-provider-phase-changed", {
          type: "session-provider-phase-changed",
          sessionId: "session-1",
          projectId: "project-1",
          providerPhase: { phase: "generating" },
          subagents: states.map((status) => ({ id: "a1", status })),
          timestamp: STARTED_AT,
        }),
      );
      await tick();
    };
    await tick();

    // The event overtakes the answer to a request that began before it.
    await report("completed");
    await act(async () => answers[0]!(list("running")));
    expect(status()).toBe("completed");

    // A request made after the event is newer, whatever it says.
    act(() => void hook.result.current.refetch());
    await tick();
    await act(async () => answers[1]!(list("running")));
    expect(status()).toBe("running");
    // The same report again is news once a newer list said otherwise.
    await report("completed");
    expect(status()).toBe("completed");
    // A complete report that leaves the child out no longer calls it running.
    await report("running");
    expect(status()).toBe("running");
    await report();
    expect(status()).toBeUndefined();
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(2);
  });

  it("waits for remote connection readiness before fetching", async () => {
    mocks.isRemoteClient.mockReturnValue(true);
    mocks.remoteState.connection = null;

    const hook = renderHook(() => useProcesses());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.fetchJSON).not.toHaveBeenCalled();
    expect(hook.result.current.loading).toBe(true);

    mocks.remoteState.connection = { connection: {} };
    hook.rerender();

    await settle();
    expect(mocks.fetchJSON).toHaveBeenCalledTimes(1);
  });
});
