import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import {
  type ModelInfo,
  EMPTY_LIMITED_USER_GRANTS,
} from "@yep-anywhere/shared";
import { PRINCIPAL_VARIABLE, SUPERUSER } from "../../src/auth/principal.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import { CoreApi } from "../../src/core-api/service.js";
import { productionApiSources } from "../../src/core-api/production-sources.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { inspectApiSession } from "../../src/core-api/session-inspection.js";
import type { Process } from "../../src/supervisor/Process.js";
import type { AgentAuthRouterOverview } from "@yep-anywhere/shared";

const model: ModelInfo = {
  id: "release-model",
  name: "Release",
  supportedEffortLevels: ["high"],
  serviceTiers: [{ id: "priority", name: "Fast" }],
};
const overview = {
  observedAt: "2026-11-12T00:00:00Z",
  quotaFreshSeconds: 60,
  serviceTierSelection: true,
  creditsSelection: true,
  sessionSizeSelection: true,
  policies: [{ id: "weekly-pace", label: "Weekly pace" }],
  pools: [
    {
      id: "pool",
      name: "Release pool",
      provider: "codex",
      policy: "weekly-pace",
      revision: 1,
      accountIds: ["account"],
      bindings: [],
      credential: "never expose",
    },
  ],
  accounts: [
    {
      id: "account",
      provider: "codex",
      displayName: "Release account",
      enabled: true,
      renewal: "auto",
      freshness: "fresh",
      catalogAt: null,
      models: [model],
      attemptedAt: null,
      error: null,
      creditUse: "on-request",
      loginExpiresAt: "2026-11-15T00:00:00Z",
      renewalWarning: {
        state: "login_required",
        expiresAt: "2026-11-14T00:00:00Z",
      },
      quota: {
        observedAt: "2026-11-12T00:01:00Z",
        ordinaryUsageAllowed: false,
        ordinaryUsageObservedAt: "2026-11-12T00:00:00Z",
        planCapacityUnits: 1,
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "12.5",
          spendControlReached: false,
        },
      },
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          usedPercent: 40,
          remainingPercent: 60,
          resetsAt: "2026-11-12T03:00:00Z",
          scope: "all",
          raw: "never expose",
        },
        { bucket: "<b>weekly</b>", usedPercent: 1 },
        { bucket: "seven_day", usedPercent: null },
      ],
      token: "never expose",
    },
    {
      id: "untrusted",
      provider: "codex",
      enabled: true,
      renewal: "auto",
      freshness: "fresh",
      catalogAt: null,
      models: [],
      attemptedAt: null,
      error: null,
      creditUse: "<script>",
      quota: {
        observedAt: "2026-11-12T00:01:00Z",
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "<b>lots</b>",
          spendControlReached: false,
        },
      },
      windows: [],
    },
    {
      id: "malformed",
      provider: "codex",
      enabled: true,
      renewal: "auto",
      freshness: "fresh",
      catalogAt: null,
      models: [],
      attemptedAt: null,
      error: null,
      quota: {
        observedAt: "2026-11-12T00:01:00Z",
        credits: { hasCredits: "yes" },
      },
      credits: { balance: "<b>top-level</b>" },
      windows: [],
    },
  ],
  socketPath: "/private/router.sock",
} as unknown as AgentAuthRouterOverview;

