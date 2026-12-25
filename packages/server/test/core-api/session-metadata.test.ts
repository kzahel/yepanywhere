import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  agentCatalogInput,
  agentCatalogRequest,
  parseAgentCatalogReply,
} from "../../src/agent-api/controller-protocol.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { createSessionRequest } from "../../src/core-api/command-contracts.js";
import type { ApiLaunchContext } from "../../src/core-api/contracts.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import { productionApiSources } from "../../src/core-api/production-sources.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi, CoreApiError } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { SessionMetadataRequests } from "../../src/core-api/session-metadata-requests.js";
import { getLogger } from "../../src/logging/logger.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import { EventBus, type BusEvent } from "../../src/watcher/EventBus.js";
import { apiCommand } from "../support/api-command-request.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) await dispose();
});
const catalogPath = "/v0/servers/self/sessions";
const workerPath = `${catalogPath}/worker`;
const path = `${workerPath}/metadata`;
const key = "metadata-first";
const project = toUrlProjectId("/work/project");

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "ya-v0-metadata-"));
  const metadata = createTestSessionMetadataService(directory);
  const receipts = new ApiReceiptStore(openTestDiscoveryDatabase(directory));
  let enabled = true;
  const commands = new SessionCommands(
    "local",
    receipts,
    {
      async start() {
        throw new Error("Metadata does not start sessions");
      },
      canSend: () => false,
      send() {
        throw new Error("Metadata does not send input");
      },
    },
    () => enabled,
  );
  cleanup.push(async () => {
    commands.close();
    await commands.idle();
    receipts.close();
    await metadata.flushPendingWrites();
    closeTestDiscoveryDatabases();
    await rm(directory, { recursive: true, force: true });
  });
  await metadata.initialize();
  const row: SessionCatalogRow = {
    sessionId: "worker",
    projectId: project,
    projectPath: "/work/project",
    projectIdentityKey: project,
    catalogFamily: "claude",
    storeKey: "fixture",
    sourceVersion: "fixture",
    updatedAt: "2026-12-15T00:00:00.000Z",
    title: "Native title",
    fidelity: "head",
    location: { kind: "provider", recordId: "worker" },
  };
  const items = [
    row,
    { ...row, sessionId: "other" },
    { ...row, sessionId: "launching" },
    { ...row, sessionId: "agy", catalogFamily: "antigravity" as const },
    {
      ...row,
      sessionId: "agy-untitled",
      catalogFamily: "antigravity" as const,
      title: undefined,
    },
  ];
  let complete = true;
  const eventBus = new EventBus();
  const events: BusEvent[] = [];
  eventBus.subscribe((event) => events.push(event));
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete,
        refreshing: !complete,
      }),
    },
    sessions: {
      readNativeRows: async (ids) =>
        items.filter((item) => ids.includes(item.sessionId)),
      read: async () => ({
        rows: items,
        catalog: {
          catalogEpoch: "fixture",
          catalogGeneration: 1,
          complete,
          refreshing: !complete,
        },
      }),
    },
    metadata,
    providers: () => [],
    eventBus,
    sessionState: (id) => (id === "launching" ? "launching" : "not-running"),
    hiddenProjects: async () => new Set(),
  });
  sources.commands = commands;
  const core = new CoreApi("local", sources);
  const app = new Hono<{
    Variables: { yaPrincipal: ApiPrincipal; yaApiLaunch: ApiLaunchContext };
  }>();
  let caller: ApiPrincipal = SUPERUSER;
  let launch: ApiLaunchContext | undefined;
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", caller);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route(
    "/v0",
    createV0Routes({
      async read(operation, principal, input) {
        if (
          !input?.launch ||
          !["sessions", "updateSessionMetadata"].includes(operation)
        )
          return core.read(operation, principal, input);
        const frame = agentCatalogRequest.parse({
          operation,
          input: agentCatalogInput(input),
        });
        const result = await core.read(frame.operation, principal, {
          ...frame.input,
          signal: input.signal,
        });
        const parsed = parseAgentCatalogReply(operation, frame.input, result);
        if (!parsed.success) throw parsed.error;
        return parsed.data;
      },
    }),
  );
  return {
    app,
    metadata,
    eventBus,
    events,
    sources,
    post: (patch: object, retryKey = key, route = path) =>
      app.request(route, {
        method: "POST",
        ...apiCommand({ ...patch, requestId: retryKey }),
      }),
    caller(next: ApiPrincipal) {
      caller = next;
    },
    launch(next?: ApiLaunchContext) {
      launch = next;
    },
    setEnabled(next: boolean) {
      enabled = next;
    },
    setComplete(next: boolean) {
      complete = next;
    },
  };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it("saves metadata, wakes followSession, and replays the original detail without applying the edit again", async () => {
  const f = await fixture();
  const follow = `${workerPath}/follow`;
  const initial = await (await f.app.request(follow)).json();
  const subscribed = Promise.withResolvers<void>();
  const subscribe = f.eventBus.subscribe.bind(f.eventBus);
  vi.spyOn(f.eventBus, "subscribe").mockImplementationOnce((handler) => {
    const dispose = subscribe(handler);
    subscribed.resolve();
    return dispose;
  });
  const waiting = f.app.request(`${follow}?after=${initial.cursor}`);
  await subscribed.promise;

  const patch = {
    labels: ["  TRIAGE ", "Review-1", "triage"],
    title: "  Custom    title ",
    inboxVisibility: "active-only",
  };
  const submit = await f.post(patch);
  expect(submit.status).toBe(202);
  const saved = await submit.json();
  expect(saved).toMatchObject({
    id: "worker",
    title: "Custom title",
    labels: ["triage", "review-1"],
    inboxVisibility: "active-only",
    state: "not-running",
    backingStore: { serverId: "local", kind: "provider" },
  });
  expect(f.metadata.getMetadata("worker")).toMatchObject({
    customTitle: "Custom title",
    labels: saved.labels,
  });
  expect(await (await waiting).json()).toMatchObject({
    changed: true,
    session: saved,
  });
  expect(f.eventBus.subscriberCount).toBe(1);
  expect(f.events).toEqual([
    expect.objectContaining({
      type: "session-metadata-changed",
      sessionId: "worker",
      title: saved.title,
      labels: saved.labels,
      inboxVisibility: saved.inboxVisibility,
    }),
  ]);

  const setAgain = await f.post(
    { inboxVisibility: "attention-only" },
    "metadata-second",
  );
  expect(await setAgain.json()).toMatchObject({
    title: saved.title,
    labels: saved.labels,
    inboxVisibility: "attention-only",
  });
  const clear = await f.post(
    { title: null, labels: [], inboxVisibility: "default" },
    "metadata-clear",
  );
  expect(clear.status).toBe(202);
  expect(await clear.json()).toEqual(initial.session);
  expect(f.metadata.getMetadata("worker")?.customTitle).toBeUndefined();
  expect(f.metadata.getMetadata("worker")?.labels).toBeUndefined();
  expect(f.metadata.getMetadata("worker")?.inboxVisibility).toBeUndefined();
  expect(f.events.at(-1)).toMatchObject({
    title: "",
    labels: null,
    inboxVisibility: null,
  });

  const replay = await f.post(patch);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(saved);
  expect(f.events).toHaveLength(3);
  expect(await (await f.app.request(workerPath)).json()).toEqual(
    initial.session,
  );
  await expectError(
    await f.post({ ...patch, title: saved.title }),
    409,
    "request_id_conflict",
  );
  await expectError(
    await f.post(patch, key, `${catalogPath}/other/metadata`),
    409,
    "request_id_conflict",
  );

  await f.post(patch, "metadata-setting-again");
  const clearWithNulls = await f.post(
    { title: " \t", labels: null, inboxVisibility: null },
    "metadata-nulls",
  );
  expect(await clearWithNulls.json()).toEqual(initial.session);
});

