import { EMPTY_LIMITED_USER_GRANTS } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPERUSER, type Principal } from "../../src/auth/principal.js";
import type {
  CreateSessionRequest,
  InputRequest,
} from "../../src/core-api/command-contracts.js";
import {
  operations,
  type ApiLaunchContext,
  type ApiSession,
} from "../../src/core-api/contracts.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import {
  SCHEDULES_GUARDRAIL,
  scheduleOperations,
} from "../../src/core-api/schedule-contracts.js";
import { CoreApi, type CoreApiSources } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { startScheduleRuntime } from "../../src/schedules/runtime.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";

const origin = Date.parse("2026-12-14T09:00:30Z");
const minute = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const project = { id: "p", name: "Project", path: "/fixture/p" };
const launchTarget = {
  kind: "new_session",
  projectId: "p",
  provider: "codex",
  prompt: "Summarize open pull requests",
  routing: "direct",
} as const;
const everyFive = {
  kind: "cron",
  expression: "*/5 * * * *",
  timezone: "UTC",
} as const;
const recurring = {
  name: "PR summary",
  reason: "User asked: summarize open PRs every five minutes",
  when: everyFive,
  target: launchTarget,
};
const reminder = (at: number, sessionId = "worker") => ({
  name: "Reminder",
  reason: "User asked: remind me to draft the release notes",
  when: { kind: "once", at: iso(at) },
  target: { kind: "existing_session", sessionId, prompt: "Draft notes now" },
});
const busyProcess = {
  isTerminated: false,
  provider: "codex",
  state: { type: "in-turn" },
  getDeferredQueueSummary: () => [],
  isRetainingProviderWork: () => false,
};

const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: origin });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