it("discovers scoped choices on demand, strips private fields and denies ungranted discovery before touching AAR", async () => {
  const discover = vi.fn(async () => overview);
  const direct = vi.fn(async () => [model]);
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: {
      read: async () => ({
        rows: [],
        catalog: {
          catalogEpoch: "fixture",
          catalogGeneration: 1,
          complete: true,
          refreshing: false,
        },
      }),
    },
    providers: () => [
      {
        name: "codex",
        displayName: "Codex",
        supportsSteering: true,
        supportsPermissionMode: true,
        getAvailableModels: direct,
      },
    ],
    agentAuthRouter: { selection: discover },
    hiddenProjects: async () => new Set(),
  });
  let caller: ApiPrincipal = SUPERUSER;
  const api = new CoreApi("A", sources);
  const app = new Hono<{ Variables: { yaPrincipal: ApiPrincipal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, caller);
    await next();
  });
  app.route("/v0", createV0Routes(api));
  await app.request("/v0/servers/self/providers");
  expect(discover).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
  const response = await app.request(
    "/v0/servers/self/selection?provider=codex",
  );
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({
    available: true,
    creditsSelection: true,
    sessionSizeSelection: true,
    pools: [{ id: "pool" }],
    accounts: [
      {
        models: [model],
        creditUse: "on-request",
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: "12.5",
          spendControlReached: false,
          includedUsageAllowed: false,
          observedAt: "2026-11-12T00:00:00Z",
        },
      },
      { id: "untrusted" },
      { id: "malformed" },
    ],
  });
  expect(result.accounts[1]).toMatchObject({
    id: "untrusted",
    credits: { balance: null, observedAt: "2026-11-12T00:01:00Z" },
  });
  expect(result.accounts[0].quota).toEqual({
    observedAt: "2026-11-12T00:01:00Z",
    windows: [
      {
        bucket: "five_hour",
        windowMinutes: 300,
        usedPercent: 40,
        remainingPercent: 60,
        resetsAt: "2026-11-12T03:00:00Z",
      },
    ],
  });
  expect(result.accounts[1]).not.toHaveProperty("quota");
  expect(result.accounts[0]).not.toHaveProperty("renewalWarning");
  expect(result.accounts[0]).not.toHaveProperty("loginExpiresAt");
  expect(result.accounts[1]).not.toHaveProperty("creditUse");
  expect(result.accounts[2]).not.toHaveProperty("credits");
  expect(JSON.stringify(result)).not.toMatch(
    /never expose|socketPath|bindings|renewal|planCapacityUnits|<b>|script/,
  );
  expect(direct).not.toHaveBeenCalled();
  const directResult = await (
    await app.request("/v0/servers/A/selection?provider=codex&routing=direct")
  ).json();
  expect(directResult).toMatchObject({ routing: "direct", models: [model] });
  for (const query of ["", "?provider=other", "?provider=codex&refresh=true"])
    expect((await app.request(`/v0/servers/A/selection${query}`)).status).toBe(
      400,
    );
  expect(
    (await app.request("/v0/servers/unknown/selection?provider=codex")).status,
  ).toBe(404);
  discover.mockRejectedValueOnce(new Error("private router details"));
  const failure = await app.request("/v0/servers/A/selection?provider=codex");
  expect(failure.status).toBe(503);
  expect(await failure.text()).not.toContain("private router details");
  expect(direct).toHaveBeenCalledTimes(1);
  caller = {
    kind: "limited",
    username: "reader",
    grants: EMPTY_LIMITED_USER_GRANTS,
    switched: false,
    locked: true,
    via: "direct",
  };
  expect(
    (await app.request("/v0/servers/self/selection?provider=codex")).status,
  ).toBe(403);
  const access = await (await app.request("/v0/servers/self/access")).json();
  expect(access.operations).not.toContain("selection");
  caller = {
    kind: "peer",
    serverId: "B",
    credentialId: "credential",
    projects: [],
    operations: [],
    sourceSessionId: null,
    sourceLaunchId: null,
    signal: new AbortController().signal,
    assertActive() {},
  };
  expect(
    (await app.request("/v0/servers/self/selection?provider=codex")).status,
  ).toBe(403);
  expect(discover).toHaveBeenCalledTimes(2);
  caller.operations = ["selection"];
  expect(
    (await app.request("/v0/servers/self/selection?provider=codex")).status,
  ).toBe(200);
});

