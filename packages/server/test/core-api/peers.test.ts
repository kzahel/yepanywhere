import { peerGrantOperations } from "../../src/peer-api/state.js";
import { ScheduleStore } from "../../src/schedules/store.js";
import { apiCommand } from "../support/api-command-request.js";
import { seedHistoricalOutboundAlias } from "../support/legacy-session-aliases.js";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import { CoreApi, type CoreApiSources } from "../../src/core-api/service.js";
import {
  operationIds,
  operations,
  type ApiLaunchContext,
  type ApiSession,
} from "../../src/core-api/contracts.js";
import {
  createConversationFollow,
  createConversationRead,
} from "../../src/core-api/conversation.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import { ConversationSubscriptions } from "../../src/conversation/conversation-subscriptions.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import {
  PeerDirectory,
  fixturePeerGrant,
} from "../../src/peer-api/directory.js";
import { createPeerReceiver } from "../../src/peer-api/http.js";
import { PeerApiRouter } from "../../src/peer-api/router.js";
import { PeerOutboundStore } from "../../src/peer-api/outbound-store.js";
import { HttpPeerTransport } from "../../src/peer-api/transport.js";
import { startScheduleRuntime } from "../../src/schedules/runtime.js";
import { startSessionWaits } from "../../src/core-api/session-wait-runtime.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const project = { id: "p", name: "Project", path: "/fixture/project" };
const body = {
  requestId: "peer-create-001",
  projectId: "p",
  provider: "codex",
  prompt: "Review the change",
  permissionMode: "default",
};
function fixture(id: string) {
  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const receipts = new ApiReceiptStore(database),
    outbound = new PeerOutboundStore(database);
  const sessions: ApiSession[] = ["parent", "private"].map((sid) => ({
    id: sid,
    projectId: sid === "private" ? "secret" : "p",
    title: sid,
    provider: "codex",
    state: "idle",
    updatedAt: "",
  }));
  let starts = 0,
    sends = 0,
    refusal: string | undefined,
    crash = false,
    held: Promise<void> | undefined;
  const subscriptions = new ConversationSubscriptions(async (sessionId) => ({
    close() {},
    async read() {
      return {
        sessionId,
        activity: "idle",
        pendingRequests: [],
        sourceCoverage: { complete: true, earlierOutsideScope: "no" },
        messages: [
          {
            type: "assistant",
            uuid: "answer",
            content: [{ type: "text", text: "Reviewed **the change**." }],
          },
        ],
      };
    },
  }));
  const commands = new SessionCommands(
    id,
    receipts,
    {
      async start(
        _project,
        _request,
        _receipt,
        _settled,
        _failed,
        consumed,
        allocated,
      ) {
        starts++;
        const sessionId = `created-${starts}`;
        // Native admission names the session before it starts or refuses it.
        if (refusal || held || crash) allocated?.(sessionId);
        if (crash) throw new Error("native start crashed");
        if (refusal) return { rejected: true, message: refusal };
        await held;
        sessions.push({ ...sessions[0]!, id: sessionId });
        consumed?.();
        return { sessionId };
      },
      canSend: (sid) => sessions.some((s) => s.id === sid),
      send(_id, _request, _receipt, consumed) {
        sends++;
        consumed();
        return { accepted: true };
      },
    },
    () => true,
  );
  const sources: CoreApiSources = {
    commands,
    projects: async () => ({ items: [project, { ...project, id: "secret" }] }),
    sessions: async () => ({ items: sessions }),
    providers: async () => [
      {
        id: "codex",
        name: "Codex",
        supportsSteering: true,
        supportsPermissionMode: true,
      },
    ],
    conversation: createConversationRead(subscriptions),
    followConversation: createConversationFollow(subscriptions, id),
  };
  const core = new CoreApi(id, sources),
    directory = new PeerDirectory();
  const receiver = createPeerReceiver(core, directory);
  const router = new PeerApiRouter(
    core,
    outbound,
    [],
    (sid) => receipts.resolveId(sid),
    () => ({ enabled: true }),
  );
  let launch: ApiLaunchContext | undefined;
  const app = new Hono<{
    Variables: {
      yaPrincipal: typeof SUPERUSER;
      yaApiLaunch: ApiLaunchContext;
      yaApiOwnerAuthenticated: true;
    };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", SUPERUSER);
    c.set("yaApiOwnerAuthenticated", true);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route("/v0", createV0Routes(router));
  cleanups.push(async () => {
    router.close();
    directory.close();
    subscriptions.close();
    commands.close();
    await commands.idle();
    outbound.close();
    receipts.close();
    database.close();
  });
  return {
    id,
    app,
    core,
    database,
    receiver,
    router,
    directory,
    sources,
    commands,
    receipts,
    outbound,
    sessions,
    starts: () => starts,
    sends: () => sends,
    refuseStarts: (message: string) => {
      refusal = message;
    },
    crashStarts: () => {
      crash = true;
    },
    holdStarts: () => {
      let release!: () => void;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        held = undefined;
        release();
      };
    },
    launch: (value?: ApiLaunchContext) => {
      launch = value;
    },
  };
}
type Fixture = ReturnType<typeof fixture>;
function connect(
  a: Fixture,
  b: Fixture,
  fetcher?: typeof fetch,
  origin = "http://127.0.0.1",
) {
  const token = randomBytes(32).toString("base64url");
  const grant = fixturePeerGrant(a.id, token, ["p"], [...operationIds]);
  b.directory.put(grant);
  const dispatch: typeof fetch = async (request, init) =>
    b.receiver.request(request, init);
  const transport = new HttpPeerTransport(
    b.id,
    origin,
    token,
    fetcher ?? dispatch,
    true,
  );
  a.router.put({
    serverId: b.id,
    operations: [...operationIds],
    transport,
    allowAgentSessions: true,
  });
  return { grant, token, transport, dispatch };
}
const post = (fixture: Fixture, path: string, payload: unknown = body) =>
  fixture.app.request(path, {
    method: "POST",
    ...apiCommand(payload),
  });
