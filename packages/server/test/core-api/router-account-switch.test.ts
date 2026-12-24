import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_LIMITED_USER_GRANTS,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  agentCatalogInput,
  agentCatalogRequest,
  parseAgentCatalogReply,
} from "../../src/agent-api/controller-protocol.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { receiptSchema } from "../../src/core-api/command-contracts.js";
import type {
  ApiLaunchContext,
  ApiSession,
  Operation,
} from "../../src/core-api/contracts.js";
import { nativeSessionCommandOwner } from "../../src/core-api/native-session-commands.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import { ApiReceiptStore } from "../../src/core-api/receipt-store.js";
import { CoreApi } from "../../src/core-api/service.js";
import { SessionCommands } from "../../src/core-api/session-commands.js";
import {
  fixturePeerGrant,
  PeerDirectory,
} from "../../src/peer-api/directory.js";
import { peerGrantOperations } from "../../src/peer-api/state.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import * as runtimeHost from "../../src/sdk/providers/provider-runtime-host.js";
import { migrateDiscoveryDatabase } from "../../src/storage/discovery-sqlite.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import {
  Process,
  createControllableIterator,
} from "../process.test-support.js";
import { apiCommand } from "../support/api-command-request.js";
import { routerFixtureFor } from "../utils/agent-auth-router-fixture.js";
import {
  closeTestDiscoveryDatabases,
  seedLegacyExecutor,
} from "../utils/session-metadata-database.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    closeTestDiscoveryDatabases();
  }
});

const POOL = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const target = { routerPoolId: POOL, routerAccountId: "account-b" };
const direct = { direct: true };
const model = {
  id: "fixture-model",
  name: "Fixture",
  supportsEffort: true,
  supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
};
const requestId = "router-switch-001";
const path = "/v0/servers/self/sessions/worker/router-account";
const schemaPath = "/v0/servers/{serverId}/sessions/{sessionId}/router-account";
const routerFixture = routerFixtureFor(cleanups);

async function setup(
  provider: "antigravity" | "claude" | "codex" = "codex",
  { routed = true, running = false, connected = true } = {},
) {
  const f = await routerFixture(true);
  if (provider === "antigravity") f.antigravityAccount();
  if (provider === "claude") f.claudeAccount();
  f.secondAccount([model]);
  if (connected) await f.connector.connect(f.socketPath);
  await f.metadata.setProvider("worker", provider);
  await f.metadata.setRequestedModel("worker", model.id);
  if (routed)
    await f.connector.launch("worker", provider, model.id, undefined, POOL);
  f.requests.length = 0;

  const database = openSqliteOrThrow(":memory:");
  migrateDiscoveryDatabase(database);
  const store = new ApiReceiptStore(database);
  let incumbent: Process | undefined;
  if (running) {
    const controlled = createControllableIterator();
    incumbent = new Process(controlled.iterator, {
      sessionId: "worker",
      projectId: "p" as UrlProjectId,
      projectPath: f.root,
      provider,
      queue: new MessageQueue(),
      permissionMode: "default",
      abortFn: async () => controlled.finish(),
    });
  }
  const abort = vi.fn(async (_id: string) => {
    const result = await incumbent?.abort();
    incumbent = undefined;
    return result ?? null;
  });
  const commands = new SessionCommands(
    "A",
    store,
    nativeSessionCommandOwner({
      supervisor: {
        getProcessForSession: () => incumbent,
        getAllProcesses: () => (incumbent ? [incumbent] : []),
        startSession: async () => {
          throw new Error(
            "Switching should leave the next resume to the caller",
          );
        },
        abortSessionWithVerification: abort,
      },
      agentAuthRouter: f.connector,
      globalInstructions: () => undefined,
    }),
    () => true,
  );
  cleanups.push(async () => {
    await commands.idle();
    commands.close();
    store.close();
    database.close();
    await incumbent?.abort();
  });
  let caller: ApiPrincipal = SUPERUSER;
  let launch: ApiLaunchContext | undefined;
  let catalogComplete = true;
  const session: ApiSession = {
    id: "worker",
    projectId: "p",
    provider,
    title: null,
    updatedAt: "",
    state: "not-running",
  };
  const api = new CoreApi("A", {
    commands,
    projects: async () => ({ items: [] }),
    providers: async () => [],
    sessions: async () => ({
      items: [{ ...session, state: incumbent ? "idle" : session.state }],
      catalog: { complete: catalogComplete, refreshing: !catalogComplete },
    }),
  });
  const app = new Hono<{
    Variables: { yaPrincipal: ApiPrincipal; yaApiLaunch: ApiLaunchContext };
  }>();
  app.use("*", async (c, next) => {
    c.set("yaPrincipal", caller);
    if (launch) c.set("yaApiLaunch", launch);
    await next();
  });
  app.route(
    "/v0",
    createV0Routes({
      async read(operation, principal, input) {
        if (operation !== "switchRouterAccount" || !input?.launch)
          return api.read(operation, principal, input);
        const frame = agentCatalogRequest.parse({
          operation,
          input: agentCatalogInput(input),
        });
        const reply = await api.read(frame.operation, principal, frame.input);
        return parseAgentCatalogReply(operation, input, reply).data;
      },
    }),
  );
  const post = (body: object, endpoint = path) =>
    app.request(endpoint, { method: "POST", ...apiCommand(body) });
  const submit = async (body: object, key = requestId) => {
    const response = await post({ ...body, requestId: key });
    expect(response.status, await response.clone().text()).toBe(202);
    return receiptSchema.parse(await response.json());
  };
  const settled = async (id: string) => {
    await commands.idle();
    const response = await app.request(`/v0/servers/self/receipts/${id}`);
    expect(response.status).toBe(200);
    return receiptSchema.parse(await response.json());
  };
  const pin = () => f.metadata.getMetadata("worker")?.routerBinding;
  return {
    f,
    app,
    post,
    submit,
    settled,
    session,
    setIncomplete: () => {
      catalogComplete = false;
    },
    authenticate(principal: ApiPrincipal, context?: ApiLaunchContext) {
      caller = principal;
      launch = context;
    },
    abort,
    pin,
  };
}