it("discovers enabled direct-only providers without contacting AAR", async () => {
  const discover = vi.fn();
  const getAvailableModels = vi.fn().mockResolvedValue([model]);
  const providers = ["pi", "claude-gateway", "codex-oss"] as const;
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: {
      read: async () => ({
        rows: [],
        catalog: {
          catalogEpoch: "fixture",
          catalogGeneration: 1,
          complete: true,
          refreshing: false,
        },
      }),
    },
    providers: () =>
      providers.map((name) => ({
        name,
        displayName: name,
        supportsSteering: true,
        supportsPermissionMode: true,
        getAvailableModels,
      })),
    agentAuthRouter: { selection: discover, selectionAll: discover },
    hiddenProjects: async () => new Set(),
  });
  const app = new Hono<{ Variables: { yaPrincipal: ApiPrincipal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(new CoreApi("A", sources)));

  const path = "/v0/servers/self/selection?provider=";
  for (const provider of providers) {
    const response = await app.request(path + provider);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      provider,
      routing: "direct",
      available: true,
      models: [model],
    });
  }
  expect((await app.request(path + "pi&routing=direct")).status).toBe(200);
  for (const query of [
    "pi&routing=aar",
    "claude-gateway&routerId=work",
    "claude-ollama",
  ]) {
    expect((await app.request(path + query)).status).toBe(400);
  }
  expect(getAvailableModels).toHaveBeenCalledTimes(4);
  expect(discover).not.toHaveBeenCalled();
});