it("counts a title Antigravity generated as chosen, but not another harness's first prompt", async () => {
  const f = await fixture();
  const chosen = async (id: string) =>
    (await (await f.app.request(`${catalogPath}/${id}`)).json()).hasCustomTitle;
  expect(await chosen("agy")).toBe(true);
  expect(await chosen("agy-untitled")).toBe(false);
  expect(await chosen("worker")).toBe(false);
  await f.post({ title: "Mine" });
  expect(await chosen("worker")).toBe(true);
});

it("accepts only bounded strict patches and a valid retry header", async () => {
  const f = await fixture();
  for (const invalid of [
    {},
    { title: "", extra: true },
    { title: false },
    { title: "x".repeat(1001) },
    { labels: ["bad label"] },
    { labels: ["_label"] },
    { labels: Array(257).fill("same") },
    { labels: Array.from({ length: 17 }, (_, i) => `label-${i}`) },
    { inboxVisibility: "private" },
  ])
    await expectError(await f.post(invalid), 400, "invalid_request");
  for (const body of [
    "null",
    "[]",
    "{",
    '{"title":"valid","requestId":"body-id-123"}',
  ]) {
    await expectError(
      await f.app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body,
      }),
      400,
      "invalid_request",
    );
  }
  for (const invalidKey of ["", "bad", "bad key 1"]) {
    await expectError(
      await f.post({ title: "Test" }, invalidKey),
      400,
      "invalid_request",
    );
  }
  expect(f.events).toEqual([]);
  const labels = Array(256).fill("Same");
  const longestTitle = "x".repeat(1000);
  expect(
    await (await f.post({ labels, title: longestTitle })).json(),
  ).toMatchObject({
    labels: ["same"],
    title: longestTitle,
  });

  const creation = {
    projectId: project,
    provider: "claude",
    prompt: "Review",
    requestId: "metadata-create",
    labels,
  };
  expect(createSessionRequest.parse(creation).labels).toEqual(["same"]);
  expect(
    createSessionRequest.safeParse({ ...creation, labels: [...labels, "same"] })
      .success,
  ).toBe(false);
});