it("forwards v0 label filters and metadata edits within the target's operation and project grants", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant } = connect(a, b);
  const write = vi.fn(async (id, patch) => {
    const session = b.sessions.find((item) => item.id === id)!;
    if (patch.labels !== undefined) session.labels = patch.labels ?? undefined;
  });
  b.sources.updateSessionMetadata = write;
  b.sessions[1]!.labels = ["triage"];
  const catalog = "/v0/servers/B/sessions";
  const path = `${catalog}/parent/metadata`;
  const payload = { requestId: "metadata-peer-key", labels: ["TRIAGE"] };
  const list = async () => {
    const response = await a.app.request(
      `${catalog}?label=%20TRIAGE%20&limit=1`,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(() => peerGrantOperations(["updateSessionMetadata"])).toThrow(
    "requires the session operation",
  );
  expect(await list()).toEqual({ items: [], nextCursor: null });

  for (const missing of ["updateSessionMetadata", "session"]) {
    b.directory.put({
      ...grant,
      operations: grant.operations.filter((op) => op !== missing),
    });
    const access = await (await a.app.request("/v0/servers/B/access")).json();
    expect(access.operations).not.toContain("updateSessionMetadata");
    const denied = await post(a, path, payload);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "forbidden" } });
  }
  expect(write).not.toHaveBeenCalled();
  b.directory.put(grant);
  const hidden = await post(a, `${catalog}/private/metadata`, payload);
  expect(hidden.status).toBe(404);

  const saved = await post(a, path, payload);
  expect(saved.status).toBe(202);
  const detail = await saved.json();
  expect(detail).toMatchObject({ id: "parent", labels: ["triage"] });
  expect(await list()).toMatchObject({
    items: [{ id: "parent", labels: ["triage"] }],
    nextCursor: null,
  });
  expect(await (await post(a, path, payload)).json()).toEqual(detail);
  expect(write).toHaveBeenCalledTimes(1);

  a.launch({
    id: "worker",
    launchId: "source-lease",
    management: true,
    peerAccess: true,
  });
  expect((await post(a, path, { ...payload, labels: null })).status).toBe(202);
  expect(await list()).toEqual({ items: [], nextCursor: null });
  a.launch();
  b.directory.put({ ...grant, projects: [] });
  expect((await post(a, path, payload)).status).toBe(404);
  expect(write).toHaveBeenCalledTimes(2);
});

const peerHeaders = (
  token: string,
  context = { sessionId: "parent", launchId: "launch-A" },
) => ({
  Authorization: `Bearer ${token}`,
  "X-YA-Peer-Envelope": "2",
  "X-YA-Peer-Context": Buffer.from(JSON.stringify(context)).toString(
    "base64url",
  ),
});

it("creates, messages and follows across real v0 authentication, with separate directional authority and provenance", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  a.launch({
    id: "parent",
    launchId: "launch-A",
    management: true,
    peerAccess: true,
  });
  const listed = await (await a.app.request("/v0/servers")).json();
  expect(listed.items).toEqual([
    { id: "A", local: true },
    { id: "B", local: false },
  ]);
  expect((await b.app.request("/v0/servers/A/sessions")).status).toBe(404);
  const accepted = await post(a, "/v0/servers/B/sessions");
  expect(accepted.status).toBe(202);
  const first = await accepted.json();
  await b.commands.idle();
  const receipt = await (
    await a.app.request(`/v0/servers/B/receipts/${first.id}`)
  ).json();
  expect(receipt.creator).toMatchObject({
    serverId: "A",
    sessionId: "parent",
    principal: { kind: "peer" },
    authentication: { sessionAttribution: "source-attested" },
  });
  expect(receipt.destinationServerId).toBe("B");
  expect(receipt.sessionId).toBe("created-1");
  const message = await post(a, "/v0/servers/B/sessions/created-1/inputs", {
    requestId: "peer-message-001",
    type: "prompt",
    text: "Please explain",
  });
  expect(message.status).toBe(202);
  expect(b.sends()).toBe(1);
  const follow = await (
    await a.app.request(
      "/v0/servers/B/sessions/created-1/conversation/follow?waitMs=0",
    )
  ).json();
  expect(follow.conversation.messages[0].content[0].text).toContain("Reviewed");
  const outbound = (
    await (
      await a.app.request("/v0/servers/A/sessions/parent/relationships")
    ).json()
  ).outbound.items;
  expect(outbound).toHaveLength(2);
  expect(
    outbound.every(
      (r: { destinationServerId: string }) => r.destinationServerId === "B",
    ),
  ).toBe(true);
  a.launch({ id: "parent", launchId: "old-local-lease", management: true });
  expect(
    (
      await (
        await a.app.request("/v0/servers/A/sessions/parent/relationships")
      ).json()
    ).outbound,
  ).toBeUndefined();
  a.launch({
    id: "parent",
    launchId: "launch-A",
    management: true,
    peerAccess: true,
  });
  expect(
    (
      await (
        await b.app.request("/v0/servers/B/sessions/parent/relationships")
      ).json()
    ).initiated,
  ).toEqual([]);
  expect(b.receipts.get(first.id)?.creator.sessionId).toBe("parent");
  const forwarded = await a.app.request("/v0/servers/B/projects");
  expect(forwarded.headers.get("cache-control")).toBe("no-store");
  expect(
    (await forwarded.json()).items.map((p: { id: string }) => p.id),
  ).toEqual(["p"]);
  const refused = await a.app.request(
    "/v0/servers/B/sessions/private/conversation",
  );
  expect(refused.status).toBe(404);
  expect(refused.headers.get("cache-control")).toBe("no-store");
  expect(
    (
      await post(a, "/v0/servers/B/sessions", {
        ...body,
        requestId: "peer-private-001",
        projectId: "secret",
      })
    ).status,
  ).toBe(404);
});

