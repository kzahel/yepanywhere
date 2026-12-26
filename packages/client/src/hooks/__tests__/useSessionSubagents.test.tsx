import { act, cleanup, renderHook } from "@testing-library/react";
import type {
  AppSessionSummary,
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
  SessionRelationshipPage,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalSessionItem } from "../../api/globalSessionItem";
import { activityBus } from "../../lib/activityBus";
import { resetClientQueryControllerForTests } from "../../lib/clientQueryController";
import {
  LOCAL_CLIENT_SUMMARY_SOURCE_KEY,
  reportGlobalSessionsCollectionSnapshot,
  reportSessionCollectionCreated,
  resetClientSummaryStoreForTests,
} from "../../lib/clientSummaryStore";
import { noteReceived } from "../../lib/receivedAt";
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
  processId: "p-parent",
  streamConnected: true,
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

  it("lists a boss's roster, without a created session the user took off it", async () => {
    publish(row("created"), row("taken-off"));
    provideProcesses(proc("added", { state: "idle" }));
    const underBoss = {
      members: [
        { projectId: PROJECT, sessionId: "added", sessionProjectId: OTHER },
        { projectId: PROJECT, sessionId: "created", sessionProjectId: OTHER },
      ],
    };
    const { result } = renderHook(() =>
      useSessionSubagents({ ...props, underBoss }),
    );
    await settle();
    const { active, inactive } = result.current.groups;
    expect(result.current.groups).toMatchObject({
      idleCount: 2,
      done: [],
      finishedCount: 0,
    });
    expect(inactive).toContainEqual(
      expect.objectContaining({
        id: "added",
        status: "idle",
        projectId: OTHER,
        bossProjectId: PROJECT,
      }),
    );
    expect(new Set([...active, ...inactive].map(({ id }) => id))).toEqual(
      new Set(["added", "created"]),
    );
  });

  it("ages reattached workers by session activity and links the roster's worker project", async () => {
    publish(
      row("claude", { projectId: PROJECT, updatedAt: at(-900000) }),
      row("agy"),
    );
    const members = ["claude", "agy", "codex", "stopped"].map((sessionId) => ({
      projectId: PROJECT,
      sessionId,
      sessionProjectId: OTHER,
      updatedAt: at(-600000),
    }));
    provideProcesses(
      ...["claude", "agy", "codex"].map((id) =>
        proc(id, {
          provider:
            id === "agy" ? "antigravity" : id === "claude" ? "claude" : "codex",
          startedAt: at(-30000),
          state: "idle",
          liveness: {
            ...liveness("idle", undefined),
            lastStateChangeAt: at(-1000),
            lastProviderMessageAt: id === "codex" ? at(-4000) : null,
            lastRawProviderEventSource:
              id === "codex" ? "codex:notification:skills/changed" : null,
          },
        }),
      ),
    );
    const { result } = renderHook(() =>
      useSessionSubagents({ ...props, underBoss: { members } }),
    );
    await settle();
    const rows = result.current.groups.inactive;
    expect(rows.find((r) => r.id === "claude")?.href).toContain(
      "/projects/work/",
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.updatedAt]))).toEqual({
      claude: at(-600000),
      agy: at(-60000),
      codex: at(-600000),
      stopped: at(-600000),
    });
  });

  it("drops an archived Done worker even while its creator record remains", async () => {
    publish(row("worker"));
    const { result, rerender } = renderHook(useSessionSubagents, {
      initialProps: {
        ...props,
        underBoss: {
          members: [
            {
              projectId: PROJECT,
              sessionId: "worker",
              sessionProjectId: OTHER,
              done: true as const,
            },
          ],
        },
      },
    });
    await settle();
    expect(result.current.groups.done).toHaveLength(1);
    act(() => publish(row("worker", { isArchived: true })));
    rerender({ ...props, underBoss: { members: [] } });
    await settle();
    expect(result.current.groups).toMatchObject({
      active: [],
      inactive: [],
      done: [],
    });
  });

  it("uses explicit Done until the roster reopens a worker and keeps native children separate", async () => {
    provideProcesses(proc("added", { state: "waiting-input" }));
    const member = {
      projectId: PROJECT,
      sessionId: "added",
      sessionProjectId: OTHER,
    };
    const input = (done?: true): SessionSubagentsOptions => ({
      ...props,
      underBoss: { members: [{ ...member, done }] },
      providerChildrenFromSession: [
        { ...native("survey", -3000), status: "failed" },
      ],
    });
    const { result, rerender } = renderHook(useSessionSubagents, {
      initialProps: input(true),
    });
    await settle();
    expect(result.current.groups).toMatchObject({
      done: [{ id: "added", status: "done" }],
      active: [],
      inactive: [],
      approvalCount: 0,
    });
    expect(result.current.nativeGroups?.failedCount).toBe(1);
    rerender(input());
    expect(result.current.groups).toMatchObject({
      done: [],
      active: [{ id: "added", status: "waiting-input" }],
      approvalCount: 1,
    });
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
    const { result, rerender } = renderHook(
      (options: SessionSubagentsOptions = props) =>
        useSessionSubagents(options),
    );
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

    // A stopped cross-project worker has neither a process nor a sidebar row.
    rerender({
      ...props,
      underBoss: {
        members: [
          {
            projectId: PROJECT,
            sessionId: "older",
            title: "Current roster title",
            hasTitleOverride: true,
          },
        ],
      },
    });
    expect(result.current.groups.inactive[0]).toMatchObject({
      title: "Current roster title",
      provider: "codex",
      status: "idle",
    });
    act(() => publish(row("older", { title: "First prompt" })));
    expect(result.current.groups.inactive[0]?.title).toBe(
      "Current roster title",
    );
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
      rerender({ ...owned, processState: "idle", processId: null });
      expect(statuses(result)).toEqual({ a1: "finished" });
      // Owned again, before the new process's stream connects.
      rerender({ ...owned, processId: "p-next", streamConnected: false });
      expect(statuses(result)).toEqual({ a1: "finished" });
      rerender({
        ...owned,
        processId: "p-next",
        sessionLiveness: evidence("in-turn", []),
      });
      expect(statuses(result)).toEqual({ a1: "finished" });
    });

    const render = (initialProps: SessionSubagentsOptions) =>
      renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, { initialProps });

    it("drops the whole record when its process is replaced or lost", async () => {
      const old = evidence(
        "in-turn",
        ["a2"],
        [
          { id: "a1", status: "failed" },
          { id: "a2", status: "running" },
        ],
      );
      const summaries = () =>
        noteReceived([
          child("a1", { status: "running" }),
          child("a2", { status: "running" }),
        ]);
      const owned = {
        ...props,
        providerChildrenFromSession: summaries(),
        sessionLiveness: old,
      };
      const { result, rerender } = render(owned);
      await settle(1_000);
      expect(statuses(result)).toEqual({ a1: "failed", a2: "running" });

      // A send restarted the process. The old snapshot is still in hand, also
      // when progress on the new stream is merged into it before a report.
      const replaced = {
        ...owned,
        processId: "p-next",
        sessionLiveness: {
          ...old,
          checkedAt: at(1_000),
          evidence: [...old.evidence, "stream-progress"],
        },
      };
      const gone = { a1: "finished", a2: "finished" };
      rerender({ ...replaced, streamConnected: false });
      expect(statuses(result)).toEqual(gone);
      expect(result.current.runningChildren).toEqual([]);
      rerender(replaced);
      expect(statuses(result)).toEqual(gone);

      // A read under the new process says the same as the first one did. It is
      // news: both run again, and the old failure does not hide that.
      rerender({ ...replaced, providerChildrenFromSession: summaries() });
      expect(statuses(result)).toEqual({ a1: "running", a2: "running" });

      rerender({ ...replaced, sessionLiveness: evidence("in-turn", ["a1"]) });
      expect(statuses(result)).toEqual({ a1: "running", a2: "finished" });

      // Losing the process ends the record for good.
      const lost = { ...owned, processState: "idle" as const };
      rerender({ ...lost, processId: null });
      expect(statuses(result)).toEqual(gone);
      rerender(lost);
      expect(statuses(result)).toEqual(gone);
    });

    it("keeps the record while the server restarts, until it says who runs", async () => {
      const children = (status?: "running") =>
        noteReceived([
          child("a1", { status }),
          child("a2", { status }),
          // Nobody reports on this one; it is judged by the turn.
          native("a3", -20_000),
        ]);
      const live = {
        ...props,
        providerChildrenFromSession: children(),
        sessionLiveness: evidence(
          "in-turn",
          ["a1"],
          [{ id: "a2", status: "failed" }],
        ),
      };
      // The stream completes, the snapshot goes and the turn reads idle.
      const restarting = {
        ...live,
        processId: undefined,
        processState: "idle" as const,
        streamConnected: false,
        sessionLiveness: null,
      };
      const before = { a1: "running", a2: "failed", a3: "running" };
      const start = async () => {
        const view = render(live);
        await settle();
        expect(statuses(view.result)).toEqual(before);
        view.rerender(restarting);
        expect(statuses(view.result)).toEqual(before);
        await settle(15_000);
        expect(statuses(view.result)).toEqual(before);
        return view;
      };

      // The same answer names the reattached process and its children.
      const { result, rerender } = await start();
      const back = {
        ...restarting,
        processId: "p-next",
        processState: "in-turn" as const,
        providerChildrenFromSession: children("running"),
      };
      rerender(back);
      expect(statuses(result)).toEqual({ ...before, a2: "running" });
      rerender({
        ...back,
        streamConnected: true,
        sessionLiveness: evidence("in-turn", ["a1"]),
      });
      expect(statuses(result)).toMatchObject({ a1: "running", a2: "finished" });

      // A child list can arrive before that answer, and is the next process's.
      const early = await start();
      const list = {
        ...restarting,
        providerChildrenFromSession: children("running"),
      };
      early.rerender(list);
      expect(statuses(early.result)).toEqual(before);
      early.rerender({ ...list, processId: "p-next" });
      expect(statuses(early.result)).toMatchObject({
        a1: "running",
        a2: "running",
      });

      // No process survived: everything ends at once, and stays ended.
      const lost = await start();
      const gone = { a1: "finished", a2: "finished", a3: "finished" };
      lost.rerender({ ...restarting, processId: null });
      expect(statuses(lost.result)).toEqual(gone);
      lost.rerender(restarting);
      expect(statuses(lost.result)).toEqual(gone);
    });

    it("keeps the whole record through a break until the stream reports", async () => {
      const summary = noteReceived([
        child("a1", { status: "completed" }),
        child("a2", { status: "running" }),
        child("a3"),
      ]);
      // a1 was resumed, a2 ended and a3 started after the session was read.
      const live = {
        ...props,
        providerChildrenFromSession: summary,
        sessionLiveness: evidence(
          "in-turn",
          ["a1", "a3"],
          [{ id: "a2", status: "completed" }],
        ),
      };
      const { result, rerender } = render(live);
      await settle();
      const reported = result.current;
      expect(statuses(result)).toEqual({
        a1: "running",
        a2: "completed",
        a3: "running",
      });
      rerender({ ...live, streamConnected: false });
      expect(result.current).toBe(reported);
      // Open again, and nothing reported yet.
      rerender(live);
      expect(result.current).toBe(reported);
      rerender({
        ...live,
        sessionLiveness: evidence(
          "in-turn",
          [],
          [
            { id: "a1", status: "failed" },
            { id: "a2", status: "completed" },
            { id: "a3", status: "completed" },
          ],
        ),
      });
      expect(statuses(result)).toEqual({
        a1: "failed",
        a2: "completed",
        a3: "completed",
      });
    });

    it("takes the children from whichever response was received last", async () => {
      const detail = (...children: ProviderChildSessionSummary[]) => ({
        ...props,
        providerChildrenFromSession: noteReceived(children),
      });
      const running = child("a1", { status: "running" });
      const completed = child("a1", { status: "completed" });

      // The process list is requested first and received last.
      let respond!: (response: object) => void;
      mocks.processes.mockReturnValue(
        new Promise((resolve) => {
          respond = resolve;
        }),
      );
      const { result, rerender } = render(props);
      await settle(1_000);
      rerender(detail(running));
      expect(statuses(result)).toEqual({ a1: "running" });
      await settle(1_000);
      respond({
        processes: [proc("parent", { providerChildren: [completed] })],
      });
      await settle();
      expect(statuses(result)).toEqual({ a1: "completed" });

      // The session is read again, and again with the same contents.
      await settle(1_000);
      rerender(detail(running));
      expect(statuses(result)).toEqual({ a1: "running" });
      await settle(1_000);
      provideProcesses(proc("parent", { providerChildren: [completed] }));
      act(() => activityBus.emitLocal("refresh", undefined));
      await settle(500);
      expect(statuses(result)).toEqual({ a1: "completed" });
      await settle(1_000);
      rerender(detail(running));
      expect(statuses(result)).toEqual({ a1: "running" });

      // An empty list counts when it is the later one, and only then.
      await settle(1_000);
      provideProcesses(proc("parent", { providerChildren: [] }));
      act(() => activityBus.emitLocal("refresh", undefined));
      await settle(500);
      expect(statuses(result)).toEqual({});
      await settle(1_000);
      rerender(detail(child("a2", { status: "running" })));
      expect(statuses(result)).toEqual({ a2: "running" });
    });

    it("holds back only the children whose status would be a guess", async () => {
      // A page load: owned, but the session read does not say in which state.
      // The process list in the cache is from before, and idle.
      provideProcesses(proc("parent", { state: "idle" }));
      const loading = {
        ...props,
        processState: "idle" as const,
        streamConnected: false,
        providerChildrenFromSession: [
          native("a1", -20_000),
          child("a2", { status: "running" }),
          child("a3", { status: "failed" }),
          child("a4", { settled: true }),
        ],
      };
      const { result, rerender } = renderHook<
        ReturnType<typeof useSessionSubagents>,
        SessionSubagentsOptions
      >(useSessionSubagents, { initialProps: loading });
      const reported = { a2: "running", a3: "failed", a4: "finished" };
      expect(statuses(result)).toEqual(reported);
      expect(result.current.runningChildren.map(({ id }) => id)).toEqual([
        "a2",
      ]);
      await settle();
      expect(statuses(result)).toEqual(reported);
      rerender({
        ...loading,
        processState: "in-turn",
        streamConnected: true,
        sessionLiveness: liveness("in-turn", undefined),
      });
      expect(statuses(result)).toEqual({ ...reported, a1: "running" });
      expect(result.current.runningChildren.map(({ id }) => id)).toEqual([
        "a1",
        "a2",
      ]);
      // A later break does not close the gate again.
      rerender({
        ...loading,
        processState: "in-turn",
        sessionLiveness: liveness("in-turn", undefined),
      });
      expect(statuses(result)).toEqual({ ...reported, a1: "running" });
    });

    it("dates the turn from the process list when the stream has no liveness", async () => {
      provideProcesses(
        proc("parent", {
          liveness: {
            ...liveness("in-turn", undefined),
            lastStateChangeAt: at(-30_000),
          },
        }),
      );
      const { result } = renderHook(() =>
        useSessionSubagents({
          ...props,
          providerChildrenFromSession: [
            native("this-turn", -20_000),
            native("last-turn", -40_000),
          ],
        }),
      );
      await settle();
      expect(statuses(result)).toEqual({
        "this-turn": "running",
        "last-turn": "finished",
      });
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