function fixture(shared?: SqliteDatabase, launchMode?: "queued" | "held") {
  const database = shared ?? openSqliteOrThrow(":memory:");
  if (!shared) migrateDiscoveryDatabase(database);
  const receipts = new ApiReceiptStore(database);
  const settings: Record<string, boolean> = {
    agentApiManagementEnabled: true,
    agentApiSchedulingEnabled: true,
  };
  const sessions: ApiSession[] = [
    ["worker", "p"],
    ["private", "q"],
  ].map(([id, projectId]) => ({
    id: id!,
    projectId: projectId!,
    provider: "codex",
    title: id!,
    updatedAt: "",
    state: "idle",
  }));
  const busy = new Set<string>();
  const stopped = new Set<string>();
  const starts: CreateSessionRequest[] = [];
  const launchEntered = Promise.withResolvers<void>();
  let bindLaunch: (() => void) | undefined;
  const sends: { sessionId: string; request: InputRequest }[] = [];
  const commands = new SessionCommands(
    "A",
    receipts,
    {
      async start(
        _project,
        request,
        _receipt,
        settled,
        _failed,
        consumed,
        _allocated,
        authorize,
      ) {
        starts.push(request);
        const id = `created-${starts.length}`;
        const admit = () => {
          sessions.push({ ...sessions[0]!, id });
          consumed?.();
        };
        const held = Promise.withResolvers<void>();
        bindLaunch = () => {
          if (launchMode === "queued") {
            admit();
            settled(id);
          } else held.resolve();
        };
        launchEntered.resolve();
        if (launchMode === "queued") return { queueId: "test-queue" };
        if (launchMode === "held") {
          await held.promise;
          await authorize?.();
        }
        admit();
        return { sessionId: id };
      },
      canSend: (id) => sessions.some((s) => s.id === id) && !stopped.has(id),
      send(sessionId, request, _receipt, consumed) {
        sends.push({ sessionId, request });
        consumed();
        return { accepted: true };
      },
    },
    () => settings.agentApiManagementEnabled === true,
  );
  const sources: CoreApiSources = {
    commands,
    projects: async () => ({ items: [project, { ...project, id: "q" }] }),
    sessions: async () => ({ items: sessions }),
    providers: async () => [
      {
        id: "codex",
        name: "Codex",
        supportsSteering: true,
        supportsPermissionMode: true,
      },
    ],
  };
  const core = new CoreApi("A", sources);
  const lifetime = new AbortController();
  const runtime = startScheduleRuntime({
    database,
    core,
    sources,
    supervisor: {
      getProcessForSession: (id: string) =>
        busy.has(id) ? busyProcess : undefined,
    } as never,
    settings: { getSetting: (key: string) => settings[key] } as never,
    lifetime: lifetime.signal,
  });
  let caller: Principal = SUPERUSER;
  let launch: ApiLaunchContext | undefined;
  const app = new Hono<{
    Variables: { yaPrincipal: Principal; yaApiLaunch: ApiLaunchContext };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", caller);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route("/v0", createV0Routes(core));
  let stoppedRuntime = false;
  const stop = async () => {
    if (stoppedRuntime) return;
    stoppedRuntime = true;
    lifetime.abort();
    commands.close();
    await runtime?.waitForClose();
    bindLaunch?.();
    await commands.idle();
    receipts.close();
  };
  cleanups.push(async () => {
    await stop();
    if (!shared) database.close();
  });
  let keys = 0;
  const post = (path: string, body: unknown = {}, key = `key-${++keys}-0000`) =>
    app.request(`/v0/servers/self${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
  const get = (path: string) => app.request(`/v0/servers/self${path}`);
  const json = async (response: Response | Promise<Response>) =>
    (await response).json();
  return {
    database,
    settings,
    sessions,
    sources,
    busy,
    stopped,
    starts,
    launchEntered: launchEntered.promise,
    bindLaunch: () => bindLaunch!(),
    sends,
    commands,
    stop,
    post,
    get,
    json,
    as(principal: Principal, context?: ApiLaunchContext) {
      caller = principal;
      launch = context;
    },
  };
}

async function settle() {
  for (let index = 0; index < 10; index++) await vi.advanceTimersByTimeAsync(0);
}

describe("v0 schedule routes", () => {
  it("creates, lists, edits, pauses, resumes, runs and deletes over HTTP", async () => {
    const f = fixture();
    const created = await f.post("/schedules", recurring);
    expect(created.status).toBe(202);
    const { schedule, lastRun } = await created.json();
    expect(lastRun).toBeNull();
    expect(schedule).toMatchObject({
      name: "PR summary",
      state: "active",
      projectId: "p",
      createdBySessionId: null,
      nextRunAt: "2026-12-14T09:05:00.000Z",
      revision: 1,
    });
    // Lists order by createdAt; ties fall back to the random id.
    await vi.advanceTimersByTimeAsync(1_000);
    const reminded = await f.json(
      f.post("/schedules", {
        ...reminder(origin + 10 * minute),
        enabled: false,
      }),
    );
    // An existing_session schedule takes the session's own project.
    expect(reminded.schedule).toMatchObject({
      state: "paused",
      projectId: "p",
      nextRunAt: null,
    });

    const firstPage = await f.json(f.get("/schedules?limit=1"));
    expect(firstPage.items.map((s: { id: string }) => s.id)).toEqual([
      reminded.schedule.id,
    ]);
    expect(firstPage.nextCursor).toBe("1");
    const secondPage = await f.json(f.get("/schedules?limit=1&cursor=1"));
    expect(secondPage.items[0].id).toBe(schedule.id);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      (await f.json(f.get("/schedules?state=paused"))).items.map(
        (s: { id: string }) => s.id,
      ),
    ).toEqual([reminded.schedule.id]);
    expect((await f.json(f.get("/schedules?projectId=q"))).items).toEqual([]);
    expect((await f.get("/schedules?state=deleted")).status).toBe(400);
    expect((await f.get("/schedules?sessionId=worker")).status).toBe(400);

    const updated = await f.json(
      f.post(`/schedules/${schedule.id}/update`, {
        name: "Hourly PR summary",
        when: { ...everyFive, expression: "0 * * * *" },
      }),
    );
    expect(updated.schedule).toMatchObject({
      name: "Hourly PR summary",
      nextRunAt: "2026-12-14T10:00:00.000Z",
      revision: 2,
    });
    const tooFast = await f.post(`/schedules/${schedule.id}/update`, {
      when: { ...everyFive, expression: "*/4 * * * *" },
    });
    expect(tooFast.status).toBe(400);
    expect((await tooFast.json()).error.message).toMatch(/5 minutes/);

    const paused = await f.json(f.post(`/schedules/${schedule.id}/pause`));
    expect(paused.schedule).toMatchObject({ state: "paused", nextRunAt: null });
    const resumed = await f.json(f.post(`/schedules/${schedule.id}/resume`));
    expect(resumed.schedule).toMatchObject({
      state: "active",
      nextRunAt: "2026-12-14T10:00:00.000Z",
    });

    const ran = await f.post(`/schedules/${schedule.id}/run`);
    expect(ran.status).toBe(202);
    const { run } = await ran.json();
    expect(run).toMatchObject({
      trigger: "manual",
      status: "dispatched",
      targetSessionId: "created-1",
      scheduleRevision: 4,
    });
    expect(run.receiptId).toEqual(expect.any(String));
    // Scheduled launches are unmistakable in session lists.
    expect(f.starts[0]).toMatchObject({
      apiClient: "schedule",
      requestId: `schedule-run-${run.id}`,
      prompt: launchTarget.prompt,
    });
    const runs = await f.json(f.get(`/schedules/${schedule.id}/runs`));
    expect(runs.items.map((r: { id: string }) => r.id)).toEqual([run.id]);
    const detail = await f.json(f.get(`/schedules/${schedule.id}`));
    expect(detail.lastRun.id).toBe(run.id);
    expect(detail.schedule.lastRunStatus).toBe("dispatched");

    const deleted = await f.post(`/schedules/${schedule.id}/delete`);
    expect(await deleted.json()).toEqual({ id: schedule.id, deleted: true });
    const missing = await f.get(`/schedules/${schedule.id}`);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe("schedule_not_found");
  });

  it("keeps large schedule pages within the wire budget without losing items", async () => {
    const f = fixture();
    const ids = [];
    for (let index = 0; index < 12; index++) {
      const created = await f.json(
        f.post("/schedules", {
          ...recurring,
          target: { ...launchTarget, prompt: "é".repeat(100_000) },
        }),
      );
      ids.push(created.schedule.id);
    }
    const listed = [];
    let query = "";
    do {
      const body = await (await f.get(`/schedules${query}`)).text();
      expect(Buffer.byteLength(body)).toBeLessThan(1024 * 1024);
      const page = JSON.parse(body);
      listed.push(...page.items.map(({ id }: { id: string }) => id));
      query = page.nextCursor ? `?cursor=${page.nextCursor}` : "";
    } while (query);
    expect(listed.sort()).toEqual(ids.sort());
  });

  it("refuses unknown projects, sessions and providers before storing anything", async () => {
    const f = fixture();
    const unknownProject = await f.post("/schedules", {
      ...recurring,
      target: { ...launchTarget, projectId: "nope" },
    });
    expect(unknownProject.status).toBe(404);
    expect(
      (await f.post("/schedules", reminder(origin + minute, "ghost"))).status,
    ).toBe(404);
    expect(
      (
        await f.post("/schedules", {
          ...reminder(origin - minute),
        })
      ).status,
    ).toBe(400);
    expect((await f.json(f.get("/schedules"))).items).toEqual([]);
  });

  it("returns the same schedule for a repeated key and 409 for a different body", async () => {
    const f = fixture();
    const [first, again] = await Promise.all([
      f.json(f.post("/schedules", recurring, "same-key-01")),
      f.json(f.post("/schedules", recurring, "same-key-01")),
    ]);
    expect(again).toEqual(first);
    expect(
      (
        await f.post(
          "/schedules",
          { ...recurring, enabled: false },
          "same-key-01",
        )
      ).status,
    ).toBe(409);
    const conflict = await f.post(
      "/schedules",
      { ...recurring, name: "Other" },
      "same-key-01",
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe("request_id_conflict");
    const runA = await f.json(
      f.post(`/schedules/${first.schedule.id}/run`, {}, "run-key-0001"),
    );
    const runB = await f.json(
      f.post(`/schedules/${first.schedule.id}/run`, {}, "run-key-0001"),
    );
    expect(runB.run.id).toBe(runA.run.id);
    expect(f.starts).toHaveLength(1);
    expect((await f.json(f.get("/schedules"))).items).toHaveLength(1);
  });
});

describe("schedule firing", () => {
  it("keeps queued launches in the overlap check before and after session binding", async () => {
    const f = fixture(undefined, "queued");
    const { schedule } = await f.json(f.post("/schedules", recurring));
    const path = `/schedules/${schedule.id}`;
    const { run } = await f.json(f.post(`${path}/run`));
    expect(run).toMatchObject({ status: "dispatched", targetSessionId: null });
    expect(run.receiptId).toEqual(expect.any(String));
    expect((await f.json(f.post(`${path}/run`))).run.status).toBe(
      "skipped_overlap",
    );
    f.bindLaunch();
    f.busy.add("created-1");
    const history = await f.json(f.get(`${path}/runs`));
    expect(
      history.items.find((item: { id: string }) => item.id === run.id),
    ).toMatchObject({ targetSessionId: "created-1" });
    expect((await f.json(f.post(`${path}/run`))).run.status).toBe(
      "skipped_overlap",
    );
    expect(f.starts).toHaveLength(1);
    f.busy.delete("created-1");
    expect((await f.json(f.post(`${path}/run`))).run.status).toBe("dispatched");
    expect(f.starts).toHaveLength(2);
  });

  it("settles a launch observation before closing the schedule store", async () => {
    const f = fixture(undefined, "held");
    const { schedule } = await f.json(f.post("/schedules", recurring));
    const running = f.post(`/schedules/${schedule.id}/run`);
    await f.launchEntered;
    await settle();
    await f.stop();
    expect((await f.json(running)).run).toMatchObject({
      status: "dispatched",
      receiptId: expect.any(String),
      finishedAt: expect.any(String),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses deferred input after its session changes project", async () => {
    const f = fixture();
    const { schedule } = await f.json(
      f.post("/schedules", reminder(origin + minute)),
    );
    f.sessions.find((session) => session.id === "worker")!.projectId = "q";
    const { run } = await f.json(f.post(`/schedules/${schedule.id}/run`));
    expect(run).toMatchObject({ status: "failed", errorCode: "forbidden" });
    expect(f.sends).toEqual([]);
  });

  it("fires a one-shot on time and completes it", async () => {
    const f = fixture();
    const { schedule } = await f.json(
      f.post("/schedules", reminder(origin + 2 * minute)),
    );
    await vi.advanceTimersByTimeAsync(2 * minute);
    await settle();
    expect(f.sends).toEqual([
      {
        sessionId: "worker",
        request: expect.objectContaining({
          type: "prompt",
          text: "Draft notes now",
          delivery: "deferred",
        }),
      },
    ]);
    const detail = await f.json(f.get(`/schedules/${schedule.id}`));
    expect(detail.schedule).toMatchObject({
      state: "completed",
      nextRunAt: null,
    });
    expect(detail.lastRun).toMatchObject({
      trigger: "scheduled",
      status: "dispatched",
      targetSessionId: "worker",
    });
    expect(f.sends[0]!.request.requestId).toBe(
      `schedule-run-${detail.lastRun.id}`,
    );
  });

  it("records a failed run when the existing session has no active owner", async () => {
    const f = fixture();
    f.stopped.add("worker");
    const { schedule } = await f.json(
      f.post("/schedules", reminder(origin + 10 * minute)),
    );
    const { run } = await f.json(f.post(`/schedules/${schedule.id}/run`));
    expect(run).toMatchObject({
      status: "failed",
      errorCode: "session_not_running",
    });
    expect(f.sends).toEqual([]);
  });

  it("never fires a one-shot more than 60s late across a restart or a resume", async () => {
    const first = fixture();
    const offline = await first.json(
      first.post("/schedules", reminder(origin + minute)),
    );
    const paused = await first.json(
      first.post("/schedules", {
        ...reminder(origin + 2 * minute),
        enabled: false,
      }),
    );
    await first.stop();
    vi.setSystemTime(origin + 4 * minute);
    const second = fixture(first.database);
    await settle();
    const missed = await second.json(
      second.get(`/schedules/${offline.schedule.id}`),
    );
    expect(missed.schedule).toMatchObject({ state: "completed" });
    expect(missed.lastRun).toMatchObject({
      status: "missed",
      errorCode: "missed_deadline",
    });
    // Resuming an already-missed one-shot completes it in the same call.
    const resumed = await second.json(
      second.post(`/schedules/${paused.schedule.id}/resume`),
    );
    expect(resumed.schedule).toMatchObject({
      state: "completed",
      nextRunAt: null,
      lastRunStatus: "missed",
    });
    expect(resumed.lastRun).toMatchObject({ status: "missed" });
    expect(
      (await second.post(`/schedules/${paused.schedule.id}/resume`)).status,
    ).toBe(409);
    expect(
      (await second.json(second.get(`/schedules/${paused.schedule.id}/runs`)))
        .items,
    ).toEqual([resumed.lastRun]);
    expect(second.sends).toEqual([]);
  });

  it("fires recurring ticks, skips overlap with a busy run and never backfills", async () => {
    const f = fixture();
    const { schedule } = await f.json(f.post("/schedules", recurring));
    await vi.advanceTimersByTimeAsync(4.5 * minute);
    await settle();
    expect(f.starts).toHaveLength(1);
    f.busy.add("created-1");
    await vi.advanceTimersByTimeAsync(5 * minute);
    await settle();
    expect(f.starts).toHaveLength(1);
    f.busy.delete("created-1");
    await vi.advanceTimersByTimeAsync(5 * minute);
    await settle();
    expect(f.starts).toHaveLength(2);
    const statuses = async () =>
      (await f.json(f.get(`/schedules/${schedule.id}/runs`))).items.map(
        (run: { status: string }) => run.status,
      );
    expect(await statuses()).toEqual([
      "dispatched",
      "skipped_overlap",
      "dispatched",
    ]);

    await f.post(`/schedules/${schedule.id}/pause`);
    await vi.advanceTimersByTimeAsync(30 * minute);
    const resumed = await f.json(f.post(`/schedules/${schedule.id}/resume`));
    expect(resumed.schedule.nextRunAt).toBe("2026-12-14T09:50:00.000Z");
    expect(await statuses()).toHaveLength(3);
    expect(f.starts).toHaveLength(2);
  });
});

describe("schedule authorization", () => {
  const limited: Principal = {
    kind: "limited",
    username: "alice",
    grants: EMPTY_LIMITED_USER_GRANTS,
    switched: false,
    locked: false,
    via: "direct",
  };
  const access = async (f: ReturnType<typeof fixture>) =>
    (await f.json(f.get("/access"))).operations as string[];

  it("requires management, the scheduling setting and an operator or managed launch", async () => {
    const f = fixture();
    expect(await access(f)).toContain("createSchedule");

    f.settings.agentApiSchedulingEnabled = false;
    expect((await f.get("/schedules")).status).toBe(403);
    expect((await f.post("/schedules", recurring)).status).toBe(403);
    expect(await access(f)).not.toContain("schedules");

    f.settings.agentApiSchedulingEnabled = true;
    f.settings.agentApiManagementEnabled = false;
    expect((await f.post("/schedules", recurring)).status).toBe(403);
    expect(await access(f)).not.toContain("createSchedule");

    f.settings.agentApiManagementEnabled = true;
    f.as(limited);
    expect((await f.get("/schedules")).status).toBe(403);
    expect(await access(f)).not.toContain("schedules");

    f.as(SUPERUSER, { id: "parent", launchId: "launch-1" });
    expect((await f.get("/schedules")).status).toBe(403);
    expect((await f.post("/schedules", recurring)).status).toBe(403);
    expect(await access(f)).not.toContain("createSchedule");

    f.as(SUPERUSER, { id: null, launchId: "launch-1", management: true });
    expect((await f.get("/schedules")).status).toBe(409);
    expect(await access(f)).not.toContain("schedules");

    f.as(SUPERUSER, { id: "parent", launchId: "launch-1", management: true });
    const created = await f.json(f.post("/schedules", recurring));
    expect(created.schedule.createdBySessionId).toBe("parent");
    expect(await access(f)).toContain("runSchedule");
  });

  it("rechecks scheduling before admitting a launch after catalog lookup", async () => {
    const f = fixture();
    const { schedule } = await f.json(f.post("/schedules", recurring));
    const catalog = f.sources.projects;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.sources.projects = async () => {
      entered.resolve();
      await release.promise;
      return catalog();
    };
    const running = f.post(`/schedules/${schedule.id}/run`);
    await entered.promise;
    f.settings.agentApiSchedulingEnabled = false;
    release.resolve();
    expect((await f.json(running)).run).toMatchObject({
      status: "failed",
      errorCode: "forbidden",
    });
    expect(f.starts).toEqual([]);
  });

  it("records a failed run instead of dispatching while scheduling is off", async () => {
    const f = fixture();
    const { schedule } = await f.json(f.post("/schedules", recurring));
    f.settings.agentApiSchedulingEnabled = false;
    await vi.advanceTimersByTimeAsync(5 * minute);
    await settle();
    f.settings.agentApiSchedulingEnabled = true;
    const runs = await f.json(f.get(`/schedules/${schedule.id}/runs`));
    expect(runs.items).toMatchObject([
      { status: "failed", errorCode: "forbidden" },
    ]);
    expect(f.starts).toEqual([]);
  });
});

it("documents all schedule operations and the guardrail in help and schema", async () => {
  const f = fixture();
  const help = await (await f.get("/help")).text();
  const schema = await f.json(f.get("/schema"));
  for (const operation of scheduleOperations) {
    expect(operations.some((item) => item.id === operation.id)).toBe(true);
    expect(help).toContain(`\`${operation.id}\``);
    const path = `/v0${operation.path.replace(/:([A-Za-z]+)/g, "{$1}")}`;
    const method = "method" in operation ? "post" : "get";
    expect(schema.paths[path][method].operationId).toBe(operation.id);
  }
  expect(help).toContain(SCHEDULES_GUARDRAIL);
  expect(
    schema.paths["/v0/servers/{serverId}/schedules"].get.parameters.map(
      (parameter: { name: string }) => parameter.name,
    ),
  ).toEqual(expect.arrayContaining(["projectId", "state", "limit", "cursor"]));
  const focused = await (await f.get("/help?operation=createSchedule")).text();
  expect(focused).toContain(SCHEDULES_GUARDRAIL);
  const capabilities = await f.json(f.get("/capabilities"));
  expect(capabilities.operations).toContain("scheduleRuns");
});