async function expectHttpError(
  response: Response,
  status: number,
  code: string,
) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(response.headers.get("X-YA-Receipt")).toBeNull();
}

describe.skipIf(process.platform === "win32")("v0 switchRouterAccount", () => {
  it("moves a pin to the router offering the pool, requires routerId when several do, and treats it as part of the retry payload", async () => {
    const s = await setup();
    const second = await routerFixture(true);
    const workPool = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
    second.identity();
    second.secondAccount([model]);
    s.f.offerPools([POOL]);
    second.offerPools([workPool]);
    await s.f.connector.connect(second.socketPath, { label: "Work" });
    const work = { ...target, routerPoolId: workPool };
    const first = await s.submit(work);
    expect(await s.settled(first.id)).toMatchObject({
      state: "accepted",
      result: {
        routerBinding: { routerId: "replacement", routerLabel: "Work" },
      },
    });
    await expectHttpError(
      await s.post({ ...work, routerId: "replacement", requestId }),
      409,
      "request_id_conflict",
    );
    const back = await s.submit(target, "router-switch-home");
    expect(await s.settled(back.id)).toMatchObject({
      state: "accepted",
      result: { routerBinding: { routerId: "fixture-router" } },
    });
    second.offerPools([workPool, POOL]);
    const ambiguous = await s.submit(target, "router-switch-ambiguous");
    const refused = await s.settled(ambiguous.id);
    expect(refused).toMatchObject({
      state: "failed",
      failure: { code: "router_ambiguous" },
    });
    expect(refused.failure?.message).toContain("Work (replacement)");
    expect(s.pin()).toMatchObject({ routerId: "fixture-router" });
    const pinned = await s.submit(
      { ...target, routerId: "replacement" },
      "router-switch-pinned",
    );
    expect(await s.settled(pinned.id)).toMatchObject({
      state: "accepted",
      result: { routerBinding: { routerId: "replacement", poolId: POOL } },
    });
  });

  it.each([true, false])(
    "switches the Antigravity pin exactly once (running=%s)",
    async (running) => {
      const s = await setup("antigravity", { running });
      const old = s.pin()!;
      await s.f.metadata.setRequestedModel("worker", "fixture-model-high");
      const first = await s.submit(target);
      expect(first.state).toBe("dispatching");
      const duplicate = await s.submit(target);
      expect(duplicate.id).toBe(first.id);
      await expectHttpError(
        await s.post({ ...target, routerAccountId: "account", requestId }),
        409,
        "request_id_conflict",
      );
      const receipt = await s.settled(first.id);
      expect(receipt).toMatchObject({
        kind: "switchRouterAccount",
        state: "accepted",
        result: {
          routerBinding: {
            accountId: "account-b",
            provider: "antigravity",
            poolId: POOL,
          },
        },
      });
      const { routerLabel, ...pin } = s.pin()!;
      expect(routerLabel).toBe("Local router");
      expect(receipt.result?.routerBinding).toEqual(
        JSON.parse(JSON.stringify({ ...pin, routerLabel })),
      );
      expect(s.pin()?.id).not.toBe(old.id);
      expect(s.f.metadata.getRequestedModel("worker")).toBe(model.id);
      expect(s.f.metadata.getMetadata("worker")?.requestedEffort).toBe("high");
      expect(s.abort).toHaveBeenCalledExactlyOnceWith("worker");
      const shutdown = await s.abort.mock.results[0]?.value;
      if (running) expect(shutdown).toMatchObject({ verifiedStopped: true });
      else expect(shutdown).toBeNull();
      expect(await s.submit(target)).toEqual(receipt);
      expect(
        s.f.requests.filter(({ path }) => path === "/v1/pools/prepare"),
      ).toHaveLength(1);
      expect(
        s.f.requests.filter(({ path }) => path === "/v1/bindings/commit"),
      ).toHaveLength(1);
      expect(
        s.f.requests
          .filter(({ path }) => path === "/v1/bindings/cancel")
          .map(({ body }) => body.id),
      ).toEqual([old.id]);
      expect(JSON.stringify(receipt.result)).not.toMatch(
        /token|authorization|credential/i,
      );
    },
  );

  it.each(["claude", "codex"] as const)(
    "switches %s to another pool, then to Direct",
    async (provider) => {
      const s = await setup(provider);
      const poolId = "bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb";
      const move = await s.submit({ ...target, routerPoolId: poolId });
      expect(await s.settled(move.id)).toMatchObject({
        state: "accepted",
        result: { routerBinding: { poolId, accountId: "account-b", provider } },
      });
      const detach = await s.submit(direct, "switch-to-direct");
      expect(await s.settled(detach.id)).toMatchObject({
        state: "accepted",
        result: { routerBinding: null },
      });
      expect(s.pin()).toBeUndefined();
      expect(s.abort).toHaveBeenCalledTimes(2);
      const again = await s.submit(direct, "already-direct");
      expect(await s.settled(again.id)).toMatchObject({
        state: "accepted",
        result: { routerBinding: null },
      });
      expect(s.abort).toHaveBeenCalledTimes(2);
    },
  );

  it.each([true, false])(
    "refuses going across Antigravity stores (routed=%s)",
    async (routed) => {
      const s = await setup("antigravity", { routed });
      const old = s.pin();
      const refusal = await s.submit(routed ? direct : target);
      expect(await s.settled(refusal.id)).toMatchObject({
        state: "failed",
        failure: { code: "separate_stores" },
      });
      expect(s.pin()).toEqual(old);
      expect(s.f.requests).toEqual([]);
      expect(s.abort).not.toHaveBeenCalled();
    },
  );

  it("refuses invalid, unauthorized, missing and launching requests before reserving a receipt", async () => {
    const s = await setup();
    for (const body of [
      {},
      { direct: false },
      { ...direct, ...target },
      { ...direct, routerId: "replacement" },
      { ...target, routerId: "invalid\nrouter" },
      { direct: true, extra: true },
      { routerPoolId: POOL },
      { ...target, routerPoolId: "a".repeat(36) },
      { ...target, routerAccountId: "../secret" },
      { ...target, routerAccountId: "" },
      { ...target, extra: 1 },
    ])
      await expectHttpError(
        await s.post({ ...body, requestId }),
        400,
        "invalid_request",
      );
    await expectHttpError(await s.post(target), 400, "invalid_request");
    await expectHttpError(
      await s.post({ ...target, requestId: "short" }),
      400,
      "invalid_request",
    );
    await expectHttpError(
      await s.post(
        { ...target, requestId },
        path.replace("/worker/", "/absent/"),
      ),
      404,
      "session_not_found",
    );
    s.setIncomplete();
    await expectHttpError(
      await s.post(
        { ...target, requestId },
        path.replace("/worker/", "/absent/"),
      ),
      503,
      "catalog_not_ready",
    );
    s.session.state = "launching";
    await expectHttpError(
      await s.post({ ...target, requestId }),
      409,
      "session_not_ready",
    );
    s.session.state = "not-running";
    const access = async () =>
      (await (await s.app.request("/v0/servers/self/access")).json())
        .operations;
    s.authenticate({
      kind: "limited",
      username: "viewer",
      switched: false,
      locked: true,
      via: "direct",
      grants: { ...EMPTY_LIMITED_USER_GRANTS, viewProjects: ["p"] },
    });
    await expectHttpError(
      await s.post({ ...target, requestId }),
      403,
      "forbidden",
    );
    expect(await access()).not.toContain("switchRouterAccount");
    const context = { id: "parent", launchId: "launch" };
    s.authenticate(SUPERUSER, context);
    await expectHttpError(
      await s.post({ ...target, requestId }),
      403,
      "forbidden",
    );
    expect(await access()).not.toContain("switchRouterAccount");
    expect(s.f.requests).toEqual([]);
    s.authenticate(SUPERUSER, { ...context, management: true });
    expect(await access()).toContain("switchRouterAccount");
    const retry = await s.submit(target);
    expect(await s.settled(retry.id)).toMatchObject({ state: "accepted" });
  });

  it("keeps the pin while reconnecting or on unsupported execution and provider paths", async () => {
    const s = await setup("codex", { routed: false });
    const hosted = vi
      .spyOn(runtimeHost, "hasHostedProviderRuntime")
      .mockReturnValue(true);
    const scenarios = [
      { code: "session_reconnecting", prepare: async () => {} },
      {
        code: "unsupported",
        prepare: async () => {
          hosted.mockReturnValue(false);
          await seedLegacyExecutor(s.f.metadata, "worker", "fixture-ssh");
        },
      },
      {
        code: "unsupported",
        prepare: async () => {
          await seedLegacyExecutor(s.f.metadata, "worker", undefined);
          await s.f.metadata.setSessionSandbox("worker", {
            level: "project-write",
            projectPath: s.f.root,
            projectId: "p" as UrlProjectId,
          });
        },
      },
      {
        code: "invalid_provider",
        prepare: async () => {
          await s.f.metadata.setProvider("worker", "opencode");
        },
      },
    ];
    for (const [index, { code, prepare }] of scenarios.entries()) {
      await prepare();
      const receipt = await s.submit(target, `refuse-switch-${index}`);
      expect(await s.settled(receipt.id)).toMatchObject({
        state: "failed",
        failure: { code },
      });
    }
    expect(s.f.requests).toEqual([]);
    expect(s.abort).not.toHaveBeenCalled();
  });

  it("settles safe router refusals without replacing or aborting the old pin", async () => {
    const s = await setup("codex", { running: true });
    const old = s.pin();
    s.f.rejectPoolPrepare("/private/router/credentials");
    const refused = await s.submit(target);
    expect(await s.settled(refused.id)).toMatchObject({
      state: "failed",
      failure: { code: "router_refused" },
    });
    expect(JSON.stringify((await s.settled(refused.id)).failure)).not.toContain(
      "/private",
    );
    expect(await s.submit(target)).toEqual(await s.settled(refused.id));

    const unavailable = await s.submit(
      { ...target, routerAccountId: "absent" },
      "missing-account",
    );
    expect(await s.settled(unavailable.id)).toMatchObject({
      state: "failed",
      failure: { code: "account_unavailable" },
    });
    s.f.lapseLogin();
    const login = await s.submit(target, "login-required");
    expect(await s.settled(login.id)).toMatchObject({
      state: "failed",
      failure: { code: "login_required" },
    });
    s.f.revoke();
    const revoked = await s.submit(target, "router-revoked");
    expect(await s.settled(revoked.id)).toMatchObject({
      state: "failed",
      failure: { code: "router_unavailable" },
    });
    expect(s.pin()).toEqual(old);
    expect(s.abort).not.toHaveBeenCalled();
  });

  it("settles an unavailable router and allows Direct without a connection", async () => {
    const s = await setup("codex", { routed: false, connected: false });
    const routed = await s.submit(target);
    expect(await s.settled(routed.id)).toMatchObject({
      state: "failed",
      failure: { code: "router_unavailable" },
    });
    const unchanged = await s.submit(direct, "already-direct");
    expect(await s.settled(unchanged.id)).toMatchObject({
      state: "accepted",
      result: { routerBinding: null },
    });
    expect(s.abort).not.toHaveBeenCalled();
  });

  it("reports a saved pin and failed shutdown without exposing process errors", async () => {
    const s = await setup("codex", { running: true });
    s.abort.mockRejectedValueOnce(new Error("/private/provider/process"));
    const receipt = await s.submit(target);
    const settled = await s.settled(receipt.id);
    expect(settled).toMatchObject({
      state: "failed",
      failure: { code: "switch_shutdown_failed" },
    });
    expect(settled.failure?.message).not.toContain("/private");
    expect(s.pin()?.accountId).toBe("account-b");
  });

  it("advertises the operation and checks both peer grants and the session project", async () => {
    const s = await setup();
    const capabilities = await (
      await s.app.request("/v0/servers/self/capabilities")
    ).json();
    expect(capabilities.operations).toContain("switchRouterAccount");
    const schema = await (await s.app.request("/v0/schema")).json();
    expect(schema.paths[schemaPath].post).toMatchObject({
      operationId: "switchRouterAccount",
      parameters: expect.arrayContaining([
        {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description: expect.any(String),
          schema: expect.any(Object),
        },
      ]),
      requestBody: {
        content: {
          "application/json": {
            schema: {
              anyOf: [
                {
                  required: ["routerPoolId", "routerAccountId"],
                  additionalProperties: false,
                },
                { required: ["direct"], additionalProperties: false },
              ],
            },
          },
        },
      },
      responses: { 202: expect.any(Object) },
    });
    const help = await (await s.app.request("/v0/help")).text();
    const focused = await (
      await s.app.request("/v0/help?operation=switchRouterAccount")
    ).text();
    expect(help).toContain(`POST ${schemaPath}`);
    expect(focused).toContain("result.routerBinding");
    expect(() => peerGrantOperations(["switchRouterAccount"])).toThrow();
    expect(peerGrantOperations(["session", "switchRouterAccount"])).toContain(
      "switchRouterAccount",
    );

    const scopes: {
      projects: string[];
      operations: Operation[];
      status: number;
      code: string | null;
    }[] = [
      {
        projects: ["p"],
        operations: ["session"],
        status: 403,
        code: "forbidden",
      },
      {
        projects: ["p"],
        operations: ["switchRouterAccount"],
        status: 403,
        code: "forbidden",
      },
      {
        projects: ["other"],
        operations: ["session", "switchRouterAccount"],
        status: 404,
        code: "session_not_found",
      },
      {
        projects: ["p"],
        operations: ["session", "switchRouterAccount", "receipt"],
        status: 202,
        code: null,
      },
    ];
    for (const [
      i,
      { projects, operations, status, code },
    ] of scopes.entries()) {
      const token = String(i).repeat(32);
      const directory = new PeerDirectory([
        fixturePeerGrant("peer", token, projects, ["access", ...operations]),
      ]);
      const auth = directory.authenticate(token, {
        sessionId: "peer-parent",
        launchId: "peer-launch",
      });
      try {
        s.authenticate(auth.principal);
        const access = await (
          await s.app.request("/v0/servers/self/access")
        ).json();
        expect(access.operations.includes("switchRouterAccount")).toBe(
          operations.includes("session") &&
            operations.includes("switchRouterAccount"),
        );
        const response = await s.post({ ...target, requestId });
        if (code) await expectHttpError(response, status, code);
        else {
          expect(response.status).toBe(status);
          const receipt = receiptSchema.parse(await response.json());
          expect(await s.settled(receipt.id)).toMatchObject({
            state: "accepted",
            creator: { serverId: "peer", principal: { kind: "peer" } },
          });
        }
      } finally {
        auth.release();
        directory.close();
      }
    }
  });
});
