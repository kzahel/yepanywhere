import { request as httpRequest } from "node:http";
import { EMPTY_LIMITED_USER_GRANTS } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { createAgentApiRuntime } from "../../src/agent-api/runtime.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { describeBackingStore } from "../../src/core-api/backing-store.js";
import type { InputRequest } from "../../src/core-api/command-contracts.js";
import {
  API_REVISION,
  type ApiLaunchContext,
  apiHelp,
  apiSchema,
  operations,
} from "../../src/core-api/contracts.js";
import type {
  ApiPrincipal,
  PeerPrincipal,
} from "../../src/core-api/peer-policy.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi, type CoreApiSources } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { createSessionStateSubscriber } from "../../src/core-api/session-follow.js";
import { waitOperations } from "../../src/core-api/session-wait-contracts.js";
import { startSessionWaits } from "../../src/core-api/session-wait-runtime.js";
import { ProjectScanner } from "../../src/projects/scanner.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { createInboxSnapshotReader } from "../../src/services/inbox-snapshot.js";
import { SessionCollectionGeneration } from "../../src/sessions/sessionCollectionGeneration.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { apiCommand } from "../support/api-command-request.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const limited: ApiPrincipal = {
  kind: "limited",
  username: "guest",
  switched: false,
  locked: true,
  via: "direct",
  grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: ["p"] },
};
const own: ApiLaunchContext = { id: "worker", launchId: "lease" };
const manager: ApiLaunchContext = { ...own, management: true };
const unbound: ApiLaunchContext = { id: null, launchId: "lease" };
const peer = (...operations: string[]): PeerPrincipal => ({
  kind: "peer",
  serverId: "P",
  credentialId: "credential",
  projects: ["p"],
  operations,
  sourceSessionId: null,
  sourceLaunchId: null,
  signal: new AbortController().signal,
  assertActive() {},
});
const job = { source: "agentctl", label: "g11 eval" };
const sessionPath = (id = "worker") => `/v0/servers/self/sessions/${id}`;
const waitsPath = (id?: string) => `${sessionPath(id)}/waits`;