it("discovers router-qualified choices through a partial outage and filters by router id", async () => {
  let workOffline = false;
  const selection = vi.fn();
  const selectionAll = vi.fn(async () => ({
    defaultRouterId: "work",
    routers: [
      {
        routerId: "home",
        connectionId: "private-home",
        label: "Home",
        kind: "local" as const,
        isDefault: false,
        overview: { ...overview, serviceTierSelection: false },
      },
      {
        routerId: "work",
        connectionId: "private-work",
        label: "Work",
        kind: "hosted" as const,
        host: "work.example",
        isDefault: true,
        overview: workOffline ? null : overview,
        ...(workOffline && {
          error: {
            code: "unavailable" as const,
            message: "Router unavailable",
          },
        }),
      },
    ],
  }));
  const api = new CoreApi(
    "A",
    productionApiSources({
      scanner: { readRetainedProjects: vi.fn() },
      sessions: { read: vi.fn() },
      providers: () => [
        {
          name: "codex",
          displayName: "Codex",
          supportsSteering: true,
          supportsPermissionMode: true,
        },
      ],
      agentAuthRouter: { selection, selectionAll },
      hiddenProjects: async () => new Set(),
    }),
  );
  const app = new Hono<{ Variables: { yaPrincipal: ApiPrincipal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(api));
  const path = "/v0/servers/self/selection?provider=codex";
  const get = async (query = "") => {
    const res = await app.request(path + query);
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json();
  };

  const all = await get();
  expect(all).toMatchObject({
    defaultRouterId: "work",
    available: true,
    serviceTierSelection: true,
    routers: [
      { routerId: "home", available: true, serviceTierSelection: false },
      {
        routerId: "work",
        available: true,
        serviceTierSelection: true,
        host: "work.example",
      },
    ],
    pools: [
      { id: "pool", routerId: "home", routerLabel: "Home" },
      { id: "pool", routerId: "work", routerLabel: "Work" },
    ],
  });
  expect(
    all.accounts.filter((account: { id: string }) => account.id === "account"),
  ).toMatchObject([{ routerId: "home" }, { routerId: "work" }]);
  expect(JSON.stringify(all)).not.toMatch(
    /private-home|private-work|never expose/,
  );
  expect(await get("&routerId=home")).toMatchObject({
    defaultRouterId: "work",
    serviceTierSelection: false,
    routers: [{ routerId: "home" }],
    pools: [{ routerId: "home" }],
  });

  workOffline = true;
  expect(await get()).toMatchObject({
    available: true,
    serviceTierSelection: false,
    routers: [
      { routerId: "home", available: true },
      { routerId: "work", available: false, error: { code: "unavailable" } },
    ],
    pools: [{ routerId: "home" }],
  });
  const unavailable = await get("&routerId=work");
  expect(unavailable).toMatchObject({
    available: false,
    routers: [{ routerId: "work", available: false }],
    pools: [],
    accounts: [],
  });
  expect(unavailable).not.toHaveProperty("serviceTierSelection");
  expect(await get("&routerId=unknown")).toMatchObject({
    available: false,
    routers: [],
  });
  expect(
    (await app.request(path + "&routing=direct&routerId=home")).status,
  ).toBe(400);
  expect((await app.request(path + "&routerId=bad%0Aid")).status).toBe(400);
  expect(selection).not.toHaveBeenCalled();
});

it("distinguishes live applied controls, durable selections, unknown history and safe routing labels", () => {
  const settings = {
    schemaVersion: 1 as const,
    revision: 4,
    requestedModel: "alias",
    thinking: null,
    effort: "high" as const,
    permissionMode: "plan" as const,
    serviceTier: "priority",
  };
  const saved = {
    effectiveLaunchSettings: settings,
    routerBinding: {
      id: "private-pin",
      routerId: "router",
      routerLabel: "Work",
      accountId: "account",
      provider: "codex" as const,
      poolId: "pool",
      poolName: "Release pool",
    },
  };
  const metadata = { getMetadata: () => saved };
  expect(inspectApiSession("s", metadata, undefined)).toMatchObject({
    settings: {
      source: "saved",
      requestedModel: "alias",
      model: null,
      effort: "high",
      permissionMode: "plan",
      serviceTier: "priority",
      revision: 4,
    },
    routing: {
      mode: "aar",
      routerLabel: "Work",
      poolId: "pool",
      accountId: "account",
    },
  });
  expect(
    inspectApiSession("s", metadata, undefined).routing,
  ).not.toHaveProperty("id");
  const live = {
    isTerminated: false,
    requestedModel: "new-alias",
    resolvedModel: "concrete-model",
    thinking: { type: "adaptive" },
    appliedEffort: "low",
    effort: "max",
    permissionMode: "default",
    serviceTier: undefined,
    canSteer: true,
    turnStartedAt: null,
    getDeferredQueueSummary: () => [],
    getProviderRetentionSnapshot: () => ({ retained: false, reasons: [] }),
  } as unknown as Process;
  const supervisor = { getProcessForSession: () => live };
  expect(inspectApiSession("s", metadata, supervisor).settings).toMatchObject({
    source: "live",
    requestedModel: "new-alias",
    model: "concrete-model",
    effort: "low",
    serviceTier: null,
  });
  expect(inspectApiSession("s", undefined, undefined)).toMatchObject({
    settings: { source: "unavailable", model: null, permissionMode: null },
    routing: { mode: "unknown" },
  });
  // A terminated owner's stale launch controls must not override durable state.
  expect(
    inspectApiSession("s", metadata, {
      getProcessForSession: () => ({ ...live, isTerminated: true }) as Process,
    }).settings.source,
  ).toBe("saved");

  // How long a turn has run, and what waits unread behind it.
  const queued = (deliveryIntent: string, at: string, gate?: string) => ({
    tempId: at,
    content: "",
    timestamp: at,
    metadata: { deliveryIntent },
    ...(gate ? { compactionGate: { state: gate } } : {}),
  });
  const waiting = {
    ...live,
    turnStartedAt: new Date(Date.now() - 60_000),
    getDeferredQueueSummary: () => [
      queued("patient", "2026-12-30T04:05:00.000Z"),
      queued("deferred", "2026-12-30T03:52:49.000Z", "failed"),
      queued("deferred", "2026-12-30T04:06:03.000Z"),
    ],
  } as unknown as Process;
  const inspected = inspectApiSession("s", metadata, {
    getProcessForSession: () => waiting,
  });
  // A failed compaction holds all of it, so none will arrive by itself.
  expect(inspected).toMatchObject({
    queuedInputs: 0,
    busyness: {
      steerable: true,
      queuedByDelivery: { deferred: 2, patient: 1, steer: 0 },
      oldestQueuedAt: "2026-12-30T03:52:49.000Z",
      compactionBlocked: true,
      providerRetainingWork: false,
    },
  });
  expect(inspected.busyness?.inTurnDurationMs).toBeGreaterThanOrEqual(60_000);
  expect(inspectApiSession("s", metadata, undefined)).not.toHaveProperty(
    "busyness",
  );

  // queuedInputs counts active queued entries and excludes failed holds & paused items
  expect(
    inspectApiSession("s", metadata, {
      getProcessForSession: () =>
        ({
          ...live,
          getDeferredQueueSummary: () => [
            { tempId: "q1", content: "follow-up", timestamp: "" },
            {
              tempId: "q2",
              content: "paused",
              timestamp: "",
              status: "paused-after-restart",
            },
          ],
        }) as unknown as Process,
    }).queuedInputs,
  ).toBe(1);

  expect(
    inspectApiSession("s", metadata, {
      getProcessForSession: () =>
        ({
          ...live,
          getDeferredQueueSummary: () => [
            {
              tempId: "c1",
              content: "/compact",
              timestamp: "",
              compactionGate: { state: "failed", reason: "error" },
            },
            { tempId: "q1", content: "blocked behind failure", timestamp: "" },
          ],
        }) as unknown as Process,
    }).queuedInputs,
  ).toBe(0);

  expect(
    inspectApiSession("s", metadata, {
      getProcessForSession: () =>
        ({
          ...live,
          isTerminated: true,
          getDeferredQueueSummary: () => [
            { tempId: "q1", content: "stale", timestamp: "" },
          ],
        }) as unknown as Process,
    }).queuedInputs,
  ).toBe(0);
});

it("accepts Antigravity AAR pools and accounts in v0 selection", async () => {
  const agyOverview = {
    ...overview,
    pools: [
      {
        id: "agy-pool",
        name: "Personal AGY",
        provider: "antigravity",
        policy: "manual",
        revision: 1,
        accountIds: ["personal-antigravity"],
        bindings: [],
      },
    ],
    accounts: [
      {
        id: "personal-antigravity",
        provider: "antigravity",
        displayName: "Personal Antigravity",
        enabled: true,
        renewal: "manual",
        freshness: "fresh",
        catalogAt: "2026-11-23T00:00:00Z",
        models: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
        attemptedAt: "2026-11-23T00:00:00Z",
        error: null,
        quota: null,
        windows: [],
      },
    ],
  } as unknown as AgentAuthRouterOverview;
  const sources = productionApiSources({
    scanner: {
      readRetainedProjects: async () => ({
        projects: [],
        complete: true,
        refreshing: false,
      }),
    },
    sessions: {
      read: async () => ({
        rows: [],
        catalog: {
          catalogEpoch: "fixture",
          catalogGeneration: 1,
          complete: true,
          refreshing: false,
        },
      }),
    },
    providers: () => [
      {
        name: "antigravity",
        displayName: "Antigravity",
        supportsSteering: true,
        supportsPermissionMode: true,
        getAvailableModels: async () => [],
      },
    ],
    agentAuthRouter: { selection: async () => agyOverview },
    hiddenProjects: async () => new Set(),
  });
  const api = new CoreApi("A", sources);
  const app = new Hono<{ Variables: { yaPrincipal: ApiPrincipal } }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    await next();
  });
  app.route("/v0", createV0Routes(api));

  const res = await app.request(
    "/v0/servers/self/selection?provider=antigravity&routing=aar",
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    provider: "antigravity",
    routing: "aar",
    available: true,
    pools: [{ id: "agy-pool", provider: "antigravity" }],
    accounts: [
      {
        id: "personal-antigravity",
        provider: "antigravity",
        models: [{ id: "gemini-3.8-flash" }],
      },
    ],
  });
});