it("does not widen local read or management leases, trust identity headers, or expose legacy routes", async () => {
  const a = fixture("A"),
    b = fixture("B"),
    c = fixture("C");
  const link = connect(a, b);
  connect(b, c);
  for (const management of [undefined, true] as const) {
    a.launch({ id: "parent", launchId: "old-lease", management });
    expect(
      (await (await a.app.request("/v0/servers")).json()).items,
    ).toHaveLength(1);
    expect((await post(a, "/v0/servers/B/sessions")).status).toBe(403);
  }
  expect(b.starts()).toBe(0);
  expect(
    (
      await b.receiver.request("/v0/servers/B/projects", {
        headers: { Authorization: "Bearer invalid", "X-YA-Server-ID": "A" },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await b.receiver.request("/api/sessions", {
        headers: peerHeaders(link.token),
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await b.receiver.request("/v0/servers/C/projects", {
        headers: peerHeaders(link.token),
      })
    ).status,
  ).toBe(404);
  expect((await b.receiver.request("/v0/me")).status).toBe(401);
  expect(
    (
      await b.receiver.request("/v0/servers/B/projects", {
        headers: { ...peerHeaders(link.token), Origin: "https://example.com" },
      })
    ).status,
  ).toBe(403);
});

it("persists uncertain intent before sending, recovers a lost response with one retry key and retains original attestation across source remaps", async () => {
  const a = fixture("A"),
    b = fixture("B");
  let lose = true;
  const link = connect(a, b, async (request, init) => {
    if (init?.method === "POST")
      expect(a.outbound.list("parent", 0, 10).items[0]?.state).toBe(
        "uncertain",
      );
    const response = await b.receiver.request(request, init);
    if (init?.method === "POST" && lose) {
      lose = false;
      throw new Error("response lost after acceptance");
    }
    return response;
  });
  a.launch({
    id: "parent",
    launchId: "original",
    management: true,
    peerAccess: true,
  });
  expect((await post(a, "/v0/servers/B/sessions")).status).toBe(503);
  await b.commands.idle();
  expect(a.outbound.list("parent", 0, 10).items[0]?.state).toBe("uncertain");
  // Connections activity shows the creation whose reply never arrived.
  expect(a.outbound.forPeer("B")).toMatchObject([
    { state: "uncertain", sessionId: null, sourceSessionId: "parent" },
  ]);
  seedHistoricalOutboundAlias(a.outbound, "parent", "canonical");
  a.launch({
    id: "canonical",
    launchId: "new-launch",
    management: true,
    peerAccess: true,
  });
  // Remove the diagnostic assertion that intentionally observed the old source id.
  a.router.put({
    serverId: "B",
    operations: [...operationIds],
    allowAgentSessions: true,
    transport: new HttpPeerTransport(
      "B",
      "http://127.0.0.1",
      link.token,
      link.dispatch,
      true,
    ),
  });
  const retried = await post(a, "/v0/servers/B/sessions");
  expect(retried.status).toBe(202);
  const receipt = await retried.json();
  expect(b.starts()).toBe(1);
  expect(receipt.creator.sessionId).toBe("parent");
  const records = a.outbound.list("canonical", 0, 10).items;
  expect(records).toHaveLength(1);
  expect(records[0]?.state).toBe("confirmed");
  expect(
    (
      await post(a, "/v0/servers/B/sessions", {
        ...body,
        prompt: "Different prompt",
      })
    ).status,
  ).toBe(409);
});

it("keeps same-project peer receipts private and rechecks grants on replay and pending observation", async () => {
  const a = fixture("A"),
    b = fixture("B"),
    c = fixture("C");
  const ab = connect(a, b),
    cb = connect(c, b);
  const created = await (await post(a, "/v0/servers/B/sessions")).json();
  await b.commands.idle();
  expect(
    (await c.app.request(`/v0/servers/B/receipts/${created.id}`)).status,
  ).toBe(404);
  expect(
    (
      await c.app.request(
        `/v0/servers/B/receipts/${created.id}/follow?waitMs=0`,
      )
    ).status,
  ).toBe(404);
  const relationships = await (
    await c.app.request("/v0/servers/B/sessions/created-1/relationships")
  ).json();
  expect(relationships.creation).toBeNull();
  b.directory.put({ ...ab.grant, projects: [] });
  expect((await post(a, "/v0/servers/B/sessions")).status).toBe(404);
  expect(
    (await a.app.request(`/v0/servers/B/receipts/${created.id}`)).status,
  ).toBe(404);
  expect(
    (
      await post(a, "/v0/servers/B/sessions/created-1/inputs", {
        requestId: "revoked-input-001",
        type: "prompt",
        text: "No",
      })
    ).status,
  ).toBe(404);
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let aborted = false;
  b.sources.followConversation = async (_id, _query, signal) => {
    entered();
    return new Promise((_resolve, reject) => {
      signal!.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(signal!.reason);
        },
        { once: true },
      );
    });
  };
  const pending = c.app.request(
    "/v0/servers/B/sessions/created-1/conversation/follow?waitMs=4000",
  );
  await waiting;
  b.directory.revoke(cb.grant.id);
  expect((await pending).status).toBe(401);
  expect(aborted).toBe(true);
  expect(b.starts()).toBe(1);
});

it("fences target revocation while a create waits on its catalog before durable admission", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant } = connect(a, b);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  b.sources.projects = async () => {
    enter();
    await held;
    return { items: [project] };
  };
  const pending = post(a, "/v0/servers/B/sessions");
  await entered;
  b.directory.revoke(grant.id);
  release();
  expect((await pending).status).toBe(401);
  expect(b.starts()).toBe(0);
});