it("checks management authority again after resolving the target and distinguishes catalog misses", async () => {
  const f = await fixture();
  f.caller({
    kind: "limited",
    username: "reader",
    switched: false,
    locked: true,
    via: "direct",
    grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: [project] },
  });
  expect(await (await f.app.request(workerPath)).json()).toMatchObject({
    id: "worker",
  });
  await expectError(await f.post({ title: "Denied" }), 403, "forbidden");
  f.caller(SUPERUSER);
  const patch = { title: "Authorized" };
  f.setEnabled(false);
  await expectError(await f.post(patch), 403, "forbidden");
  f.setEnabled(true);
  const launch = { id: "caller", launchId: "launch-1" };
  f.launch(launch);
  await expectError(await f.post(patch), 403, "forbidden");
  f.launch({ ...launch, id: null, management: true });
  await expectError(await f.post(patch), 409, "identity_pending");
  f.launch();

  await expectError(
    await f.post(patch, key, `${catalogPath}/unknown/metadata`),
    404,
    "session_not_found",
  );
  f.setComplete(false);
  await expectError(
    await f.post(patch, key, `${catalogPath}/unknown/metadata`),
    503,
    "catalog_not_ready",
  );
  await expectError(
    await f.post(patch, key, `${catalogPath}/launching/metadata`),
    409,
    "session_not_ready",
  );

  const read = f.sources.session!;
  vi.spyOn(f.sources, "session").mockImplementationOnce(async (...args) => {
    const current = await read(...args);
    f.setEnabled(false);
    return current;
  });
  await expectError(await f.post(patch), 403, "forbidden");
  expect(f.events).toEqual([]);
  f.setEnabled(true);
  f.launch({ ...launch, management: true });
  expect((await f.post(patch)).status).toBe(202);
  f.launch();
  expect(
    (await f.post({ title: "Operator uses the same key independently" }))
      .status,
  ).toBe(202);
});

