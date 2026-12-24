import type { ProviderSubscriptionUsage } from "@yep-anywhere/shared";
import { EMPTY_LIMITED_USER_GRANTS } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { PRINCIPAL_VARIABLE, SUPERUSER } from "../../src/auth/principal.js";
import type { ApiPrincipal } from "../../src/core-api/peer-policy.js";
import {
  type ApiUsageProvider,
  readProviderUsage,
} from "../../src/core-api/provider-usage.js";
import { CoreApi, type CoreApiSources } from "../../src/core-api/service.js";
import { createProvidersRoutes } from "../../src/routes/providers.js";
import { createV0Routes } from "../../src/routes/v0/index.js";
import { getAllProviders, getProvider } from "../../src/sdk/providers/index.js";
import type { AgentProvider } from "../../src/sdk/providers/types.js";

function provider(
  name: AgentProvider["name"],
  read?: () => Promise<ProviderSubscriptionUsage | null>,
) {
  return {
    name,
    displayName: name,
    getAuthStatus: async () => ({
      installed: true,
      authenticated: true,
      enabled: true,
    }),
    getAvailableModels: async () => [{ id: "fable", name: "Fable" }],
    ...(read ? { getSubscriptionUsage: vi.fn(read) } : {}),
  } as unknown as AgentProvider;
}

const reading = (
  name: ProviderSubscriptionUsage["provider"],
): ProviderSubscriptionUsage => ({
  provider: name,
  fetchedAt: "2026-12-23T00:00:00.000Z",
  windows: [
    {
      id: `${name}:five-hour`,
      usedPercent: 13,
      windowDurationMinutes: 300,
      resetsAt: "2026-12-23T03:00:00.000Z",
      scope: { type: "provider" },
    },
    {
      id: `${name}:model:fable`,
      usedPercent: 100,
      windowDurationMinutes: 10_080,
      scope: { type: "models", modelIds: ["fable"], label: "Fable" },
    },
  ],
});

function app(providers: ApiUsageProvider[], caller: ApiPrincipal = SUPERUSER) {
  const api = new CoreApi("A", {
    providerUsage: (name: Parameters<typeof readProviderUsage>[1]) =>
      readProviderUsage(providers, name),
  } as unknown as CoreApiSources);
  const host = new Hono<{ Variables: { yaPrincipal: ApiPrincipal } }>();
  host.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, caller);
    await next();
  });
  host.route("/v0", createV0Routes(api));
  return (query = "") =>
    host.request(`/v0/servers/self/provider-usage${query}`);
}

it("reports each direct login's windows and says which ones it could not read", async () => {
  const get = app([
    provider("claude", async () => reading("claude")),
    provider("codex", async () => {
      throw new Error("private account detail");
    }),
    provider("pi"),
  ]);
  const text = await (await get()).text();
  expect(JSON.parse(text).items).toEqual([
    {
      provider: "claude",
      status: "observed",
      source: "live",
      observedAt: "2026-12-23T00:00:00.000Z",
      windows: [
        {
          id: "claude:five-hour",
          usedPercent: 13,
          remainingPercent: 87,
          windowMinutes: 300,
          resetsAt: "2026-12-23T03:00:00.000Z",
        },
        {
          id: "claude:model:fable",
          usedPercent: 100,
          remainingPercent: 0,
          windowMinutes: 10_080,
          label: "Fable",
          models: ["fable"],
        },
      ],
    },
    { provider: "codex", status: "unavailable" },
  ]);
  expect(text).not.toContain("private account detail");
  expect(await (await get("?provider=pi")).json()).toEqual({
    items: [{ provider: "pi", status: "unsupported" }],
  });
  for (const query of ["?provider=grok", "?provider=nope", "?refresh=1"])
    expect((await get(query)).status, query).toBe(400);
});

it("never queries Antigravity, reporting only what YA's own UI last read", async () => {
  let next: ProviderSubscriptionUsage | null = reading("antigravity");
  const agy = provider("antigravity", async () => next);
  const get = app([agy]);
  expect(await (await get()).json()).toEqual({
    items: [{ provider: "antigravity", status: "not-observed" }],
  });
  expect(agy.getSubscriptionUsage).not.toHaveBeenCalled();

  const ui = createProvidersRoutes({ providers: [agy] });
  await ui.request("/antigravity/subscription-usage");
  // A later failed read must not erase the last good one.
  next = null;
  await ui.request("/antigravity/subscription-usage?refresh=1");
  expect(agy.getSubscriptionUsage).toHaveBeenCalledTimes(2);
  expect(await (await get("?provider=antigravity")).json()).toMatchObject({
    items: [
      {
        status: "observed",
        source: "last-observed",
        observedAt: "2026-12-23T00:00:00.000Z",
      },
    ],
  });
  expect(agy.getSubscriptionUsage).toHaveBeenCalledTimes(2);
});

it("shares one provider read between concurrent API callers and the UI", async () => {
  const claude = provider("claude", async () => reading("claude"));
  const get = app([claude]);
  await Promise.all([get(), get("?provider=claude")]);
  await createProvidersRoutes({ providers: [claude] }).request(
    "/claude/subscription-usage",
  );
  expect(claude.getSubscriptionUsage).toHaveBeenCalledTimes(1);
});

it("refuses limited users and ungranted peers before reading", async () => {
  const claude = provider("claude", async () => reading("claude"));
  const limited: ApiPrincipal = {
    kind: "limited",
    username: "reader",
    grants: EMPTY_LIMITED_USER_GRANTS,
    switched: false,
    locked: true,
    via: "direct",
  };
  const peer: ApiPrincipal = {
    kind: "peer",
    serverId: "B",
    credentialId: "credential",
    projects: [],
    operations: ["selection"],
    sourceSessionId: null,
    sourceLaunchId: null,
    signal: new AbortController().signal,
    assertActive() {},
  };
  expect((await app([claude], limited)()).status).toBe(403);
  expect((await app([claude], peer)()).status).toBe(403);
  expect(claude.getSubscriptionUsage).not.toHaveBeenCalled();
  expect(
    (await app([claude], { ...peer, operations: ["providerUsage"] })()).status,
  ).toBe(200);
});

it("shares readings between separate lookups of a registered provider", () => {
  // Each request looks providers up again; readings are kept per instance.
  const codex = getAllProviders().find(({ name }) => name === "codex");
  expect(codex).toBe(getProvider("codex"));
});