it("lets a peer follow its creation while the target is still launching the named session", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  a.launch({
    id: "parent",
    launchId: "launching-create",
    management: true,
    peerAccess: true,
  });
  const release = b.holdStarts();
  const receipt = await (await post(a, "/v0/servers/B/sessions")).json();
  await vi.waitFor(() =>
    expect(b.receipts.get(receipt.id)?.sessionId).toBe("created-1"),
  );
  const launching = await a.app.request(
    `/v0/servers/B/receipts/${receipt.id}/follow?waitMs=0`,
  );
  expect(launching.status).toBe(200);
  expect((await launching.json()).receipt).toMatchObject({
    state: "dispatching",
    sessionId: "created-1",
  });
  release();
  await b.commands.idle();
  expect(
    await (await a.app.request(`/v0/servers/B/receipts/${receipt.id}`)).json(),
  ).toMatchObject({ state: "accepted", sessionId: "created-1" });
  // Once established, a session moved outside the grant hides its receipt.
  b.sessions.find((s) => s.id === "created-1")!.projectId = "secret";
  expect(
    (await a.app.request(`/v0/servers/B/receipts/${receipt.id}`)).status,
  ).toBe(404);
});
it("lets a peer read why the target refused its creation, though no session exists", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  a.launch({
    id: "parent",
    launchId: "refused-create",
    management: true,
    peerAccess: true,
  });
  b.refuseStarts("Router rejected the operation");
  const created = await post(a, "/v0/servers/B/sessions");
  expect(created.status).toBe(202);
  const receipt = await created.json();
  await b.commands.idle();
  const observed = await a.app.request(`/v0/servers/B/receipts/${receipt.id}`);
  expect(observed.status).toBe(200);
  expect(await observed.json()).toMatchObject({
    state: "failed",
    sessionId: "created-1",
    failure: {
      code: "admission_rejected",
      message: "Router rejected the operation",
    },
  });
  expect(
    (
      await a.app.request(
        `/v0/servers/B/receipts/${receipt.id}/follow?waitMs=0`,
      )
    ).status,
  ).toBe(200);
  // An identical retry resolves the same refused receipt without a new start.
  expect((await (await post(a, "/v0/servers/B/sessions")).json()).id).toBe(
    receipt.id,
  );
  expect(b.starts()).toBe(1);
  // Another peer still cannot read it.
  const c = fixture("C");
  connect(c, b);
  expect(
    (await c.app.request(`/v0/servers/B/receipts/${receipt.id}`)).status,
  ).toBe(404);
});
it("lets a peer read an uncertain creation whose named session exists in no project", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  a.launch({
    id: "parent",
    launchId: "uncertain-create",
    management: true,
    peerAccess: true,
  });
  b.crashStarts();
  const receipt = await (await post(a, "/v0/servers/B/sessions")).json();
  await b.commands.idle();
  const observed = await a.app.request(`/v0/servers/B/receipts/${receipt.id}`);
  expect(observed.status).toBe(200);
  expect(await observed.json()).toMatchObject({
    state: "uncertain",
    sessionId: "created-1",
    failure: { code: "launch_uncertain" },
  });
  // The launch may have got far enough to exist; then access is rechecked.
  b.sessions.push({ ...b.sessions[0]!, id: "created-1", projectId: "secret" });
  expect(
    (await a.app.request(`/v0/servers/B/receipts/${receipt.id}`)).status,
  ).toBe(404);
});
it("checks a receipt's current session project and outgoing revocation before releasing a result", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  a.launch({
    id: "parent",
    launchId: "source-revocation",
    management: true,
    peerAccess: true,
  });
  const first = await (await post(a, "/v0/servers/B/sessions")).json();
  await b.commands.idle();
  b.sessions.find((s) => s.id === "created-1")!.projectId = "secret";
  expect(
    (await a.app.request(`/v0/servers/B/receipts/${first.id}`)).status,
  ).toBe(404);
  expect((await post(a, "/v0/servers/B/sessions")).status).toBe(404);
  b.sessions.find((s) => s.id === "created-1")!.projectId = "p";
  const link = connect(a, b);
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  a.router.put({
    serverId: "B",
    operations: [...operationIds],
    allowAgentSessions: true,
    transport: {
      serverId: "B",
      async request(...args) {
        const result = await link.transport.request(...args);
        entered();
        await held;
        return result;
      },
    },
  });
  const pending = post(a, "/v0/servers/B/sessions", {
    ...body,
    requestId: "source-revoke-001",
  });
  await ready;
  seedHistoricalOutboundAlias(a.outbound, "parent", "canonical-parent");
  a.router.revoke("B");
  release();
  expect((await pending).status).toBe(403);
  await b.commands.idle();
  expect(b.starts()).toBe(2);
  // Revocation before the reply keeps source outcome uncertain; target work remains.
  expect(
    a.outbound
      .list("canonical-parent", 0, 10)
      .items.find((r) => r.requestId === "source-revoke-001")?.state,
  ).toBe("uncertain");
  expect(
    a.outbound
      .list("canonical-parent", 0, 10)
      .items.every(
        (r) =>
          r.sourceSessionId === "canonical-parent" &&
          r.attestedSessionId === "parent",
      ),
  ).toBe(true);
});