it("shares concurrent retries and recovers after a failed detail read without writing again", async () => {
  const f = await fixture();
  const read = f.sources.session!;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = f.sources.updateSessionMetadata!;
  const spy = vi
    .spyOn(f.sources, "updateSessionMetadata")
    .mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      await write(...args);
    });
  const patch = { labels: ["triage"] };
  const first = f.post(patch);
  await entered.promise;
  const retry = f.post(patch);
  try {
    await expectError(
      await f.post({ labels: null }),
      409,
      "request_id_conflict",
    );
  } finally {
    release.resolve();
  }
  const [original, retried] = await Promise.all([first, retry]);
  expect(original.status).toBe(202);
  expect(retried.status).toBe(202);
  expect(await retried.json()).toEqual(await original.json());
  expect(spy).toHaveBeenCalledTimes(1);

  vi.spyOn(f.sources, "session")
    .mockImplementationOnce(read)
    .mockRejectedValueOnce(
      new CoreApiError("catalog_not_ready", "Catalog read unavailable", 503),
    );
  await expectError(
    await f.post({ labels: null }, "metadata-recover"),
    503,
    "catalog_not_ready",
  );
  const recovered = await f.post({ labels: null }, "metadata-recover");
  expect(recovered.status).toBe(202);
  expect(await recovered.json()).not.toHaveProperty("labels");
  expect(spy).toHaveBeenCalledTimes(2);
  expect(f.events).toHaveLength(2);
});

it("releases a failed write's retry key and remembers the successful retry", async () => {
  const requests = new SessionMetadataRequests();
  const error = new Error("Transient metadata write failure");
  const writeMetadata = vi.fn(async () => {}).mockRejectedValueOnce(error);
  const detail = {
    id: "worker",
    projectId: project,
    title: "Worker",
    provider: "claude",
    updatedAt: "2026-12-15T00:00:00.000Z",
    state: "not-running",
  };
  const context = {
    caller: SUPERUSER,
    sessionId: detail.id,
    body: { requestId: key, title: detail.title },
    authorize() {},
    readSession: async () => detail,
    writeMetadata,
  };
  await expect(requests.update(context)).rejects.toBe(error);
  await expect(requests.update(context)).resolves.toEqual(detail);
  await expect(requests.update(context)).resolves.toEqual(detail);
  expect(writeMetadata).toHaveBeenCalledTimes(2);
});

it("returns and replays the saved update if metadata notification throws", async () => {
  const f = await fixture();
  const error = new Error("Metadata notification failed");
  const emit = vi.spyOn(f.eventBus, "emit").mockImplementationOnce(() => {
    throw error;
  });
  const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  const patch = { title: "Saved title" };
  const response = await f.post(patch);
  expect(response.status).toBe(202);
  const detail = await response.json();
  expect(detail).toMatchObject(patch);
  expect(f.metadata.getMetadata("worker")?.customTitle).toBe(patch.title);
  expect(warning).toHaveBeenCalledWith(
    { error, sessionId: "worker" },
    "Session metadata notification failed",
  );
  expect(await (await f.post(patch)).json()).toEqual(detail);
  expect(emit).toHaveBeenCalledTimes(1);
});

