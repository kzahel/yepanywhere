import type { ModelInfo, ProviderInfo } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProvidersRoutes } from "../../src/routes/providers.js";
import type {
  AgentProvider,
  AuthStatus,
} from "../../src/sdk/providers/types.js";

function createProvider(overrides: Partial<AgentProvider> = {}): AgentProvider {
  return {
    name: "claude",
    displayName: "Claude",
    supportsPermissionMode: true,
    supportsThinkingToggle: true,
    supportsSlashCommands: false,
    supportsSteering: false,
    isInstalled: vi.fn(async () => true),
    isAuthenticated: vi.fn(async () => true),
    getAuthStatus: vi.fn(async () => ({
      installed: true,
      authenticated: true,
      enabled: true,
    })),
    getAvailableModels: vi.fn(async () => [{ id: "sonnet", name: "Sonnet" }]),
    startSession: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    ...overrides,
  } as AgentProvider;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

describe("Providers Routes", () => {
  it("keeps Antigravity in discovery when stale allowlists include removed providers", async () => {
    const routes = createProvidersRoutes({
      enabledProviders: ["gemini", "gemini-acp", "antigravity"],
    });
    expect(await (await routes.request("/descriptors")).json()).toEqual({
      providers: [{ name: "antigravity", displayName: "Antigravity" }],
    });
    for (const name of ["gemini", "gemini-acp"])
      expect((await routes.request(`/${name}`)).status).toBe(404);
  });

  it("publishes model-aware image preparation through provider discovery", async () => {
    const routes = createProvidersRoutes({
      providers: [
        createProvider({
          getAvailableModels: async () => [
            { id: "opus", name: "Opus", resolvedModel: "claude-opus-4-8" },
            { id: "claude-haiku-4-5", name: "Haiku" },
          ],
        }),
        createProvider({ name: "codex" }),
      ],
    });
    const { providers } = (await (await routes.request("/")).json()) as {
      providers: ProviderInfo[];
    };
    expect(providers[0]?.models?.[0]?.imageSizing?.profiles).toMatchObject({
      sd: { maxLongEdge: 2000, maxBytes: 3 * 1024 * 1024 },
      hd: { maxLongEdge: 2576 },
    });
    expect(
      providers[0]?.models?.[1]?.imageSizing?.profiles?.hd.maxLongEdge,
    ).toBe(1568);
    expect(providers[1]?.imageSizing?.profiles).toMatchObject({
      sd: { maxLongEdge: 2000 },
      hd: { maxLongEdge: 2048 },
    });
  });

  it("enumerates exposed identities without starting any provider probes", async () => {
    const providers = [
      createProvider(),
      createProvider({ name: "pi", displayName: "Pi" }),
    ];
    const routes = createProvidersRoutes({ providers });
    const response = await routes.request("/descriptors");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      providers: [
        { name: "claude", displayName: "Claude" },
        { name: "pi", displayName: "Pi" },
      ],
    });
    for (const provider of providers) {
      expect(provider.isInstalled).not.toHaveBeenCalled();
      expect(provider.getAuthStatus).not.toHaveBeenCalled();
      expect(provider.getAvailableModels).not.toHaveBeenCalled();
    }
    const restricted = createProvidersRoutes({
      providers,
      enabledProviders: ["pi"],
    });
    expect(await (await restricted.request("/descriptors")).json()).toEqual({
      providers: [{ name: "pi", displayName: "Pi" }],
    });
  });

  it("advertises native bounded turn search independently of provider authentication", async () => {
    const routes = createProvidersRoutes({
      providers: [
        "claude",
        "claude-gateway",
        "claude-ollama",
        "codex",
        "codex-oss",
        "grok",
        "opencode",
        "pi",
      ].map((name) =>
        createProvider({
          name: name as AgentProvider["name"],
          getAuthStatus: vi.fn(async () => ({
            installed: false,
            authenticated: false,
            enabled: false,
          })),
        }),
      ),
    });
    const response = await routes.request("/");
    const { providers } = (await response.json()) as {
      providers: ProviderInfo[];
    };
    expect(providers.map((p) => [p.name, p.supportsBoundedTurnSearch])).toEqual(
      [
        ["claude", true],
        ["claude-gateway", true],
        ["claude-ollama", true],
        ["codex", true],
        ["codex-oss", true],
        ["grok", false],
        ["opencode", false],
        ["pi", true],
      ],
    );
  });

  it("adds a coarse application hint only for the desktop runtime", async () => {
    const provider = createProvider({
      getAuthStatus: vi.fn(async () => ({
        installed: false,
        authenticated: false,
        enabled: false,
      })),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
      desktopRuntime: true,
      applicationDetector: () => true,
    });

    const response = await routes.request("/");

    expect(await response.json()).toEqual({
      providers: [
        expect.objectContaining({
          name: "claude",
          installed: false,
          applicationDetected: true,
        }),
      ],
    });
  });

  it("caches provider scans for repeated list requests", async () => {
    const provider = createProvider();
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const first = await routes.request("/");
    const second = await routes.request("/");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(provider.getAuthStatus).toHaveBeenCalledTimes(1);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(1);
  });

  it("rechecks a not-installed provider without holding up the list", async () => {
    let installed = false;
    let statusGate: Promise<void> | undefined;
    const getAuthStatus = vi.fn(async () => {
      await statusGate;
      return { installed, authenticated: installed, enabled: installed };
    });
    const provider = createProvider({ getAuthStatus });
    const routes = createProvidersRoutes({
      providers: [provider],
    });
    const named = async () =>
      (
        (await (await routes.request("/claude")).json()) as {
          provider: ProviderInfo;
        }
      ).provider.installed;
    const listed = async () =>
      (
        (await (await routes.request("/")).json()) as {
          providers: ProviderInfo[];
        }
      ).providers[0]?.installed;

    expect(await named()).toBe(false);
    expect(await named()).toBe(false);
    // Still missing: the status was asked again, the catalog was not.
    expect(getAuthStatus).toHaveBeenCalledTimes(2);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(1);

    const gate = deferred<void>();
    statusGate = gate.promise;
    installed = true;
    // The list answers from the retained row while the recheck is pending.
    expect(await listed()).toBe(false);
    statusGate = undefined;
    gate.resolve();
    await vi.waitFor(async () => expect(await listed()).toBe(true));
    expect(provider.getAvailableModels).toHaveBeenLastCalledWith({
      forceRefresh: true,
    });

    const statusReads = getAuthStatus.mock.calls.length;
    expect(await named()).toBe(true);
    expect(getAuthStatus).toHaveBeenCalledTimes(statusReads);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(2);
  });

  describe("after a failed model read", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => vi.useRealTimers());

    const setup = (initial: ProviderInfo["modelCatalog"]) => {
      const state = {
        catalog: initial,
        key: "cli-1",
        gate: undefined as Promise<void> | undefined,
      };
      const getAvailableModels = vi.fn(async () => {
        await state.gate;
        return [];
      });
      const routes = createProvidersRoutes({
        providers: [
          createProvider({
            getAvailableModels,
            getModelCatalogStatus: () => state.catalog,
            getModelCatalogCacheKey: () => state.key,
          }),
        ],
      });
      const read = async (path: string) => {
        const body = (await (await routes.request(path)).json()) as {
          provider?: ProviderInfo;
          providers?: ProviderInfo[];
        };
        return (body.provider ?? body.providers?.[0])?.modelCatalog;
      };
      return {
        state,
        getAvailableModels,
        listed: () => read("/"),
        named: () => read("/claude"),
      };
    };
    const live = { source: "live" as const };
    const fallback = { source: "fallback" as const };

    it.each(["list", "named"])(
      "retries fallback models a minute later without holding up the list (%s read first)",
      async (first) => {
        const { state, getAvailableModels, listed, named } = setup(fallback);
        await listed();
        await named();
        expect(getAvailableModels).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(60_000);
        const held = deferred<void>();
        state.gate = held.promise;
        if (first === "list") expect(await listed()).toEqual(fallback);
        const waiting = named();
        expect(await listed()).toEqual(fallback);
        state.catalog = live;
        held.resolve();
        expect(await waiting).toEqual(live);
        await vi.waitFor(async () => expect(await listed()).toEqual(live));
        expect(getAvailableModels).toHaveBeenCalledTimes(2);
      },
    );

    it("stops answering with the old row once the configuration changes", async () => {
      const { state, listed, named } = setup(fallback);
      await listed();
      vi.advanceTimersByTime(60_000);
      const held = deferred<void>();
      state.gate = held.promise;
      expect(await listed()).toEqual(fallback);

      state.key = "cli-2";
      state.gate = undefined;
      state.catalog = live;
      expect(await named()).toEqual(live);
      expect(await listed()).toEqual(live);
      held.resolve();
    });

    it("retries an older live list behind every read", async () => {
      const failed = { ...live, error: "timed out" };
      const { state, listed, named } = setup(failed);
      await listed();
      vi.advanceTimersByTime(60_000);
      const held = deferred<void>();
      state.gate = held.promise;
      expect(await named()).toEqual(failed);
      expect(await named()).toEqual(failed);
      state.catalog = live;
      held.resolve();
      await vi.waitFor(async () => expect(await named()).toEqual(live));
    });
  });

  it("shares retained results across clients without age or size eviction", async () => {
    const provider = createProvider({
      getAvailableModels: vi.fn(async () => [
        {
          id: "sonnet",
          name: "Sonnet",
          description: "x".repeat(5 * 1024 * 1024),
        },
      ]),
    });
    const routes = createProvidersRoutes({ providers: [provider] });
    expect(
      (await routes.request("/", { headers: { "User-Agent": "first-client" } }))
        .status,
    ).toBe(200);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 365 * 24 * 60 * 60_000);
    try {
      expect(
        (
          await routes.request("/claude", {
            headers: { "User-Agent": "second-client" },
          })
        ).status,
      ).toBe(200);
      expect((await routes.request("/")).status).toBe(200);
      expect(provider.getAuthStatus).toHaveBeenCalledTimes(1);
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("shares an in-flight scan between concurrent requests", async () => {
    const authStatus = deferred<AuthStatus>();
    const models = deferred<ModelInfo[]>();
    const provider = createProvider({
      getAuthStatus: vi.fn(() => authStatus.promise),
      getAvailableModels: vi.fn(() => models.promise),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const first = routes.request("/");
    const second = routes.request("/");
    await Promise.resolve();

    expect(provider.getAuthStatus).toHaveBeenCalledTimes(1);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(1);

    authStatus.resolve({
      installed: true,
      authenticated: true,
      enabled: true,
    });
    models.resolve([{ id: "sonnet", name: "Sonnet" }]);

    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
  });

  it("bypasses the cache when refresh is requested", async () => {
    const provider = createProvider({
      getAvailableModels: vi
        .fn()
        .mockResolvedValueOnce([{ id: "sonnet", name: "Sonnet" }])
        .mockResolvedValueOnce([{ id: "opus", name: "Opus" }]),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const cached = await routes.request("/");
    const refreshed = await routes.request("/?refresh=1");

    expect(cached.status).toBe(200);
    expect(refreshed.status).toBe(200);
    expect(provider.getAuthStatus).toHaveBeenCalledTimes(2);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(2);
    expect(provider.getAvailableModels).toHaveBeenNthCalledWith(1);
    expect(provider.getAvailableModels).toHaveBeenNthCalledWith(2, {
      forceRefresh: true,
    });

    const json = (await refreshed.json()) as { providers: Array<unknown> };
    expect(json.providers).toEqual([
      expect.objectContaining({
        name: "claude",
        models: [expect.objectContaining({ id: "opus", name: "Opus" })],
      }),
    ]);
  });

  it("reports the provenance of the models it returns", async () => {
    let fetchedAt = "2026-10-06T10:00:00.000Z";
    const provider = createProvider({
      getAvailableModels: vi.fn(async () => [{ id: "opus", name: "Opus" }]),
      getModelCatalogStatus: vi.fn(() => ({
        source: "live" as const,
        fetchedAt,
      })),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const first = (await (await routes.request("/claude")).json()) as {
      provider: { modelCatalog?: unknown };
    };
    expect(first.provider.modelCatalog).toEqual({
      source: "live",
      fetchedAt: "2026-10-06T10:00:00.000Z",
    });

    fetchedAt = "2026-10-06T10:05:00.000Z";
    const cached = (await (await routes.request("/claude")).json()) as {
      provider: { modelCatalog?: { fetchedAt?: string } };
    };
    expect(cached.provider.modelCatalog?.fetchedAt).toBe(
      "2026-10-06T10:00:00.000Z",
    );
    const refreshed = (await (
      await routes.request("/claude?refresh=1")
    ).json()) as { provider: { modelCatalog?: { fetchedAt?: string } } };
    expect(refreshed.provider.modelCatalog?.fetchedAt).toBe(
      "2026-10-06T10:05:00.000Z",
    );
  });

  it("omits provenance for providers that do not report it", async () => {
    const routes = createProvidersRoutes({ providers: [createProvider()] });
    const json = (await (await routes.request("/claude")).json()) as {
      provider: Record<string, unknown>;
    };
    expect(json.provider).not.toHaveProperty("modelCatalog");
  });

  it("lets a forced refresh supersede older ordinary work", async () => {
    const ordinaryModels = deferred<ModelInfo[]>();
    const refreshedModels = deferred<ModelInfo[]>();
    const ingestModels = vi.fn();
    const provider = createProvider({
      getAvailableModels: vi
        .fn()
        .mockImplementationOnce(() => ordinaryModels.promise)
        .mockImplementationOnce(() => refreshedModels.promise),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
      modelInfoService: { ingestModels },
    });

    const ordinary = routes.request("/claude");
    await vi.waitFor(() =>
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(1),
    );
    const forced = routes.request("/claude?refresh=1");
    await vi.waitFor(() =>
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(2),
    );

    refreshedModels.resolve([{ id: "opus", name: "Opus" }]);
    const forcedJson = (await (await forced).json()) as {
      provider: ProviderInfo;
    };
    ordinaryModels.resolve([{ id: "sonnet", name: "Sonnet" }]);
    const ordinaryJson = (await (await ordinary).json()) as {
      provider: ProviderInfo;
    };

    expect(forcedJson.provider.models).toMatchObject([
      { id: "opus", name: "Opus" },
    ]);
    expect(ordinaryJson.provider.models).toMatchObject([
      { id: "opus", name: "Opus" },
    ]);
    const cachedJson = (await (await routes.request("/claude")).json()) as {
      provider: ProviderInfo;
    };
    expect(cachedJson.provider.models).toMatchObject([
      { id: "opus", name: "Opus" },
    ]);
    expect(ingestModels).toHaveBeenCalledTimes(1);
    expect(ingestModels).toHaveBeenCalledWith("claude", [
      expect.objectContaining({ id: "opus", name: "Opus" }),
    ]);
  });

  it("keeps newer provider state when superseded work fails late", async () => {
    const ordinaryModels = deferred<ModelInfo[]>();
    const refreshedModels = deferred<ModelInfo[]>();
    const provider = createProvider({
      getAvailableModels: vi
        .fn()
        .mockImplementationOnce(() => ordinaryModels.promise)
        .mockImplementationOnce(() => refreshedModels.promise),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const ordinary = routes.request("/claude");
    await vi.waitFor(() =>
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(1),
    );
    const forced = routes.request("/claude?refresh=1");
    await vi.waitFor(() =>
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(2),
    );

    refreshedModels.resolve([{ id: "opus", name: "Opus" }]);
    expect((await forced).status).toBe(200);
    ordinaryModels.reject(new Error("old probe failed"));
    const ordinaryJson = (await (await ordinary).json()) as {
      provider: ProviderInfo;
    };

    expect(ordinaryJson.provider.models).toMatchObject([
      { id: "opus", name: "Opus" },
    ]);
    expect((await routes.request("/claude")).status).toBe(200);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(2);
  });

  it("coalesces forced refreshes and lets ordinary callers join them", async () => {
    const refreshedModels = deferred<ModelInfo[]>();
    const provider = createProvider({
      getAvailableModels: vi
        .fn()
        .mockResolvedValueOnce([{ id: "sonnet", name: "Sonnet" }])
        .mockImplementationOnce(() => refreshedModels.promise),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });
    await routes.request("/claude");

    const firstForced = routes.request("/claude?refresh=1");
    await vi.waitFor(() =>
      expect(provider.getAvailableModels).toHaveBeenCalledTimes(2),
    );
    const secondForced = routes.request("/claude?refresh=1");
    const ordinary = routes.request("/claude");
    await Promise.resolve();

    expect(provider.getAvailableModels).toHaveBeenCalledTimes(2);
    refreshedModels.resolve([{ id: "opus", name: "Opus" }]);
    const responses = await Promise.all([firstForced, secondForced, ordinary]);
    const rows = await Promise.all(
      responses.map(async (response) => {
        const body = (await response.json()) as { provider: ProviderInfo };
        return body.provider.models;
      }),
    );
    expect(rows).toMatchObject([
      [{ id: "opus", name: "Opus" }],
      [{ id: "opus", name: "Opus" }],
      [{ id: "opus", name: "Opus" }],
    ]);
  });

  it("reuses list-request cache for a provider detail request", async () => {
    const provider = createProvider();
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const list = await routes.request("/");
    const detail = await routes.request("/claude");

    expect(list.status).toBe(200);
    expect(detail.status).toBe(200);
    expect(provider.getAuthStatus).toHaveBeenCalledTimes(1);
    expect(provider.getAvailableModels).toHaveBeenCalledTimes(1);
  });

  it("keeps disabled providers out of collection and named routes", async () => {
    const claude = createProvider();
    const codexUsage = vi.fn(async () => null);
    const codex = createProvider({
      name: "codex",
      displayName: "Codex",
      getSubscriptionUsage: codexUsage,
    });
    const routes = createProvidersRoutes({
      providers: [claude, codex],
      enabledProviders: ["claude"],
    });

    const list = await routes.request("/");
    const detail = await routes.request("/codex");
    const usage = await routes.request("/codex/subscription-usage");

    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      providers: [expect.objectContaining({ name: "claude" })],
    });
    expect(detail.status).toBe(404);
    expect(usage.status).toBe(404);
    expect(codex.getAuthStatus).not.toHaveBeenCalled();
    expect(codex.getAvailableModels).not.toHaveBeenCalled();
    expect(codexUsage).not.toHaveBeenCalled();
  });

  it("invalidates cached model projection when its settings key changes", async () => {
    let selected = false;
    const provider = createProvider({
      getModelCatalogCacheKey: () => String(selected),
      getAvailableModels: vi.fn(async () => [
        { id: "opus", name: "Opus" },
        ...(selected
          ? [
              {
                id: "claude-opus-4-8",
                name: "Opus 4.8",
                catalogGroup: "additional" as const,
              },
            ]
          : []),
      ]),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    await routes.request("/");
    selected = true;
    const response = await routes.request("/");
    const json = (await response.json()) as {
      providers: Array<{ models: ModelInfo[] }>;
    };

    expect(provider.getAvailableModels).toHaveBeenCalledTimes(2);
    expect(json.providers[0]?.models).toContainEqual(
      expect.objectContaining({
        id: "claude-opus-4-8",
        catalogGroup: "additional",
      }),
    );
  });

  it("serializes provider-maintained opt-in model choices", async () => {
    const provider = createProvider({
      getAdditionalModelOptions: () => [
        {
          id: "claude-opus-4-8",
          name: "Opus 4.8",
          catalogGroup: "additional",
        },
      ],
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const response = await routes.request("/");
    const json = (await response.json()) as { providers: Array<unknown> };

    expect(json.providers).toEqual([
      expect.objectContaining({
        additionalModelOptions: [
          {
            id: "claude-opus-4-8",
            name: "Opus 4.8",
            catalogGroup: "additional",
          },
        ],
      }),
    ]);
  });

  it("serializes active-turn steering capability flags", async () => {
    const provider = createProvider({
      supportsSteering: true,
      supportsSteerNow: true,
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const response = await routes.request("/");
    const json = (await response.json()) as { providers: Array<unknown> };

    expect(json.providers).toEqual([
      expect.objectContaining({
        supportsSteering: true,
        supportsSteerNow: true,
      }),
    ]);
  });

  it("serializes prompt-cache keepalive capability", async () => {
    const provider = createProvider({
      promptCacheKeepalive: {
        supportsNoContextPollutionNudge: true,
        defaultMode: "auto",
        defaultInactivityMinutes: 40,
      },
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const response = await routes.request("/");
    const json = (await response.json()) as { providers: Array<unknown> };

    expect(json.providers).toEqual([
      expect.objectContaining({
        name: "claude",
        promptCacheKeepalive: {
          supportsNoContextPollutionNudge: true,
          defaultMode: "auto",
          defaultInactivityMinutes: 40,
        },
      }),
    ]);
  });

  it("serializes launch-time compact percentage capability", async () => {
    const provider = createProvider({
      supportsLaunchCompactPercentOverride: true,
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const response = await routes.request("/");
    const json = (await response.json()) as { providers: Array<unknown> };

    expect(json.providers).toEqual([
      expect.objectContaining({
        name: "claude",
        supportsLaunchCompactPercentOverride: true,
      }),
    ]);
  });

  it("includes provider login command hints", async () => {
    const provider = createProvider({
      getAuthStatus: vi.fn(async () => ({
        installed: true,
        authenticated: false,
        enabled: false,
        loginCommand:
          '& "C:\\Users\\me\\AppData\\Local\\Claude\\claude.exe" auth login --claudeai',
      })),
    });
    const routes = createProvidersRoutes({
      providers: [provider],
    });

    const response = await routes.request("/");

    expect(response.status).toBe(200);
    const json = (await response.json()) as { providers: Array<unknown> };
    expect(json.providers).toEqual([
      expect.objectContaining({
        name: "claude",
        loginCommand:
          '& "C:\\Users\\me\\AppData\\Local\\Claude\\claude.exe" auth login --claudeai',
      }),
    ]);
  });

  it("caches normalized subscription usage and refreshes on demand", async () => {
    const getSubscriptionUsage = vi.fn(async () => ({
      provider: "claude" as const,
      fetchedAt: "2026-07-29T00:00:00.000Z",
      windows: [
        {
          id: "weekly",
          usedPercent: 72,
          windowDurationMinutes: 10_080,
          scope: { type: "provider" as const },
        },
      ],
    }));
    const provider = createProvider({ getSubscriptionUsage });
    const routes = createProvidersRoutes({
      providers: [provider],
      usageCacheTtlMs: 60_000,
    });

    const first = await routes.request("/claude/subscription-usage");
    const cached = await routes.request("/claude/subscription-usage");
    const refreshed = await routes.request(
      "/claude/subscription-usage?refresh=1",
    );

    expect(first.status).toBe(200);
    expect(cached.status).toBe(200);
    expect(refreshed.status).toBe(200);
    expect(getSubscriptionUsage).toHaveBeenCalledTimes(2);
    expect(await refreshed.json()).toEqual({
      usage: expect.objectContaining({
        provider: "claude",
        windows: [expect.objectContaining({ usedPercent: 72 })],
      }),
    });
  });

  it("returns null usage when a provider has no supported read path", async () => {
    const routes = createProvidersRoutes({
      providers: [createProvider()],
    });

    const response = await routes.request("/claude/subscription-usage");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ usage: null });
  });
});