it("authorizes conflicting receipts before disclosing mismatch and accepts target-canonical message retries", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant, token } = connect(a, b);
  const created = await (await post(a, "/v0/servers/B/sessions")).json();
  await b.commands.idle();
  b.sessions.find((s) => s.id === "created-1")!.projectId = "secret";
  const direct = (path: string, payload: unknown) =>
    b.receiver.request(path, {
      method: "POST",
      headers: {
        ...apiCommand(payload).headers,
        Authorization: `Bearer ${token}`,
        "X-YA-Peer-Envelope": "2",
      },
      body: apiCommand(payload).body,
    });
  for (const message of [body.prompt, "Conflicting private request"])
    expect(
      (await direct("/v0/servers/B/sessions", { ...body, prompt: message }))
        .status,
    ).toBe(404);
  const input = {
    requestId: "canonical-input-001",
    type: "prompt",
    text: "Explain",
  };
  expect(
    (await post(a, "/v0/servers/B/sessions/parent/inputs", input)).status,
  ).toBe(202);
  const retry = await post(a, "/v0/servers/B/sessions/parent/inputs", input);
  expect(retry.status).toBe(202);
  expect(await retry.json()).toMatchObject({ sessionId: "parent" });
  expect(b.sends()).toBe(1);
  expect(b.receipts.get(created.id)?.creator.sessionId).toBeNull();
  b.directory.put({ ...grant, projects: [] });
  for (const message of [input.text, "Conflicting private input"])
    expect(
      (
        await direct("/v0/servers/B/sessions/parent/inputs", {
          ...input,
          text: message,
        })
      ).status,
    ).toBe(404);
});

it("releases all receiver slots on revocation of unfinished request bodies, even if stream cancellation stalls", async () => {
  const a = fixture("A"),
    b = fixture("B"),
    c = fixture("C");
  const ab = connect(a, b),
    cb = connect(c, b);
  const pending = Array.from({ length: 128 }, () => {
    const stream = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
    });
    return b.receiver.request(
      new Request("http://127.0.0.1/v0/servers/B/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ab.token}`,
          "X-YA-Peer-Envelope": "2",
          "Idempotency-Key": "blocked-body-001",
        },
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
  });
  expect(
    (
      await b.receiver.request("/v0/servers/B/projects", {
        headers: peerHeaders(cb.token),
      })
    ).status,
  ).toBe(503);
  b.directory.revoke(ab.grant.id);
  expect(
    (await Promise.all(pending)).every((response) => response.status === 401),
  ).toBe(true);
  expect(
    (
      await b.receiver.request("/v0/servers/B/projects", {
        headers: peerHeaders(cb.token),
      })
    ).status,
  ).toBe(200);
});

it("rejects wrong-target responses before credential release and blocks unprotected non-loopback transports", async () => {
  expect(
    () => new HttpPeerTransport("B", "http://192.0.2.1", "secret", fetch, true),
  ).toThrow();
  const a = fixture("A"),
    b = fixture("B");
  let leaked = false;
  connect(a, b, async (_request, init) => {
    leaked ||= Boolean(new Headers(init?.headers).get("Authorization"));
    return Response.json({ serverId: "C" });
  });
  expect((await post(a, "/v0/servers/B/sessions")).status).toBe(502);
  expect(leaked).toBe(false);
  expect(b.starts()).toBe(0);
});