it("advertises the label filter and metadata contract and rejects label on other operations", async () => {
  const f = await fixture();
  const capabilities = await (
    await f.app.request("/v0/servers/self/capabilities")
  ).json();
  expect(capabilities).toMatchObject({
    revision: "2026-12-25.5",
    sessionLabelFilter: true,
    operations: expect.arrayContaining(["updateSessionMetadata"]),
  });
  const access = await (await f.app.request("/v0/servers/self/access")).json();
  expect(access.operations).toContain("updateSessionMetadata");
  f.setEnabled(false);
  const disabled = await (
    await f.app.request("/v0/servers/self/access")
  ).json();
  expect(disabled.operations).not.toContain("updateSessionMetadata");
  const list = await (
    await f.app.request("/v0/schema?operation=sessions")
  ).json();
  expect(
    list.paths["/v0/servers/{serverId}/sessions"].get.parameters,
  ).toContainEqual(
    expect.objectContaining({
      name: "label",
      in: "query",
      required: false,
      schema: expect.objectContaining({ type: "string" }),
    }),
  );
  const schema = await (
    await f.app.request("/v0/schema?operation=updateSessionMetadata")
  ).json();
  const post =
    schema.paths["/v0/servers/{serverId}/sessions/{sessionId}/metadata"].post;
  expect(post).toMatchObject({
    operationId: "updateSessionMetadata",
    parameters: expect.arrayContaining([
      expect.objectContaining({
        name: "Idempotency-Key",
        in: "header",
        required: true,
      }),
    ]),
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            additionalProperties: false,
            minProperties: 1,
            properties: {
              title: {
                anyOf: expect.arrayContaining([
                  expect.objectContaining({ maxLength: 1000 }),
                ]),
              },
              labels: {
                anyOf: expect.arrayContaining([
                  expect.objectContaining({ maxItems: 256 }),
                ]),
              },
              inboxVisibility: expect.any(Object),
            },
          },
        },
      },
    },
    responses: {
      "202": {
        content: {
          "application/json": {
            schema: {
              properties: {
                labels: expect.objectContaining({
                  description: expect.any(String),
                }),
                inboxVisibility: expect.objectContaining({
                  description: expect.any(String),
                }),
              },
            },
          },
        },
      },
    },
  });
  const help = await (
    await f.app.request("/v0/help?operation=updateSessionMetadata")
  ).text();
  expect(help).toContain("both updateSessionMetadata and session grants");
  expect(help).toContain("503 controller_unavailable");
  for (const operation of ["sessions", "capabilities"]) {
    const help = await (
      await f.app.request(`/v0/help?operation=${operation}`)
    ).text();
    expect(help).toContain("sessionLabelFilter === true");
  }

  for (const invalid of ["", "%20%20", "two+words", "_label", "a".repeat(33)])
    await expectError(
      await f.app.request(`${catalogPath}?label=${invalid}`),
      400,
      "invalid_request",
    );
  for (const other of [
    workerPath,
    "/v0/servers/self/projects",
    "/v0/servers/self/schedules",
    "/v0/schema",
  ])
    await expectError(
      await f.app.request(`${other}?label=triage`),
      400,
      "invalid_request",
    );
  f.launch({ id: "caller", launchId: "launch-1", management: true });
  const result = await f.app.request(`${catalogPath}?label=%20TRIAGE%20`);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ items: [], nextCursor: null });
});

it("lists the sessions under the calling boss and nobody else's", async () => {
  const f = await fixture();
  const roster = () => f.app.request(`${catalogPath}?boss=caller`);
  const supported = async () =>
    (await (await f.app.request("/v0/servers/self/capabilities")).json())
      .sessionBossFilter;
  expect(await supported()).toBe(false);
  f.sources.sessionsUnderBoss = (bossId) => {
    if (bossId === "boss") return ["worker", "gone"];
    throw new CoreApiError("forbidden", "Not a boss", 403);
  };
  expect(await supported()).toBe(true);
  await expectError(await roster(), 403, "forbidden");
  f.launch({ id: "other", launchId: "launch-1" });
  await expectError(await roster(), 403, "forbidden");
  // Reading needs no session commands.
  f.launch({ id: "boss", launchId: "launch-1" });
  const listed = await (await roster()).json();
  expect(listed).toMatchObject({ nextCursor: null });
  expect(listed.items).toHaveLength(1);
  expect(listed.items[0]).toMatchObject({ id: "worker", state: "not-running" });
  await expectError(
    await f.app.request(`${workerPath}?boss=caller`),
    400,
    "invalid_request",
  );
});

it("lets only a launched local session put a session under itself", async () => {
  const f = await fixture();
  const setBoss = vi.fn(async () => {});
  f.sources.setSessionBoss = setBoss;
  const send = (boss: unknown, requestId: string) =>
    f.post({ boss }, `boss-${requestId}`);
  expect((await send("other", "another")).status).toBe(400);
  expect((await send("caller", "operator")).status).toBe(403);
  f.launch({ id: "boss", launchId: "launch-1", management: true });
  expect((await send("caller", "adopt")).status).toBe(202);
  expect((await send(null, "release")).status).toBe(202);
  expect(setBoss.mock.calls).toEqual([
    ["worker", "boss", true],
    ["worker", "boss", false],
  ]);
  setBoss.mockRejectedValueOnce(
    new CoreApiError("session_boss_conflict", "Under another boss", 409),
  );
  expect((await send("caller", "refused")).status).toBe(409);
});
