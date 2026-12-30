import { Hono } from "hono";
import { get } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_LIMITED_USER_GRANTS,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { SUPERUSER } from "../../src/auth/principal.js";
import { createAgentApiRuntime } from "../../src/agent-api/runtime.js";
import { CoreApi } from "../../src/core-api/service.js";
import {
  SESSION_FOLLOW_INITIAL_DEADLINE_MS,
  createSessionStateSubscriber,
} from "../../src/core-api/session-follow.js";
import type { ApiSession } from "../../src/core-api/contracts.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import type { Process } from "../../src/supervisor/Process.js";
import type { ProcessEvent } from "../../src/supervisor/types.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { peerGrantOperations } from "../../src/peer-api/state.js";

function sessionFollowFixture() {
  let state = "in-turn";
  let updatedAt = "2026-12-14T08:00:00.000Z";
  let title: string | null = "Worker slice";
  const listeners = new Set<() => void>();
  let conversationReads = 0;

  const core = (serverId = "A") =>
    new CoreApi(serverId, {
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: async () => ({
        items: [
          {
            id: "s1",
            projectId: "p1" as UrlProjectId,
            provider: "claude",
            title,
            updatedAt,
            state,
          } satisfies ApiSession,
        ],
      }),
      subscribeSession: (_sessionId, onChange) => {
        listeners.add(onChange);
        return () => {
          listeners.delete(onChange);
        };
      },
      conversation: async () => {
        conversationReads++;
        throw new Error("followSession must never read conversation history");
      },
      followConversation: async () => {
        conversationReads++;
        throw new Error("followSession must never follow conversation history");
      },
    });

  const app = new Hono<{ Variables: { yaPrincipal: typeof SUPERUSER } }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(core()));

  return {
    app,
    core,
    activeListeners: () => listeners.size,
    conversationReads: () => conversationReads,
    notify() {
      for (const listener of [...listeners]) listener();
    },
    setState(next: string) {
      state = next;
      updatedAt = "2026-12-14T08:01:00.000Z";
      for (const listener of [...listeners]) listener();
    },
    setUpdatedAt(next: string) {
      updatedAt = next;
      for (const listener of [...listeners]) listener();
    },
    setTitle(next: string | null) {
      title = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

const followPath = "/v0/servers/A/sessions/s1/follow";

afterEach(() => vi.useRealTimers());

describe("v0 followSession", () => {
  it("ignores updatedAt-only ticks, wakes on state transitions, scopes cursors by server, and never touches conversation", async () => {
    vi.useFakeTimers();
    const f = sessionFollowFixture();

    const initialRes = await f.app.request(followPath);
    expect(initialRes.status).toBe(200);
    const initial = await initialRes.json();
    expect(initial).toMatchObject({
      changed: true,
      session: { id: "s1", state: "in-turn", title: "Worker slice" },
    });
    expect(initial.cursor).toMatch(/^s1\.[a-f0-9]{64}$/);
    expect(f.activeListeners()).toBe(0);
    expect(f.conversationReads()).toBe(0);

    // waitMs=0 returns unchanged immediately without leaving timers behind
    const immediateRes = await f.app.request(
      `${followPath}?after=${initial.cursor}&waitMs=0`,
    );
    expect(immediateRes.status).toBe(200);
    expect(await immediateRes.json()).toEqual({
      cursor: initial.cursor,
      changed: false,
      session: null,
    });
    expect(vi.getTimerCount()).toBe(0);

    // updatedAt-only ticks must not wake the wait; elapsed waitMs returns unchanged
    let settled = false;
    const waiting = Promise.resolve(
      f.app.request(`${followPath}?after=${initial.cursor}&waitMs=4000`),
    ).then((res) => {
      settled = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.activeListeners()).toBe(1);
    f.setUpdatedAt("2026-12-14T08:00:05.000Z");
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(3900);
    const timedOut = await (await waiting).json();
    expect(timedOut).toEqual({
      cursor: initial.cursor,
      changed: false,
      session: null,
    });
    expect(f.activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Real state transition wakes immediately
    const wakePromise = f.app.request(
      `${followPath}?after=${initial.cursor}&waitMs=4000`,
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(f.activeListeners()).toBe(1);
    f.setState("idle");
    const woken = await (await wakePromise).json();
    expect(woken).toMatchObject({
      changed: true,
      session: { id: "s1", state: "idle" },
    });
    expect(woken.cursor).not.toBe(initial.cursor);
    expect(f.activeListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Foreign server cursor yields immediate replacement state
    const foreign = await f.core("B").read("followSession", SUPERUSER, {
      serverId: "B",
      sessionId: "s1",
      query: { after: woken.cursor, waitMs: "4000" },
    });
    expect(foreign).toMatchObject({
      changed: true,
      session: { id: "s1", state: "idle" },
    });
    expect(f.conversationReads()).toBe(0);
  });

  it("wakes when queuedInputs changes even while session state stays idle", async () => {
    vi.useFakeTimers();
    let queuedInputs = 1;
    let inTurnDurationMs = 1;
    const listeners = new Set<() => void>();
    const core = new CoreApi("A", {
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: async () => ({
        items: [
          {
            id: "s1",
            projectId: "p1" as UrlProjectId,
            provider: "claude",
            title: "Patient worker",
            updatedAt: "2026-12-14T08:00:00.000Z",
            state: "idle",
          },
        ],
      }),
      sessionInspection: () => ({
        settings: {
          source: "live",
          requestedModel: null,
          model: null,
          thinking: null,
          effort: null,
          permissionMode: "default",
          serviceTier: null,
        },
        routing: { mode: "direct" },
        queuedInputs,
        busyness: {
          turnStartedAt: "2026-12-14T08:00:00.000Z",
          inTurnDurationMs: inTurnDurationMs++,
          steerable: true,
          queuedByDelivery: { deferred: 0, patient: queuedInputs, steer: 0 },
          oldestQueuedAt: null,
          compactionBlocked: false,
          providerRetainingWork: false,
        },
      }),
      subscribeSession: (_sessionId, onChange) => {
        listeners.add(onChange);
        return () => {
          listeners.delete(onChange);
        };
      },
    });

    const initial = (await core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { waitMs: "4000" },
    })) as {
      cursor: string;
      changed: boolean;
      session: { queuedInputs?: number };
    };
    expect(initial).toMatchObject({
      changed: true,
      session: { id: "s1", state: "idle", queuedInputs: 1 },
    });

    const pending = core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { after: initial.cursor, waitMs: "4000" },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(listeners.size).toBe(1);

    // The turn's age alone, which differs at every read, wakes nobody.
    for (const listener of [...listeners]) listener();
    await vi.advanceTimersByTimeAsync(10);
    expect(listeners.size).toBe(1);

    queuedInputs = 0;
    for (const listener of [...listeners]) listener();
    const woken = await pending;
    expect(woken).toMatchObject({
      changed: true,
      session: { id: "s1", state: "idle", queuedInputs: 0 },
    });
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("enforces the four-second first-read deadline on stalled session reads and releases listeners", async () => {
    vi.useFakeTimers();
    const listeners = new Set<() => void>();
    const core = new CoreApi("A", {
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: () => new Promise(() => {}),
      subscribeSession: (_sessionId, onChange) => {
        listeners.add(onChange);
        return () => {
          listeners.delete(onChange);
        };
      },
    });
    const pending = core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { waitMs: "4000" },
    });
    const assertion = expect(pending).rejects.toMatchObject({
      status: 503,
      code: "controller_unavailable",
    });
    expect(listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(SESSION_FOLLOW_INITIAL_DEADLINE_MS);
    await assertion;
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wakes on launching -> established transition via receipt store and enforces limited user visibility", async () => {
    vi.useFakeTimers();
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const store = new ApiReceiptStore(database);
    const commands = new SessionCommands(
      "A",
      store,
      {
        start: async () => {
          throw new Error("unused");
        },
      },
      () => true,
    );
    const { receipt } = store.reserve({
      requestId: "launch-follow-test-1",
      kind: "createSession",
      projectId: "p1",
      sessionId: null,
      creator: {
        serverId: "A",
        sessionId: "parent",
        launchId: "launch-1",
        principal: { kind: "superuser" },
      },
      destinationServerId: "A",
      payload: { projectId: "p1", provider: "codex", prompt: "Work" },
      launch: { provider: "codex", permissionMode: "default" },
    });
    store.update(receipt.id, { sessionId: "child" });

    const established: ApiSession[] = [];
    const sessionListeners = new Set<() => void>();
    const core = new CoreApi("A", {
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: async () => ({ items: [...established] }),
      commands,
      subscribeSession: (_sessionId, onChange) => {
        sessionListeners.add(onChange);
        return () => {
          sessionListeners.delete(onChange);
        };
      },
    });

    // Limited user without grants gets 404 just like plain session reads
    const limited = {
      kind: "limited" as const,
      username: "guest",
      grants: EMPTY_LIMITED_USER_GRANTS,
      locked: true,
      switched: false,
      via: "direct" as const,
    };
    await expect(
      core.read("followSession", limited, {
        serverId: "A",
        sessionId: "child",
      }),
    ).rejects.toMatchObject({ status: 404, code: "session_not_found" });

    // Superuser observes initial launching state
    const initial = (await core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "child",
      query: { waitMs: "4000" },
    })) as { cursor: string; changed: boolean; session: ApiSession | null };
    expect(initial).toMatchObject({
      changed: true,
      session: { id: "child", state: "launching" },
    });
    expect(sessionListeners.size).toBe(0);

    // Follow while launching, then transition receipt -> accepted with live session
    const waiting = core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "child",
      query: { after: initial.cursor, waitMs: "4000" },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionListeners.size).toBe(1);

    established.push({
      id: "child",
      projectId: "p1",
      provider: "codex",
      title: "Started",
      updatedAt: "2026-12-14T08:05:00.000Z",
      state: "in-turn",
    });
    store.update(receipt.id, { state: "accepted" });

    const woken = await waiting;
    expect(woken).toMatchObject({
      changed: true,
      session: { id: "child", state: "in-turn", title: "Started" },
    });
    expect(sessionListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    database.close();
  });

  it("reports launching and wakes on resumeSession accepted or failed transitions without losing existing metadata", async () => {
    vi.useFakeTimers();
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const store = new ApiReceiptStore(database);
    const commands = new SessionCommands(
      "A",
      store,
      {
        start: async () => {
          throw new Error("unused");
        },
      },
      () => true,
    );
    let sessionState = "not-running";
    const sessionListeners = new Set<() => void>();
    const core = new CoreApi("A", {
      projects: async () => ({ items: [] }),
      providers: async () => [],
      sessions: async () => ({
        items: [
          {
            id: "s1",
            projectId: "p1",
            provider: "claude",
            title: "Existing worker",
            updatedAt: "2026-12-21T09:11:42.000Z",
            state: sessionState,
          },
        ],
      }),
      commands,
      subscribeSession: (_sessionId, onChange) => {
        sessionListeners.add(onChange);
        return () => {
          sessionListeners.delete(onChange);
        };
      },
    });

    const { receipt } = store.reserve({
      requestId: "resume-follow-test-1",
      kind: "resumeSession",
      projectId: "p1",
      sessionId: "s1",
      creator: {
        serverId: "A",
        sessionId: "parent",
        launchId: "launch-1",
        principal: { kind: "superuser" },
      },
      destinationServerId: "A",
      payload: { prompt: "Continue" },
    });

    // Existing session reports launching while resume is dispatching, preserving title/provider
    const initial = (await core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { waitMs: "4000" },
    })) as { cursor: string; changed: boolean; session: ApiSession | null };
    expect(initial).toMatchObject({
      changed: true,
      session: {
        id: "s1",
        state: "launching",
        title: "Existing worker",
        provider: "claude",
      },
    });

    // Follow wakes cleanly when resume transitions to accepted + in-turn
    const waitingAccepted = core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { after: initial.cursor, waitMs: "4000" },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(sessionListeners.size).toBe(1);
    sessionState = "in-turn";
    store.update(receipt.id, { state: "accepted" });
    expect(await waitingAccepted).toMatchObject({
      changed: true,
      session: { id: "s1", state: "in-turn", title: "Existing worker" },
    });
    expect(sessionListeners.size).toBe(0);

    // Follow also wakes cleanly when a dispatching resume fails back to idle
    sessionState = "idle";
    const { receipt: failReceipt } = store.reserve({
      requestId: "resume-follow-test-2",
      kind: "resumeSession",
      projectId: "p1",
      sessionId: "s1",
      creator: {
        serverId: "A",
        sessionId: "parent",
        launchId: "launch-1",
        principal: { kind: "superuser" },
      },
      destinationServerId: "A",
      payload: { prompt: "Continue again" },
    });
    const launchingAgain = (await core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { waitMs: "4000" },
    })) as { cursor: string; changed: boolean; session: ApiSession | null };
    expect(launchingAgain.session?.state).toBe("launching");

    const waitingFailed = core.read("followSession", SUPERUSER, {
      serverId: "A",
      sessionId: "s1",
      query: { after: launchingAgain.cursor, waitMs: "4000" },
    });
    await vi.advanceTimersByTimeAsync(10);
    store.update(failReceipt.id, {
      state: "failed",
      failure: { code: "router_unavailable", message: "Unavailable" },
    });
    expect(await waitingFailed).toMatchObject({
      changed: true,
      session: { id: "s1", state: "idle", title: "Existing worker" },
    });
    expect(sessionListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    database.close();
  });

  it("rejects invalid cursors and enforces peer session grant dependency", async () => {
    const f = sessionFollowFixture();
    const bad = await f.app.request(`${followPath}?after=c1.${"a".repeat(64)}`);
    expect(bad.status).toBe(400);

    expect(() => peerGrantOperations(["followSession"])).toThrow(
      /requires the session operation/,
    );
    expect(peerGrantOperations(["session", "followSession"])).toContain(
      "followSession",
    );
  });

  it("subscribes to EventBus and Process state events without registering a viewer, handles process replacement, and cleans up if bus subscribe throws", () => {
    const bus = new EventBus();
    const firstListeners = new Set<(event: ProcessEvent) => void>();
    const secondListeners = new Set<(event: ProcessEvent) => void>();
    const registerViewer = vi.fn();
    let currentProcess: Process | undefined;

    const makeFakeProcess = (listenerSet: Set<(event: ProcessEvent) => void>) =>
      ({
        subscribe: (listener: (event: ProcessEvent) => void) => {
          listenerSet.add(listener);
          return () => {
            listenerSet.delete(listener);
          };
        },
        registerViewer,
      }) as unknown as Process;

    const firstProcess = makeFakeProcess(firstListeners);
    const secondProcess = makeFakeProcess(secondListeners);

    // Setup-throw safety: if eventBus.subscribe throws, already-attached process listener is released
    currentProcess = firstProcess;
    const throwingSubscribe = createSessionStateSubscriber({
      supervisor: {
        getProcessForSession: (id) =>
          id === "s1" ? currentProcess : undefined,
      },
      eventBus: {
        subscribe: () => {
          throw new Error("bus unavailable");
        },
      },
    });
    expect(() => throwingSubscribe("s1", () => {})).toThrow("bus unavailable");
    expect(firstListeners.size).toBe(0);

    currentProcess = undefined;
    const subscribe = createSessionStateSubscriber({
      eventBus: bus,
      supervisor: {
        getProcessForSession: (id) =>
          id === "s1" ? currentProcess : undefined,
      },
    });

    const changes = vi.fn();
    const unsubscribe = subscribe("s1", changes);

    // Process starts after subscription begins -> session-status-changed attaches it
    currentProcess = firstProcess;
    bus.emit({
      type: "session-status-changed",
      sessionId: "s1",
      projectId: "p1" as UrlProjectId,
      ownership: { owner: "self", processId: "proc-1" },
      timestamp: new Date().toISOString(),
    });
    expect(changes).toHaveBeenCalledTimes(1);
    expect(firstListeners.size).toBe(1);
    expect(registerViewer).not.toHaveBeenCalled();

    // Streaming/finalized messages do not trigger state follow wakeups
    for (const listener of firstListeners) {
      listener({ type: "message", message: { type: "assistant" } as never });
    }
    expect(changes).toHaveBeenCalledTimes(1);

    // Process state, deferred-queue (compacting), and liveness (background) DO wake
    for (const listener of firstListeners) {
      listener({
        type: "state-change",
        state: { type: "idle", since: new Date() },
      });
      listener({ type: "deferred-queue", queue: [] } as never);
      listener({ type: "liveness-update" });
    }
    expect(changes).toHaveBeenCalledTimes(4);

    // Process replacement after process-terminated detaches old process and attaches new one
    currentProcess = secondProcess;
    bus.emit({
      type: "process-terminated",
      sessionId: "s1",
      projectId: "p1" as UrlProjectId,
      processId: "proc-1",
      provider: "claude",
      reason: "restarted",
      timestamp: new Date().toISOString(),
    });
    expect(changes).toHaveBeenCalledTimes(5);
    expect(firstListeners.size).toBe(0);
    expect(secondListeners.size).toBe(1);

    for (const listener of secondListeners) {
      listener({ type: "state-change", state: { type: "in-turn" } });
    }
    expect(changes).toHaveBeenCalledTimes(6);

    // Other sessions' bus events are ignored
    bus.emit({
      type: "process-state-changed",
      sessionId: "other-session",
      projectId: "p1" as UrlProjectId,
      activity: "idle",
      timestamp: new Date().toISOString(),
    });
    expect(changes).toHaveBeenCalledTimes(6);

    // Teardown releases both bus and process listeners
    unsubscribe();
    expect(secondListeners.size).toBe(0);
    bus.emit({
      type: "process-state-changed",
      sessionId: "s1",
      projectId: "p1" as UrlProjectId,
      activity: "idle",
      timestamp: new Date().toISOString(),
    });
    expect(changes).toHaveBeenCalledTimes(6);
  });

  it.skipIf(process.platform === "win32")(
    "revokes an active Unix HTTP session follow and releases listeners immediately",
    async () => {
      const f = sessionFollowFixture();
      const runtime = await createAgentApiRuntime({
        serverId: "A",
        transport: "unix",
      });
      try {
        runtime.attachController(f.core());
        const lease = runtime.issue({
          principal: SUPERUSER,
          sessionId: () => "owner",
        });
        const request = (suffix: string) =>
          new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = get(
              new URL(followPath + suffix, runtime.baseUrl),
              {
                socketPath: runtime.socketPath,
                headers: {
                  Authorization: lease.environment.AGENT_YA_V0_AUTHORIZATION,
                },
              },
              (res) => {
                let body = "";
                res.on("data", (chunk) => (body += chunk));
                res.on("end", () => resolve({ status: res.statusCode!, body }));
              },
            );
            req.on("error", reject);
          });

        const initial = await request("");
        expect(initial.status).toBe(200);
        const cursor = JSON.parse(initial.body).cursor as string;

        const waiting = request(`?after=${cursor}&waitMs=4000`);
        // Wait briefly for subscription to register
        await vi.waitFor(() => expect(f.activeListeners()).toBe(1));
        lease.dispose();
        const revoked = await waiting;
        expect(revoked.status).toBe(503);
        expect(f.activeListeners()).toBe(0);
        expect((await request("")).status).toBe(401);
      } finally {
        await runtime.close();
      }
    },
  );
});