it("repeats create/message/follow over two owned ephemeral loopback TCP listeners", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const target = serve({
    fetch: b.receiver.fetch,
    hostname: "127.0.0.1",
    port: 0,
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        if ("closeAllConnections" in target) target.closeAllConnections();
        target.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  await once(target, "listening");
  const targetAddress = target.address();
  if (!targetAddress || typeof targetAddress === "string")
    throw new Error("Missing TCP target");
  connect(a, b, fetch, `http://127.0.0.1:${targetAddress.port}`);
  const source = serve({ fetch: a.app.fetch, hostname: "127.0.0.1", port: 0 });
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        if ("closeAllConnections" in source) source.closeAllConnections();
        source.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  await once(source, "listening");
  const address = source.address();
  if (!address || typeof address === "string")
    throw new Error("Missing TCP source");
  const origin = `http://127.0.0.1:${address.port}`;
  const response = await fetch(`${origin}/v0/servers/B/sessions`, {
    method: "POST",
    ...apiCommand(body),
  });
  expect(response.status).toBe(202);
  await response.json();
  await b.commands.idle();
  const input = await fetch(
    `${origin}/v0/servers/B/sessions/created-1/inputs`,
    {
      method: "POST",
      ...apiCommand({
        requestId: "tcp-message-001",
        type: "prompt",
        text: "Explain",
      }),
    },
  );
  expect(input.status).toBe(202);
  await input.json();
  const following = await fetch(
    `${origin}/v0/servers/B/sessions/created-1/conversation/follow?waitMs=0`,
  );
  expect(following.status).toBe(200);
  expect(
    (await following.json()).conversation.messages[0].content[0].text,
  ).toContain("Reviewed");
});

it("resolves self at the access server for local commands and canonical receipts while peers remain explicit", async () => {
  const a = fixture("A"),
    b = fixture("B");
  connect(a, b);
  const self = await (await a.app.request("/v0/servers/self")).json();
  expect(self).toMatchObject({ id: "A", local: true });
  const response = await a.app.request("/v0/servers/self/sessions", {
    method: "POST",
    ...apiCommand(body),
  });
  expect(response.status).toBe(202);
  const receipt = await response.json();
  await a.commands.idle();
  const observed = await (
    await a.app.request(`/v0/servers/self/receipts/${receipt.id}`)
  ).json();
  expect(observed).toMatchObject({
    destinationServerId: "A",
    state: "accepted",
  });
  expect(a.starts()).toBe(1);
  expect(b.starts()).toBe(0);
  expect((await a.app.request("/v0/servers/typo/projects")).status).toBe(404);
});

it("forwards followSession across peers, wakes on remote state transitions, and aborts on grant revocation", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant } = connect(a, b);
  let state = "in-turn";
  const listeners = new Set<() => void>();
  b.sources.sessions = async () => ({
    items: [
      {
        id: "remote-s1",
        projectId: "p",
        provider: "codex",
        title: "Remote worker",
        updatedAt: "2026-12-14T08:00:00.000Z",
        state,
      },
    ],
  });
  b.sources.subscribeSession = (_sessionId, onChange) => {
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  };

  const initialRes = await a.app.request(
    "/v0/servers/B/sessions/remote-s1/follow?waitMs=0",
  );
  expect(initialRes.status).toBe(200);
  const initial = await initialRes.json();
  expect(initial).toMatchObject({
    changed: true,
    session: { id: "remote-s1", state: "in-turn" },
  });
  expect(initial.cursor).toMatch(/^s1\.[a-f0-9]{64}$/);

  // Wake on remote state transition
  const pendingWake = a.app.request(
    `/v0/servers/B/sessions/remote-s1/follow?after=${initial.cursor}&waitMs=4000`,
  );
  await vi.waitFor(() => expect(listeners.size).toBe(1));
  state = "idle";
  for (const listener of [...listeners]) listener();
  const wokenRes = await pendingWake;
  expect(wokenRes.status).toBe(200);
  const woken = await wokenRes.json();
  expect(woken).toMatchObject({
    changed: true,
    session: { id: "remote-s1", state: "idle" },
  });
  expect(listeners.size).toBe(0);

  // Revoking peer grant aborts an active remote session follow and cleans up listeners
  const pendingRevoke = a.app.request(
    `/v0/servers/B/sessions/remote-s1/follow?after=${woken.cursor}&waitMs=4000`,
  );
  await vi.waitFor(() => expect(listeners.size).toBe(1));
  b.directory.revoke(grant.id);
  expect((await pendingRevoke).status).toBe(401);
  expect(listeners.size).toBe(0);
});

