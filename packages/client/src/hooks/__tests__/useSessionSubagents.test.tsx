import { act, cleanup, renderHook } from "@testing-library/react";
import type {
  AppSessionSummary,
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
  SessionRelationshipPage,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalSessionItem } from "../../api/client";
import { activityBus } from "../../lib/activityBus";
import { resetClientQueryControllerForTests } from "../../lib/clientQueryController";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportGlobalSessionsCollectionSnapshot,
  reportSessionCollectionCreated,
  resetClientSummaryStoreForTests,
} from "../../lib/clientSummaryStore";
import { type ProcessInfo, resetProcessesForTests } from "../useProcesses";
import {
  type SessionSubagentsOptions,
  useSessionSubagents,
} from "../useSessionSubagents";

const mocks = vi.hoisted(() => ({
  processes: vi.fn(),
  relationships: vi.fn(),
  version: { current: "0.15.1" },
  authority: {
    resolved: false,
    principal: { superuser: true, username: null as string | null },
  },
}));

vi.mock("../../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api/client")>()),
  fetchJSON: mocks.processes,
}));
vi.mock("../../contexts/SourceRuntimeContext", () => ({
  useCurrentSourceRuntime: () => ({
    sourceKey: "local",
    transport: { fetch: mocks.relationships },
    summary: { reportProviderRuntimeStatusSnapshot: () => {} },
  }),
}));
vi.mock("../useVersion", () => ({
  useVersion: () => ({ version: mocks.version }),
}));
vi.mock("../useActingPrincipal", () => ({
  useActingPrincipal: () => mocks.authority,
}));