function fixture() {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const receipts = new ApiReceiptStore(database);
  const bus = new EventBus();
  const lifetime = new AbortController();
  let enabled = true;
  let accept = true;
  const sends: InputRequest[] = [];
  const onError = vi.fn();
  const commands = new SessionCommands(
    "A",
    receipts,
    {
      async start() {
        throw new Error("Waits start nothing");
      },
      canSend: () => true,
      send(_id, request) {
        sends.push(request);
        return { accepted: accept };
      },
    },
    () => enabled,
    onError,
  );
  const sources: CoreApiSources = {
    commands,
    projects: async () => ({ items: [] }),
    providers: async () => [],
    sessions: async () => ({
      items: ["worker", "other"].map((id) => ({
        id,
        projectId: "p",
        provider: "codex",
        title: id,
        updatedAt: "",
        state: "idle",
      })),
    }),
    subscribeSession: createSessionStateSubscriber({ eventBus: bus }),
  };
  startSessionWaits({
    database,
    sources,
    eventBus: bus,
    lifetime: lifetime.signal,
  });
  cleanups.push(async () => {
    lifetime.abort();
    commands.close();
    await commands.idle();
    receipts.close();
    database.close();
  });
  const core = new CoreApi("A", sources);
  let caller: ApiPrincipal = SUPERUSER;
  let launch: ApiLaunchContext | undefined;
  const app = new Hono<{
    Variables: { yaPrincipal: ApiPrincipal; yaApiLaunch: ApiLaunchContext };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", caller);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route("/v0", createV0Routes(core));
  let keys = 0;
  return {
    app,
    bus,
    core,
    lifetime,
    sources,
    sends,
    onError,
    as(next: ApiPrincipal, nextLaunch?: ApiLaunchContext) {
      caller = next;
      launch = nextLaunch;
    },
    setEnabled(next: boolean) {
      enabled = next;
    },
    refuseInput() {
      accept = false;
    },
    async get(path: string) {
      const response = await app.request(path);
      return { status: response.status, body: await response.json() };
    },
    async post(path: string, body: object, requestId = `wait-key-${++keys}`) {
      const response = await app.request(path, {
        method: "POST",
        ...apiCommand({ ...body, requestId }),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}
/** An inbox reader whose rows are one active session and one parent. */
function stubInbox(f: ReturnType<typeof fixture>) {
  const scanner = new ProjectScanner();
  vi.spyOn(scanner, "listProjects").mockResolvedValue([]);
  const inbox = createInboxSnapshotReader({
    eventBus: f.bus,
    signal: f.lifetime.signal,
    scanner,
    readerFactory: () => {
      throw new Error("No provider reads");
    },
  });
  const row = (sessionId: string) => ({
    sessionId,
    projectId: "p",
    projectName: "Project",
    updatedAt: "",
  });
  vi.spyOn(inbox, "read").mockResolvedValue({
    needsAttention: [],
    active: [row("worker")],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
    parents: { other: row("other") },
  });
  f.sources.inbox = inbox;
}
const failure = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

it("registers, updates, lists and resolves a wait whose id holds separators", async () => {
  const f = fixture();
  const waitId = "rpc:hosts/b@7";
  const created = await f.post(waitsPath(), {
    ...job,
    waitId,
    expectedAt: "2020-01-01T00:00:00Z",
  });
  expect(created).toMatchObject({
    status: 202,
    body: { waitId, status: "pending", overdue: true },
  });
  const one = `${waitsPath()}/${encodeURIComponent(waitId)}`;
  expect(
    await f.post(`${one}/update`, { summary: "Nearly there" }),
  ).toMatchObject({ status: 202, body: { summary: "Nearly there", ...job } });
  const listed = await f.get(waitsPath());
  expect(listed).toMatchObject({
    status: 200,
    body: { items: [{ waitId }], nextCursor: null },
  });
  expect(
    operations
      .find((operation) => operation.id === "waits")!
      .response.safeParse(listed.body).success,
  ).toBe(true);
  expect(await f.post(`${one}/resolve`, {})).toMatchObject({
    status: 202,
    body: { status: "completed" },
  });
  expect((await f.get(waitsPath())).body.items).toEqual([]);
  expect((await f.get(`${waitsPath()}?status=all`)).body.items).toHaveLength(1);

  expect(await f.post(`${one}/resolve`, {})).toMatchObject(
    failure(409, "wait_already_resolved"),
  );
  expect(await f.post(waitsPath(), { ...job, waitId })).toMatchObject(
    failure(409, "wait_already_resolved"),
  );
  expect(
    await f.post(`${waitsPath()}/none/update`, { label: "x" }),
  ).toMatchObject(failure(404, "wait_not_found"));
  expect(await f.post(waitsPath("missing"), job)).toMatchObject(
    failure(404, "session_not_found"),
  );
});

it("lets a session keep its own waits without management, and nothing further", async () => {
  const f = fixture();
  const attempt = async (path: string) => {
    const created = await f.post(waitsPath(path), job);
    const read = await f.get(waitsPath(path));
    return [created, read].map(
      ({ status, body }) => body.error?.code ?? status,
    );
  };
  const access = async () =>
    (await f.get("/v0/servers/self/access")).body.operations.filter(
      (id: string) => /wait/i.test(id),
    );
  const all = waitOperations.map((operation) => operation.id);
  const denied = ["forbidden", "forbidden"];
  const pending = ["identity_pending", "identity_pending"];

  for (const enabled of [true, false]) {
    f.setEnabled(enabled);
    f.as(SUPERUSER, own);
    expect(await attempt("worker")).toEqual([202, 200]);
    expect(await attempt("other")).toEqual(denied);
    expect(await access()).toEqual(all);

    f.as(SUPERUSER, manager);
    expect(await attempt("worker")).toEqual([202, 200]);
    expect(await attempt("other")).toEqual(enabled ? [202, 200] : denied);

    f.as(SUPERUSER, unbound);
    expect(await attempt("worker")).toEqual(pending);
    expect(await access()).toEqual([]);

    f.as(SUPERUSER);
    expect(await attempt("other")).toEqual([enabled ? 202 : "forbidden", 200]);
    expect(await access()).toEqual(enabled ? all : ["waits"]);

    f.as(limited);
    expect(await attempt("worker")).toEqual(denied);
    expect(await access()).toEqual([]);
  }
  const { body: session } = await f.get(sessionPath());
  expect(session.id).toBe("worker");
  expect(session).not.toHaveProperty("pendingWaitCount");
  expect(session).not.toHaveProperty("pendingWaits");
});

it("replays a key for the identical request and refuses it for any other", async () => {
  const f = fixture();
  const key = "wait-retry-key";
  const first = await f.post(waitsPath(), job, key);
  expect(await f.post(waitsPath(), job, key)).toEqual(first);
  expect((await f.get(waitsPath())).body.items).toHaveLength(1);
  const one = `${waitsPath()}/${first.body.waitId}`;
  for (const [path, body] of [
    [waitsPath(), { ...job, label: "Other" }],
    [waitsPath("other"), job],
    [`${one}/resolve`, {}],
  ] as const)
    expect(await f.post(path, body, key)).toMatchObject(
      failure(409, "request_id_conflict"),
    );

  const resolveKey = "wait-resolve-key";
  const resolved = await f.post(`${one}/resolve`, {}, resolveKey);
  expect(resolved.body.status).toBe("completed");
  expect(await f.post(`${one}/resolve`, {}, resolveKey)).toEqual(resolved);
  // A refusal changed nothing, so its key is free again.
  const failed = "wait-failed-key";
  await f.post(`${one}/resolve`, {}, failed);
  expect((await f.post(waitsPath(), job, failed)).status).toBe(202);
  // The original key is forgotten only once 256 later ones are held.
  for (let i = 0; i < 256; i++)
    await f.post(waitsPath(), { ...job, waitId: "one" });
  expect((await f.post(waitsPath(), job, key)).body.waitId).not.toBe(
    first.body.waitId,
  );
  expect((await f.post(waitsPath(), job, "short")).status).toBe(400);
});

it.each<[string, object]>([
  ["an unknown field", { ...job, sessionId: "other" }],
  ["a missing source", { label: "x" }],
  ["a blank label", { ...job, label: "  " }],
  ["a malformed id", { ...job, waitId: "-job" }],
  ["an empty id", { ...job, waitId: "" }],
  ...["group/./job", "group/../job", "group//job", "group/", "group/.."].map(
    (waitId): [string, object] => [`the id ${waitId}`, { ...job, waitId }],
  ),
  ["a time without an offset", { ...job, expectedAt: "2026-12-28T12:00:00" }],
  ["a past expiry", { ...job, expiresAt: "2020-01-01T00:00:00Z" }],
  ["a non-positive pid", { ...job, liveness: { kind: "pid", pid: 0 } }],
  ["too many resources", { ...job, resources: Array(17).fill("gpu") }],
  ...[
    ["url", "javascript:alert(1)"],
    ["url", "/tmp/run.log"],
    ["file", "file:///etc/passwd"],
    ["log", " javascript:alert(1)"],
    ["log", "/tmp/run\0.log"],
  ].map(([kind, path]): [string, object] => [
    `${kind} inspect path ${JSON.stringify(path)}`,
    { ...job, inspect: [{ label: "x", kind, path }] },
  ]),
])("refuses %s", async (_name, body) => {
  const f = fixture();
  expect(await f.post(waitsPath(), body)).toMatchObject(
    failure(400, "invalid_request"),
  );
  expect((await f.get(waitsPath())).body.items).toEqual([]);
});

it("accepts file paths and web links to inspect, and validates list queries", async () => {
  const f = fixture();
  const inspect = [
    { label: "log", kind: "log", path: "/tmp/run.log" },
    { label: "windows", kind: "file", path: "C:\\runs\\out.json" },
    { label: "page", kind: "url", path: "https://ci.example/run?id=1" },
  ];
  expect((await f.post(waitsPath(), { ...job, inspect })).body.inspect).toEqual(
    inspect,
  );
  for (const query of ["status=done", "limit=0", "limit=101", "x=1"])
    expect((await f.get(`${waitsPath()}?${query}`)).status, query).toBe(400);
});

it("settles named waits when the input is admitted, and never blocks it", async () => {
  const f = fixture();
  for (const waitId of ["a", "b"])
    await f.post(waitsPath(), { ...job, waitId });
  await f.post(waitsPath("other"), { ...job, waitId: "a" });
  const inputs = `${sessionPath()}/inputs`;
  const prompt = { type: "prompt", text: "The job finished" };
  for (const resolvesWaitIds of [[], ["bad id"], Array(17).fill("a")])
    expect(await f.post(inputs, { ...prompt, resolvesWaitIds })).toMatchObject(
      failure(400, "invalid_request"),
    );
  const body = { ...prompt, resolvesWaitIds: ["a", "gone"] };
  const receipt = await f.post(inputs, body, "wake-input-key");
  expect(receipt).toMatchObject({ status: 202, body: { state: "accepted" } });
  const settled = async (id?: string) =>
    (await f.get(`${waitsPath(id)}?status=resolved`)).body.items;
  expect(await settled()).toMatchObject([
    {
      waitId: "a",
      status: "completed",
      resolvedByInputId: receipt.body.id,
    },
  ]);
  expect(await settled("other")).toEqual([]);
  expect((await f.post(inputs, body, "wake-input-key")).body.id).toBe(
    receipt.body.id,
  );
  expect(f.sends).toHaveLength(1);
  expect(
    await f.post(inputs, { ...body, resolvesWaitIds: ["b"] }, "wake-input-key"),
  ).toMatchObject(failure(409, "request_id_conflict"));

  // A wait that cannot be written leaves the delivered input accepted.
  vi.spyOn(f.sources.sessionWaits!, "resolveByInput").mockImplementationOnce(
    () => {
      throw new Error("disk full");
    },
  );
  expect(
    (await f.post(inputs, { ...prompt, resolvesWaitIds: ["b"] })).body.state,
  ).toBe("accepted");
  expect(f.onError).toHaveBeenCalledOnce();

  f.refuseInput();
  expect(
    (await f.post(inputs, { ...prompt, resolvesWaitIds: ["b"] })).body.state,
  ).toBe("failed");
  expect((await f.get(waitsPath())).body.items).toMatchObject([
    { waitId: "b" },
  ]);
});

it("counts pending waits on session reads and wakes session followers", async () => {
  const f = fixture();
  for (let i = 0; i < 9; i++)
    await f.post(waitsPath(), {
      ...job,
      waitId: `job-${i}`,
      expectedAt: new Date(Date.now() + (10 - i) * 60_000).toISOString(),
    });
  const { body: session } = await f.get(sessionPath());
  expect(session.pendingWaitCount).toBe(9);
  expect(session.pendingWaits.map((w: { waitId: string }) => w.waitId)).toEqual(
    [8, 7, 6, 5, 4, 3, 2, 1].map((i) => `job-${i}`),
  );
  const counts = async () =>
    Object.fromEntries(
      (await f.get("/v0/servers/self/sessions")).body.items.map(
        (item: { id: string; pendingWaitCount: number }) => [
          item.id,
          item.pendingWaitCount,
        ],
      ),
    );
  expect(await counts()).toEqual({ worker: 9, other: 0 });

  const follow = `${sessionPath()}/follow`;
  let { cursor } = (await f.get(follow)).body;
  for (const change of [
    () => f.post(waitsPath(), { ...job, waitId: "job-9" }),
    // Past the eight summaries, and a field that no summary shows.
    () =>
      f.post(`${waitsPath()}/job-9/update`, {
        resources: ["gpu0"],
      }),
    () => f.post(`${waitsPath()}/job-9/update`, { resources: ["gpu1"] }),
    () => f.post(`${waitsPath()}/job-8/update`, { label: "Renamed" }),
    () => f.post(`${waitsPath()}/job-8/resolve`, { status: "failed" }),
    () =>
      f.post(`${sessionPath()}/inputs`, {
        type: "prompt",
        text: "Done",
        resolvesWaitIds: ["job-7"],
      }),
  ]) {
    const before = f.bus.subscriberCount;
    const waiting = f.get(`${follow}?after=${cursor}&waitMs=4000`);
    await vi.waitFor(() =>
      expect(f.bus.subscriberCount).toBeGreaterThan(before),
    );
    await change();
    const { body } = await waiting;
    expect(body.changed).toBe(true);
    cursor = body.cursor;
  }
  expect(await counts()).toEqual({ worker: 8, other: 0 });
});

it("counts pending waits on inbox rows and wakes inbox followers", async () => {
  const f = fixture();
  stubInbox(f);
  const path = "/v0/servers/self/inbox";
  const { revision } = (await f.get(path)).body;
  const waiting = f.get(`${path}/follow?cursor=${revision}&waitMs=7000`);
  await f.post(waitsPath(), job);
  const { body } = await waiting;
  expect(body).toMatchObject({
    changed: true,
    inbox: {
      active: [{ sessionId: "worker", pendingWaitCount: 1 }],
      parents: { other: { pendingWaitCount: 0 } },
    },
  });
  expect(body.revision).toBeGreaterThan(revision);
});

it("advertises waits only while the server has them", async () => {
  const f = fixture();
  const capabilities = async () =>
    (await f.get("/v0/servers/self/capabilities")).body;
  const ids = waitOperations.map((operation) => operation.id);
  expect(await capabilities()).toMatchObject({
    revision: API_REVISION,
    sessionWaits: true,
    operations: expect.arrayContaining(ids),
  });
  expect(
    apiSchema(false, "createWait").paths[
      "/v0/servers/{serverId}/sessions/{sessionId}/waits"
    ],
  ).toMatchObject({
    post: {
      requestBody: {
        content: {
          "application/json": {
            schema: {
              required: ["source", "label"],
              additionalProperties: false,
            },
          },
        },
      },
    },
  });
  expect(apiHelp("createInput")).toContain("resolvesWaitIds");
  expect(apiHelp(undefined, undefined, "control")).toContain("`createWait`");
  for (const id of ids) expect(apiHelp()).toContain(`\`${id}\``);

  f.lifetime.abort();
  const after = await capabilities();
  expect(after).not.toHaveProperty("sessionWaits");
  expect(after.operations).not.toContain("waits");
  expect(await f.get(waitsPath())).toMatchObject(
    failure(503, "controller_unavailable"),
  );
  expect((await f.get(sessionPath())).body).not.toHaveProperty(
    "pendingWaitCount",
  );
});

it("shows waits on every projection only to callers who may list them", async () => {
  const f = fixture();
  stubInbox(f);
  for (const id of ["worker", "other"]) await f.post(waitsPath(id), job);
  /** Session ids whose waits each projection shows this caller. */
  const shown = async () => {
    const detail = await Promise.all(
      ["worker", "other"].flatMap((id) => [
        f.get(sessionPath(id)).then(({ body }) => body),
        f
          .get(`${sessionPath(id)}/follow?waitMs=0`)
          .then(({ body }) => body.session),
      ]),
    );
    for (const session of detail)
      expect("pendingWaits" in session).toBe("pendingWaitCount" in session);
    const { items } = (await f.get("/v0/servers/self/sessions")).body;
    const inbox = (await f.get("/v0/servers/self/inbox")).body;
    const ids = (
      rows: { id?: string; sessionId?: string; pendingWaitCount?: number }[],
    ) =>
      rows
        .filter((row) => "pendingWaitCount" in row)
        .map((row) => row.id ?? row.sessionId ?? "");
    const read: string[] = [];
    for (const id of ["worker", "other"])
      if ((await f.get(waitsPath(id))).status === 200) read.push(id);
    return {
      read,
      detail: ids(detail),
      sessions: ids(items).sort((a, b) => b.localeCompare(a)),
      inbox: ids([...inbox.active, inbox.parents.other]),
    };
  };
  const seen = (...ids: string[]) => ({
    read: ids,
    detail: ids.flatMap((id) => [id, id]),
    sessions: ids,
    inbox: ids,
  });
  const reads = ["session", "sessions", "followSession", "inbox"];

  expect(await shown()).toEqual(seen("worker", "other"));
  f.as(peer(...reads));
  expect(await shown()).toEqual(seen());
  f.as(peer(...reads, "waits"));
  expect(await shown()).toEqual(seen("worker", "other"));
  f.as(SUPERUSER, own);
  expect(await shown()).toEqual(seen("worker"));
  f.as(SUPERUSER, unbound);
  expect(await shown()).toEqual(seen());
  f.as(SUPERUSER, manager);
  expect(await shown()).toEqual(seen("worker", "other"));
  f.setEnabled(false);
  expect(await shown()).toEqual(seen("worker"));
});

it("does not move a follow cursor for waits its caller may not read", async () => {
  const f = fixture();
  const follow = `${sessionPath()}/follow`;
  const reads = ["session", "followSession"];
  for (const [caller, changed] of [
    [peer(...reads), false],
    [peer(...reads, "waits"), true],
  ] as const) {
    f.as(caller);
    const { cursor } = (await f.get(follow)).body;
    f.as(SUPERUSER);
    await f.post(waitsPath(), job);
    f.as(caller);
    expect(
      (await f.get(`${follow}?after=${cursor}&waitMs=0`)).body,
    ).toMatchObject({ changed });
  }
});

it("knows a session's own launch by an earlier id of the session", async () => {
  const f = fixture();
  vi.spyOn(f.sources.commands!.store, "resolveId").mockImplementation((id) =>
    id === "native" ? "worker" : id,
  );
  f.as(SUPERUSER, { id: "native", launchId: "lease" });
  expect((await f.post(waitsPath(), job)).status).toBe(202);
  expect((await f.get(sessionPath())).body.pendingWaitCount).toBe(1);
  expect(await f.get(waitsPath("other"))).toMatchObject(
    failure(403, "forbidden"),
  );
});

it("authorizes the session a request resolves to, not only the one it names", async () => {
  const f = fixture();
  const { sessions } = f.sources;
  f.sources.session = async () => ({
    session: (await sessions()).items.find(({ id }) => id === "other")!,
    backingStore: describeBackingStore("codex"),
  });
  f.as(SUPERUSER, own);
  expect(await f.post(waitsPath("worker"), job)).toMatchObject(
    failure(403, "forbidden"),
  );
});

it("announces a changed wait without invalidating the session catalog", async () => {
  const f = fixture();
  const generation = new SessionCollectionGeneration(f.bus);
  cleanups.push(() => generation.dispose());
  const token = generation.clientToken;
  const events: string[] = [];
  cleanups.push(f.bus.subscribe((event) => events.push(event.type)));
  await f.post(waitsPath(), job);
  expect(events).toEqual(["session-waits-changed"]);
  expect(generation.clientToken).toBe(token);
});

it("takes ids holding slashes through the launch adapter, and no dot segments", async () => {
  const f = fixture();
  const runtime = await createAgentApiRuntime({ serverId: "A" });
  cleanups.push(() => runtime.close());
  runtime.attachController(f.core);
  const lease = runtime.issue({
    principal: SUPERUSER,
    sessionId: () => "worker",
  });
  let keys = 0;
  const post = (path: string, body: object) =>
    new Promise<{ status?: number; body: { status?: string } }>(
      (resolve, reject) => {
        const req = httpRequest(
          new URL(path, runtime.baseUrl),
          {
            socketPath: runtime.socketPath,
            method: "POST",
            headers: {
              Authorization: lease.environment.AGENT_YA_V0_AUTHORIZATION,
              "Content-Type": "application/json",
              "Idempotency-Key": `adapter-key-${++keys}`,
            },
          },
          (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
              text += chunk;
            });
            response.on("end", () =>
              resolve({ status: response.statusCode, body: JSON.parse(text) }),
            );
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(body));
      },
    );
  const one = (waitId: string) =>
    `${waitsPath()}/${encodeURIComponent(waitId)}`;
  await post(waitsPath(), { ...job, waitId: "group/job" });
  expect(
    await post(`${one("group/job")}/update`, { label: "Renamed" }),
  ).toMatchObject({ status: 202, body: { label: "Renamed" } });
  expect(await post(`${one("group/job")}/resolve`, {})).toMatchObject({
    status: 202,
    body: { status: "completed" },
  });
  for (const waitId of ["group/./job", "group/../job", "group//job", "-job"])
    for (const [verb, body] of [
      ["update", { label: "x" }],
      ["resolve", {}],
    ] as const) {
      const refused = failure(400, "invalid_request");
      expect(await post(`${one(waitId)}/${verb}`, body), waitId).toMatchObject(
        refused,
      );
      expect(
        await f.post(`${one(waitId)}/${verb}`, body),
        waitId,
      ).toMatchObject(refused);
    }
});

it("lets a peer keep a process only if it may also send it input", async () => {
  const f = fixture();
  const body = { ...job, keepAlive: true };
  f.as(peer("session", "createWait"));
  expect((await f.post(waitsPath(), job)).status).toBe(202);
  expect(await f.post(waitsPath(), body)).toMatchObject({ status: 403 });
  f.as(peer("session", "createWait", "createInput"));
  expect(await f.post(waitsPath(), body)).toMatchObject({
    status: 202,
    body: { keepAlive: true },
  });
});