it("forwards schedule operations to an authorized peer within its projects and fails closed otherwise", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant, transport } = connect(a, b);
  const lifetime = new AbortController();
  const runtime = startScheduleRuntime({
    database: b.database,
    core: b.core,
    sources: b.sources,
    supervisor: { getProcessForSession: () => undefined } as never,
    settings: {
      getSetting: (key: string) =>
        key === "agentApiManagementEnabled" ? true : undefined,
    } as never,
    lifetime: lifetime.signal,
  });
  cleanups.push(async () => {
    lifetime.abort();
    await runtime?.waitForClose();
  });
  const schedule = (projectId: string) => ({
    requestId: `schedule-${projectId}-01`,
    name: "Remote summary",
    reason: "User asked: summarize the remote project every morning",
    when: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    target: {
      kind: "new_session",
      projectId,
      provider: "codex",
      prompt: "Summarize",
      routing: "direct",
    },
  });
  const created = await post(a, "/v0/servers/B/schedules", schedule("p"));
  expect(created.status).toBe(202);
  const { schedule: remote } = await created.json();
  expect(remote).toMatchObject({ projectId: "p", createdBySessionId: null });
  expect(
    (await (await a.app.request("/v0/servers/B/access")).json()).operations,
  ).toContain("createSchedule");

  // The peer grant covers project p only.
  const hidden = await post(
    b,
    "/v0/servers/self/schedules",
    schedule("secret"),
  );
  const { schedule: secret } = await hidden.json();
  expect(
    (await post(a, "/v0/servers/B/schedules", schedule("secret"))).status,
  ).toBe(404);
  const legacy = new ScheduleStore(b.database);
  const unscoped = legacy.create({
    ...schedule("p"),
    target: {
      kind: "existing_session",
      sessionId: "worker",
      prompt: "Private",
    },
    when: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
  });
  legacy.close();
  const listed = await (await a.app.request("/v0/servers/B/schedules")).json();
  expect(listed.items.map((item: { id: string }) => item.id)).toEqual([
    remote.id,
  ]);
  expect(
    (await a.app.request(`/v0/servers/B/schedules/${secret.id}`)).status,
  ).toBe(404);

  for (const id of [secret.id, unscoped.id]) {
    for (const action of ["run", "delete", "pause"]) {
      const denied = await post(a, `/v0/servers/B/schedules/${id}/${action}`, {
        requestId: `deny-${action}-0001`,
      });
      expect(denied.status).toBe(404);
    }
    expect(
      (
        await post(a, `/v0/servers/B/schedules/${id}/update`, {
          requestId: "deny-update-0001",
          name: "Denied",
        })
      ).status,
    ).toBe(404);
  }
  const withPath = {
    ...schedule("p"),
    requestId: "schedule-path-01",
    target: {
      ...schedule("p").target,
      bootInstructions: { path: "/fixture/private.md" },
    },
  };
  expect((await post(a, "/v0/servers/B/schedules", withPath)).status).toBe(400);
  expect(
    (
      await post(a, `/v0/servers/B/schedules/${remote.id}/update`, {
        requestId: "update-path-01",
        target: withPath.target,
      })
    ).status,
  ).toBe(400);

  const ran = await post(a, `/v0/servers/B/schedules/${remote.id}/run`, {
    requestId: "schedule-run-0001",
  });
  expect(ran.status).toBe(202);
  expect((await ran.json()).run).toMatchObject({
    status: "dispatched",
    targetSessionId: "created-1",
  });
  expect(b.starts()).toBe(1);

  const remotePath = `/v0/servers/B/schedules/${remote.id}`;
  const localPath = `/v0/servers/self/schedules/${remote.id}`;
  expect(
    (
      await post(b, `${localPath}/update`, {
        requestId: "move-project-01",
        target: schedule("secret").target,
      })
    ).status,
  ).toBe(202);
  expect((await post(a, "/v0/servers/B/schedules", schedule("p"))).status).toBe(
    404,
  );
  expect(
    (await post(a, `${remotePath}/run`, { requestId: "schedule-run-0001" }))
      .status,
  ).toBe(404);

  expect(
    (await post(b, `${localPath}/run`, { requestId: "run-secret-01" })).status,
  ).toBe(202);
  expect(
    (
      await post(b, `${localPath}/update`, {
        requestId: "move-project-02",
        target: schedule("p").target,
      })
    ).status,
  ).toBe(202);
  const history = await (await a.app.request(`${remotePath}/runs`)).json();
  expect(history.items).toMatchObject([{ targetSessionId: "created-1" }]);
  const detail = await (await a.app.request(remotePath)).json();
  expect(detail.lastRun.targetSessionId).toBe("created-1");

  b.directory.put({
    ...grant,
    operations: grant.operations.filter((operation) => operation !== "session"),
  });
  expect((await post(a, "/v0/servers/B/schedules", schedule("p"))).status).toBe(
    403,
  );
  expect(
    (await (await a.app.request("/v0/servers/B/access")).json()).operations,
  ).not.toContain("createSchedule");
  const legacyOperations = grant.operations.filter(
    (operation) =>
      !/schedule|wait/i.test(operation) &&
      operation !== "inbox" &&
      operation !== "followInbox" &&
      operation !== "updateSessionMetadata" &&
      operation !== "providerUsage" &&
      operation !== "searchSessions" &&
      operation !== "sessionScope",
  );
  expect(legacyOperations.length).toBeLessThanOrEqual(32);
  b.directory.put({ ...grant, operations: legacyOperations });
  a.router.put({ serverId: b.id, operations: legacyOperations, transport });
  const legacyRead = await a.app.request("/v0/servers/B/projects");
  expect(legacyRead.status).toBe(200);
  expect((await legacyRead.json()).items).toMatchObject([{ id: "p" }]);
  expect((await a.app.request("/v0/servers/B/inbox")).status).toBe(403);
  expect((await a.app.request("/v0/servers/B/inbox/follow")).status).toBe(403);
  expect((await a.app.request("/v0/servers/B/schedules")).status).toBe(403);
  expect(
    (
      await post(a, `/v0/servers/B/schedules/${remote.id}/delete`, {
        requestId: "schedule-delete-01",
      })
    ).status,
  ).toBe(403);
  b.directory.revoke(grant.id);
  expect((await a.app.request("/v0/servers/B/schedules")).status).toBe(401);
});