const PROJECT = "main" as UrlProjectId;
const OTHER = "work" as UrlProjectId;
const NOW = Date.parse("2026-12-18T12:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();
const SOURCE = LOCAL_CLIENT_SUMMARY_SOURCE_KEY;
const props: SessionSubagentsOptions = {
  sessionId: "parent",
  projectId: PROJECT,
  basePath: "/-/remote/host",
  processState: "in-turn",
  ownsProcess: true,
  sessionLiveness: null,
};

function row(
  id: string,
  fields: Partial<AppSessionSummary> = {},
): AppSessionSummary & { projectName: string } {
  return {
    id,
    projectId: OTHER,
    provider: "codex",
    title: `Session ${id}`,
    fullTitle: null,
    createdBySessionId: "parent",
    ownership: { owner: "none" },
    isArchived: false,
    isStarred: false,
    createdAt: at(-900_000),
    updatedAt: at(-60_000),
    messageCount: 1,
    ...fields,
    projectName: fields.projectName ?? "Work",
  };
}

function publish(...sessions: GlobalSessionItem[]) {
  reportGlobalSessionsCollectionSnapshot(SOURCE, {
    query: { scope: "global-sessions" },
    sessions,
    hasMore: false,
  });
}

function proc(
  sessionId: string,
  fields: Partial<ProcessInfo> = {},
): ProcessInfo {
  return {
    id: `p-${sessionId}`,
    sessionId,
    projectId: OTHER,
    projectPath: "/test",
    projectName: "Work",
    sessionTitle: `Process ${sessionId}`,
    model: "gpt-5.4",
    provider: "codex",
    state: "in-turn",
    startedAt: at(-900_000),
    queueDepth: 0,
    ...fields,
  };
}

function liveness(
  state: SessionLivenessSnapshot["state"],
  providerRetention: SessionLivenessSnapshot["providerRetention"],
): SessionLivenessSnapshot {
  return {
    state,
    providerRetention,
    checkedAt: at(0),
    derivedStatus: "recently-active-unverified",
    activeWorkKind: "agent-turn",
    evidence: [`state:${state}`],
    lastProviderMessageAt: null,
    lastRawProviderEventAt: null,
    lastRawProviderEventSource: null,
    lastStateChangeAt: at(-900_000),
    lastVerifiedProgressAt: null,
    lastVerifiedIdleAt: null,
    lastLivenessProbeAt: null,
    lastLivenessProbeStatus: null,
    lastLivenessProbeSource: null,
    silenceMs: null,
    longSilenceThresholdMs: 300_000,
    queueDepth: 0,
    deferredQueueDepth: 0,
  };
}

function native(id: string, ms: number): ProviderChildSessionSummary {
  return {
    id,
    title: id,
    parentSessionId: "parent",
    agentType: "Plan",
    updatedAt: at(ms),
  };
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function provideProcesses(...processes: ProcessInfo[]) {
  mocks.processes.mockResolvedValue({ processes });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetClientQueryControllerForTests();
  resetClientSummaryStoreForTests();
  resetProcessesForTests();
  provideProcesses();
  mocks.relationships.mockReset();
  mocks.processes.mockClear();
  mocks.version.current = "0.15.1";
  mocks.authority.resolved = false;
  mocks.authority.principal = { superuser: true, username: null };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useSessionSubagents", () => {
  it("merges active and finished children, using live process lifecycle and prioritizing attention and unread", async () => {
    publish(
      row("question", {
        activity: "waiting-input",
        pendingInputType: "user-question",
        ownership: { owner: "self", processId: "p-question" },
      }),
      row("generating", { updatedAt: at(-1000) }),
      row("waiting", { updatedAt: at(-3000) }),
      row("background", { updatedAt: at(-2000) }),
      row("idle", {
        updatedAt: at(0),
        ownership: { owner: "self", processId: "p-idle" },
      }),
      row("unread", { updatedAt: at(-900_000), hasUnread: true }),
      row("external", {
        ownership: { owner: "external" },
        activity: "in-turn",
      }),
      row("unrelated", { createdBySessionId: "someone-else" }),
    );
    provideProcesses(
      proc("parent", {
        providerChildren: [
          native("fresh-native", -500),
          native("finished-native", -180_001),
        ],
      }),
      proc("question", { state: "waiting-input" }),
      proc("generating"),
      proc("waiting", {
        liveness: liveness("in-turn", {
          retained: false,
          reasons: [],
          foregroundWaits: [
            { id: "work", kind: "shell", label: "Waiting", source: "acp" },
          ],
        }),
      }),
      proc("background", {
        state: "idle",
        liveness: liveness("idle", {
          retained: true,
          reasons: ["background task"],
        }),
      }),
      proc("idle", { state: "idle" }),
    );
    const { result } = renderHook(() =>
      useSessionSubagents({
        ...props,
        providerChildrenFromSession: [native("stale-detail", 0)],
      }),
    );
    await settle();
    expect(
      result.current.groups.active.map(({ id, status }) => [id, status]),
    ).toEqual([
      ["question", "waiting-input"],
      ["fresh-native", "running"],
      ["generating", "generating"],
      ["background", "background"],
      ["waiting", "waiting"],
    ]);
    expect(result.current.groups.active[0]).toMatchObject({
      pendingInputType: "user-question",
      href: "/-/remote/host/projects/work/sessions/question",
      model: "gpt-5.4",
    });
    expect(result.current.groups.active[1]?.href).toBe(
      "/-/remote/host/projects/main/sessions/parent/agents/fresh-native",
    );
    expect(result.current.groups.inactive.map(({ id }) => id)).toEqual([
      "unread",
      "idle",
      "external",
      "finished-native",
    ]);
    expect(result.current.groups.approvalCount).toBe(1);
    expect(result.current.groups.unreadInactiveCount).toBe(1);
  });

  it("expires native activity on its deadline and honors explicit empty live child inventories", async () => {
    const child = native("recent child", -179_000);
    const { result, rerender } = renderHook<
      ReturnType<typeof useSessionSubagents>,
      SessionSubagentsOptions
    >(useSessionSubagents, {
      initialProps: { ...props, providerChildrenFromSession: [child] },
    });
    await settle();
    expect(result.current.groups.active.map(({ id }) => id)).toEqual([
      child.id,
    ]);
    await settle(999);
    expect(result.current.groups.active).toHaveLength(1);
    await settle(1);
    expect(result.current.groups.active).toHaveLength(0);
    expect(result.current.groups.inactive[0]?.href).toContain(
      "/agents/recent%20child",
    );
    rerender({
      ...props,
      processState: "idle",
      providerChildrenFromSession: [native("new", 0)],
    });
    expect(result.current.groups.active).toHaveLength(0);
    expect(result.current.groups.inactive[0]?.id).toBe("new");

    provideProcesses(proc("parent", { providerChildren: [] }));
    act(() => activityBus.emitLocal("refresh", undefined));
    await settle(500);
    expect(result.current.groups.inactive).toHaveLength(0);
  });

  it("preserves the snapshot and consumer render count on unrelated summary and process updates", async () => {
    publish(
      row("child"),
      ...Array.from({ length: 250 }, (_, i) =>
        row(`unrelated-${i}`, { createdBySessionId: "another" }),
      ),
    );
    provideProcesses(proc("child"), proc("unrelated-0"));
    const rendered = vi.fn();
    const { result } = renderHook(() => {
      rendered();
      return useSessionSubagents(props);
    });
    await settle();
    const snapshot = result.current;
    rendered.mockClear();
    act(() =>
      publish(
        row("unrelated-0", { createdBySessionId: "another", hasUnread: true }),
      ),
    );
    provideProcesses(
      proc("child"),
      proc("unrelated-0", { state: "waiting-input" }),
    );
    act(() => activityBus.emitLocal("refresh", undefined));
    await settle(500);
    expect(result.current).toBe(snapshot);
    expect(rendered).not.toHaveBeenCalled();

    act(() =>
      reportSessionCollectionCreated(SOURCE, {
        type: "session-created",
        session: row("new-child"),
        timestamp: at(500),
      }),
    );
    expect(result.current.groups.inactive.map(({ id }) => id)).toContain(
      "new-child",
    );
    provideProcesses(proc("child", { state: "idle" }));
    act(() => activityBus.emitLocal("refresh", undefined));
    await settle(500);
    expect(result.current.groups.active).toHaveLength(0);
    expect(result.current.groups.inactive.map(({ id }) => id)).toContain(
      "child",
    );
  });

  it("only reads the outgoing creator page for a resolved acting operator on a supported server", async () => {
    const endpoint = (sessionId: string, projectId: string) =>
      ({
        kind: "session",
        sessionId,
        projectId,
        provider: "codex",
        serverId: "self",
      }) as const;
    const edge = {
      type: "created_session",
      source: endpoint("parent", PROJECT),
      target: endpoint("older", OTHER),
      evidence: [
        {
          trust: "local-authenticated",
          observedAt: at(-900_000),
          title: "Older worker",
        },
      ],
    } satisfies SessionRelationshipPage["relationships"][number];
    mocks.relationships.mockResolvedValue({
      relationships: [
        edge,
        {
          ...edge,
          source: endpoint("someone-else", PROJECT),
          target: endpoint("wrong-source", OTHER),
        },
        {
          ...edge,
          target: {
            kind: "remote-session",
            serverId: "peer",
            sessionId: "remote",
          },
        },
      ],
      nextCursor: "bounded",
    } satisfies SessionRelationshipPage);
    const { result, rerender } = renderHook(() => useSessionSubagents(props));
    await settle();
    expect(mocks.relationships).not.toHaveBeenCalled();

    mocks.authority.resolved = true;
    mocks.authority.principal = { superuser: false, username: "guest" };
    rerender();
    await settle();
    mocks.authority.principal = { superuser: true, username: "switched-guest" };
    rerender();
    await settle();
    expect(mocks.relationships).not.toHaveBeenCalled();

    mocks.authority.principal.username = null;
    mocks.version.current = "0.11.0";
    rerender();
    await settle();
    expect(mocks.relationships).not.toHaveBeenCalled();

    mocks.version.current = "0.15.1";
    rerender();
    await settle();
    expect(mocks.relationships).toHaveBeenCalledExactlyOnceWith(
      "/projects/main/sessions/parent/relationships?limit=50&direction=outgoing&type=created_session",
      { signal: expect.any(AbortSignal) },
    );
    expect(result.current.groups.inactive).toEqual([
      expect.objectContaining({
        id: "older",
        title: "Older worker",
        href: "/-/remote/host/projects/work/sessions/older",
      }),
    ]);

    act(() => publish(row("older", { customTitle: "Renamed worker" })));
    expect(result.current.groups.inactive.map(({ title }) => title)).toEqual([
      "Renamed worker",
    ]);
    act(() => activityBus.emitLocal("refresh", undefined));
    await settle(180_000);
    expect(mocks.relationships).toHaveBeenCalledTimes(1);

    mocks.authority.principal = { superuser: false, username: "guest" };
    rerender();
    await settle();
    expect(mocks.relationships).toHaveBeenCalledTimes(1);
    expect(result.current.groups.inactive).toEqual([]);
  });

  it("updates a child phase from session-provider-phase-changed without refetching processes", async () => {
    publish(row("worker"));
    provideProcesses(proc("worker"));
    const { result } = renderHook(() => useSessionSubagents(props));
    await settle();
    expect(
      result.current.groups.active.map(({ id, status }) => [id, status]),
    ).toEqual([["worker", "generating"]]);
    const processCallsBefore = mocks.processes.mock.calls.length;

    act(() =>
      activityBus.emitLocal("session-provider-phase-changed", {
        type: "session-provider-phase-changed",
        sessionId: "worker",
        projectId: PROJECT,
        providerPhase: { phase: "waiting", workCount: 1 },
        timestamp: at(1_000),
      }),
    );
    await settle(500);
    expect(
      result.current.groups.active.map(({ id, status }) => [id, status]),
    ).toEqual([["worker", "waiting"]]);
    expect(mocks.processes).toHaveBeenCalledTimes(processCallsBefore);
  });

  describe("with the open session's stream", () => {
    const statuses = (result: {
      current: ReturnType<typeof useSessionSubagents>;
    }) =>
      Object.fromEntries(
        [
          ...result.current.groups.active,
          ...result.current.groups.inactive,
        ].map(({ id, status }) => [id, status]),
      );
    const child = (id: string, fields = {}) => ({
      ...native(id, -600_000),
      ...fields,
    });
    const evidence = (
      state: SessionLivenessSnapshot["state"],
      ids: string[],
      subagents?: { id: string; status: "running" | "completed" | "failed" }[],
    ) =>
      liveness(state, {
        retained: ids.length > 0,
        reasons: [],
        backgroundWork: ids.map((id) => ({
          id,
          kind: "subagent",
          label: id,
          source: "claude:task_started",
        })),
        ...(subagents ? { subagents } : {}),
      });

    it("follows each change without another process or session read", async () => {
      const children = [
        child("a1", { status: "running" }),
        child("a2", { status: "running" }),
      ];
      provideProcesses(proc("parent", { providerChildren: children }));
      const { result, rerender } = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, {
        initialProps: { ...props, providerChildrenFromSession: children },
      });
      await settle();
      const reads = mocks.processes.mock.calls.length;
      // Quiet for ten minutes, but reported: the activity window is not used.
      expect(statuses(result)).toEqual({ a1: "running", a2: "running" });

      const during = { ...props, providerChildrenFromSession: children };
      rerender({
        ...during,
        sessionLiveness: evidence(
          "in-turn",
          ["a1", "a2"],
          [{ id: "a1", status: "failed" }],
        ),
      });
      expect(statuses(result)).toEqual({ a1: "failed", a2: "running" });
      const settled = result.current;
      rerender({
        ...during,
        sessionLiveness: {
          ...evidence("in-turn", ["a2"], [{ id: "a1", status: "failed" }]),
          checkedAt: at(5_000),
        },
      });
      expect(result.current).toBe(settled);

      // The turn ends; the child it launched does not.
      rerender({
        ...during,
        processState: "idle",
        sessionLiveness: evidence(
          "idle",
          ["a2"],
          [{ id: "a1", status: "failed" }],
        ),
      });
      expect(statuses(result)).toEqual({ a1: "failed", a2: "running" });
      rerender({
        ...during,
        processState: "idle",
        sessionLiveness: evidence(
          "idle",
          [],
          [
            { id: "a1", status: "failed" },
            { id: "a2", status: "completed" },
          ],
        ),
      });
      expect(statuses(result)).toEqual({ a1: "failed", a2: "completed" });
      expect(mocks.processes).toHaveBeenCalledTimes(reads);
    });

    it("does not bring back an ended process's running children on resume", async () => {
      const children = [child("a1", { status: "running" })];
      const owned = { ...props, providerChildrenFromSession: children };
      const { result, rerender } = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, {
        initialProps: {
          ...owned,
          sessionLiveness: evidence("in-turn", ["a1"]),
        },
      });
      await settle();
      expect(statuses(result)).toEqual({ a1: "running" });
      rerender({ ...owned, processState: "idle", ownsProcess: false });
      expect(statuses(result)).toEqual({ a1: "finished" });
      // Owned again, before the new process's stream connects.
      rerender({ ...owned });
      expect(statuses(result)).toEqual({ a1: "finished" });
      rerender({ ...owned, sessionLiveness: evidence("in-turn", []) });
      expect(statuses(result)).toEqual({ a1: "finished" });
    });

    it("waits to name a silent provider's child until the turn is known", async () => {
      // A page load: owned, but the session read does not say in which state.
      const loading = {
        ...props,
        processState: "idle" as const,
        providerChildrenFromSession: [native("a1", -20_000)],
      };
      const { result, rerender } = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, {
        initialProps: loading,
      });
      expect(statuses(result)).toEqual({});
      rerender({
        ...loading,
        processState: "in-turn",
        sessionLiveness: liveness("in-turn", undefined),
      });
      expect(statuses(result)).toEqual({ a1: "running" });

      // A reported child needs no such wait.
      const reported = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, {
        initialProps: {
          ...loading,
          providerChildrenFromSession: [child("a2", { status: "running" })],
        },
      });
      expect(statuses(reported.result)).toEqual({ a2: "running" });
      await settle();
    });

    it("takes the turn from the process list when the stream reports none", async () => {
      const loading = {
        ...props,
        processState: "idle" as const,
        providerChildrenFromSession: [native("a1", -20_000)],
      };
      provideProcesses(proc("parent"));
      const { result } = renderHook(() => useSessionSubagents(loading));
      expect(statuses(result)).toEqual({});
      await settle();
      expect(statuses(result)).toEqual({ a1: "running" });

      provideProcesses(proc("parent", { state: "idle" }));
      act(() => activityBus.emitLocal("refresh", undefined));
      await settle(500);
      expect(statuses(result)).toEqual({ a1: "finished" });
    });

    it("ignores liveness the client made from stream activity", async () => {
      const children = [child("a1", { status: "running" })];
      const { result } = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, {
        initialProps: {
          ...props,
          providerChildrenFromSession: children,
          sessionLiveness: {
            ...liveness("in-turn", undefined),
            evidence: ["stream-progress"],
          },
        },
      });
      await settle();
      expect(statuses(result)).toEqual({ a1: "running" });
    });
  });
});