it("forwards session waits within the peer's operation and project grants", async () => {
  const a = fixture("A"),
    b = fixture("B");
  const { grant } = connect(a, b);
  const lifetime = new AbortController();
  startSessionWaits({
    database: b.database,
    sources: b.sources,
    lifetime: lifetime.signal,
  });
  cleanups.push(() => lifetime.abort());
  const outboundRecords = () =>
    a.database
      .prepare("SELECT COUNT(*) AS count FROM peer_api_outbound")
      .get<{ count: number }>()?.count;
  for (const operation of ["createWait", "updateWait", "resolveWait"])
    expect(() => peerGrantOperations([operation])).toThrow(
      "requires the session operation",
    );
  expect(peerGrantOperations(["waits"])).toContain("waits");
  // Stored grants list operations, and their schema allows this many.
  expect(
    peerGrantOperations(
      operations
        .filter(({ path }) => path.includes(":serverId"))
        .map(({ id }) => id),
    ).length,
  ).toBeLessThanOrEqual(64);

  const waits = "/v0/servers/B/sessions/parent/waits";
  const wait = {
    requestId: "peer-wait-key",
    waitId: "rpc:a1b2",
    source: "peer-rpc",
    label: "Reply from A",
  };
  const without = (operation: string) =>
    b.directory.put({
      ...grant,
      operations: grant.operations.filter((id) => id !== operation),
    });
  for (const missing of ["createWait", "session"]) {
    without(missing);
    expect((await post(a, waits, wait)).status, missing).toBe(403);
    expect(
      (await (await a.app.request("/v0/servers/B/access")).json()).operations,
    ).not.toContain("createWait");
    // Reading waits needs no session grant.
    expect((await a.app.request(waits)).status, missing).toBe(200);
  }
  without("waits");
  expect((await a.app.request(waits)).status).toBe(403);
  b.directory.put(grant);

  const hidden = "/v0/servers/B/sessions/private/waits";
  for (const response of [
    await post(a, hidden, wait),
    await a.app.request(hidden),
  ]) {
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "session_not_found" },
    });
  }

  expect((await post(a, waits, wait)).status).toBe(202);
  const detail = await (
    await a.app.request("/v0/servers/B/sessions/parent")
  ).json();
  expect(detail).toMatchObject({
    pendingWaitCount: 1,
    pendingWaits: [{ waitId: "rpc:a1b2", source: "peer-rpc" }],
  });
  const updated = await post(a, `${waits}/rpc%3Aa1b2/update`, {
    requestId: "peer-update-key",
    summary: "Running",
  });
  expect(await updated.json()).toMatchObject({ summary: "Running" });
  await post(a, waits, { ...wait, requestId: "peer-wait-two", waitId: "two" });
  const settled = await post(a, `${waits}/two/resolve`, {
    requestId: "peer-resolve-two",
  });
  expect(settled.status).toBe(202);
  // No receipt would ever confirm a record of these, so none is kept.
  expect(outboundRecords()).toBe(0);

  // Reading the session does not read its waits.
  without("waits");
  const unwaited = "/v0/servers/B/sessions";
  const session = await (await a.app.request(`${unwaited}/parent`)).json();
  expect(session.id).toBe("parent");
  for (const row of [
    session,
    ...(await (await a.app.request(unwaited)).json()).items,
  ]) {
    expect(row).not.toHaveProperty("pendingWaitCount");
    expect(row).not.toHaveProperty("pendingWaits");
  }

  // The input's own grant is enough to settle what it answers.
  b.directory.put({
    ...grant,
    operations: grant.operations.filter((id) => !/wait/i.test(id)),
  });
  expect(
    (
      await post(a, `${waits}/rpc%3Aa1b2/resolve`, {
        requestId: "peer-resolve-key",
      })
    ).status,
  ).toBe(403);
  const answered = await post(a, "/v0/servers/B/sessions/parent/inputs", {
    requestId: "peer-answer-key",
    type: "prompt",
    text: "Here is the reply",
    resolvesWaitIds: ["rpc:a1b2"],
  });
  const receipt = await answered.json();
  expect(answered.status).toBe(202);
  expect(outboundRecords()).toBe(1);
  b.directory.put(grant);
  expect(
    await (await a.app.request(`${waits}?status=resolved`)).json(),
  ).toMatchObject({
    items: [
      { waitId: "rpc:a1b2", resolvedByInputId: receipt.id },
      { waitId: "two" },
    ],
  });
});
