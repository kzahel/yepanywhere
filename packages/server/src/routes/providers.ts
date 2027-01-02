import type {
  ProviderDescriptor,
  ProviderInfo,
  ProviderName,
  ProviderSubscriptionUsage,
} from "@yep-anywhere/shared";
import { providerSupportsBoundedTurnSearch } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { detectDesktopProviderApplication } from "../desktop/providerDetection.js";
import { SourceVersionedSingleFlight } from "../lib/sourceVersionedSingleFlight.js";
import { getAllProviders } from "../sdk/providers/index.js";
import { shouldRetryModelCatalog } from "../sdk/providers/model-catalog-status.js";
import type {
  AgentProvider,
  ProviderLoginLaunch,
} from "../sdk/providers/types.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import { readProviderSubscriptionUsage } from "../services/provider-subscription-usage-reader.js";
import { getProviderImageSizing } from "../services/image-preparation.mjs";
import {
  ProviderLoginError,
  ProviderLoginService,
} from "../services/ProviderLoginService.js";

interface ProviderRouteDeps {
  modelInfoService?: Pick<ModelInfoService, "ingestModels">;
  /** If non-empty, only these provider names are exposed. */
  enabledProviders?: string[];
  /** Provider instances, injectable for route tests. */
  providers?: AgentProvider[];
  /** Provider subscription usage cache TTL in ms. */
  usageCacheTtlMs?: number;
  /** Whether this route belongs to the bundled desktop runtime. */
  desktopRuntime?: boolean;
  /** Injectable coarse application detector for desktop route tests. */
  applicationDetector?: (provider: ProviderName) => boolean;
  /** Provider sign-in runner, injectable for route tests. */
  loginService?: ProviderLoginService;
}

interface ProviderInfoCacheValue {
  catalogCacheKey?: string;
  info: ProviderInfo;
  /** When the provider answered, on this process's clock. */
  readAt: number;
}

interface ProviderInfoGeneration {
  nextGeneration: number;
  current?: {
    sourceVersion: string;
    catalogCacheKey?: string;
    forced: boolean;
    inFlight: boolean;
  };
}

/**
 * Creates provider-related API routes.
 *
 * GET /api/providers - Get all providers with their auth status
 * GET /api/providers/:name - Get specific provider status
 */
export function createProvidersRoutes(deps: ProviderRouteDeps = {}): Hono {
  const routes = new Hono();
  const loginService = deps.loginService ?? new ProviderLoginService();
  const providerInfoOwner = new SourceVersionedSingleFlight<
    ProviderName,
    ProviderInfoCacheValue
  >({
    // One accepted catalog per registered provider, replaced on explicit refresh
    // or configuration change. A large catalog must not make every new tab
    // repeat discovery merely because it exceeded a shared byte budget.
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    estimateBytes: (value) => Buffer.byteLength(JSON.stringify(value)),
  });
  const providerInfoGenerations = new Map<
    ProviderName,
    ProviderInfoGeneration
  >();
  const installRechecks = new Map<ProviderName, Promise<boolean>>();
  /** Rows with a failed model read, still answering while its retry runs. */
  const catalogRetries = new Map<ProviderName, ProviderInfoCacheValue>();
  /**
   * A retained "not installed" row is never served unchecked: a CLI installed
   * or repaired outside YA changes no cache key. Providers answer a missing
   * CLI from PATH lookups alone, so this costs far less than discovery.
   */
  const isInstalledNow = (provider: AgentProvider): Promise<boolean> => {
    const providerName = provider.name as ProviderName;
    let pending = installRechecks.get(providerName);
    if (!pending) {
      pending = provider
        .getAuthStatus()
        .then(
          (status) => status.installed,
          () => false,
        )
        .finally(() => installRechecks.delete(providerName));
      installRechecks.set(providerName, pending);
    }
    return pending;
  };
  const getExposedProviders = (): AgentProvider[] => {
    const providers = deps.providers ?? getAllProviders();
    if (!deps.enabledProviders || deps.enabledProviders.length === 0) {
      return providers;
    }
    const enabled = new Set(deps.enabledProviders);
    return providers.filter((provider) => enabled.has(provider.name));
  };
  const getExposedProvider = (name: string): AgentProvider | undefined =>
    getExposedProviders().find((provider) => provider.name === name);

  const readProviderInfo = async (
    provider: AgentProvider,
    providerName: ProviderName,
    forceRefresh: boolean,
  ): Promise<ProviderInfoCacheValue> => {
    const [authStatus, models] = await Promise.all([
      provider.getAuthStatus(),
      forceRefresh
        ? provider.getAvailableModels({ forceRefresh: true })
        : provider.getAvailableModels(),
    ]);
    return {
      catalogCacheKey: provider.getModelCatalogCacheKey?.(),
      readAt: Date.now(),
      info: {
        name: provider.name,
        displayName: provider.displayName,
        installed: authStatus.installed,
        ...(deps.desktopRuntime &&
        (providerName === "claude" || providerName === "codex")
          ? {
              applicationDetected: (
                deps.applicationDetector ?? detectDesktopProviderApplication
              )(providerName),
            }
          : {}),
        authenticated: authStatus.authenticated,
        enabled: authStatus.enabled,
        expiresAt: authStatus.expiresAt?.toISOString(),
        user: authStatus.user,
        loginCommand: authStatus.loginCommand,
        ...(provider.getLoginLaunch
          ? {
              supportsInAppLogin: true,
              supportsHostTerminalLogin: loginService.supportsHostTerminal(),
            }
          : {}),
        models: models.map((model) => ({
          ...model,
          imageSizing: getProviderImageSizing(
            providerName,
            model.resolvedModel ?? model.id,
          ),
        })),
        modelCatalog: provider.getModelCatalogStatus?.(),
        additionalModelOptions: provider.getAdditionalModelOptions?.(),
        imageSizing: getProviderImageSizing(provider.name),
        supportsPermissionMode: provider.supportsPermissionMode,
        supportsThinkingToggle: provider.supportsThinkingToggle,
        supportsSlashCommands: provider.supportsSlashCommands,
        supportsSteering: provider.supportsSteering,
        supportsSteerNow: provider.supportsSteerNow,
        steering: provider.steering,
        supportsRecaps: provider.supportsRecaps,
        supportsNativeRecaps: provider.supportsNativeRecaps,
        supportsNativePromptSuggestions:
          provider.supportsNativePromptSuggestions,
        supportsNativeCompactThreshold: provider.supportsNativeCompactThreshold,
        supportsLaunchCompactPercentOverride:
          provider.supportsLaunchCompactPercentOverride,
        promptCacheKeepalive: provider.promptCacheKeepalive,
        supportsForkSession: typeof provider.forkSession === "function",
        supportsBoundedTurnSearch:
          provider.name === "pi" ||
          providerSupportsBoundedTurnSearch(provider.name),
      } satisfies ProviderInfo,
    };
  };

  /** The retained row for the provider's current configuration, if any. */
  const acceptedRow = (
    providerName: ProviderName,
    catalogCacheKey: string | undefined,
  ): ProviderInfoCacheValue | undefined => {
    const row = providerInfoOwner.getAccepted(providerName)?.value;
    return row?.catalogCacheKey === catalogCacheKey ? row : undefined;
  };

  /** Discover again, leaving the row to answer reads that must not wait. */
  const retryCatalog = (
    provider: AgentProvider,
    row: ProviderInfoCacheValue,
  ): Promise<ProviderInfo> => {
    const providerName = provider.name as ProviderName;
    catalogRetries.set(providerName, row);
    return getProviderInfo(provider, true).finally(() => {
      if (catalogRetries.get(providerName) === row) {
        catalogRetries.delete(providerName);
      }
    });
  };

  /**
   * What a retained row still answers, or undefined when the provider must be
   * discovered again because its missing CLI turns out to be installed. A model
   * read that failed a while ago is retried; only a caller that can wait, and
   * would otherwise get the built-in list, waits for it.
   */
  const retainedInfo = async (
    provider: AgentProvider,
    row: ProviderInfoCacheValue,
    installRecheck: "await" | "background",
  ): Promise<ProviderInfo | undefined> => {
    if (row.info.installed) {
      if (!shouldRetryModelCatalog(row.info, row.readAt)) return row.info;
      const retry = retryCatalog(provider, row);
      if (
        installRecheck === "await" &&
        row.info.modelCatalog?.source === "fallback"
      ) {
        return retry;
      }
      void retry.catch(() => {});
      return row.info;
    }
    if (installRecheck === "background") {
      // The list must not wait on one missing CLI; a later read
      // sees what this recheck finds.
      void getProviderInfo(provider, false).catch(() => {});
      return row.info;
    }
    return (await isInstalledNow(provider)) ? undefined : row.info;
  };

  /** Start the generation later callers join, synchronously with the lookup. */
  const admitGeneration = (
    admission: ProviderInfoGeneration,
    providerName: ProviderName,
    catalogCacheKey: string | undefined,
    forced: boolean,
  ): NonNullable<ProviderInfoGeneration["current"]> => {
    if (forced) {
      providerInfoOwner.invalidate(providerName);
    }
    const generationNumber = ++admission.nextGeneration;
    const generation = {
      sourceVersion: `${generationNumber}\0${catalogCacheKey ?? ""}`,
      catalogCacheKey,
      forced,
      inFlight: true,
    };
    admission.current = generation;
    return generation;
  };

  const getProviderInfo = async (
    provider: AgentProvider,
    forceRefresh: boolean,
    installRecheck: "await" | "background" = "await",
  ): Promise<ProviderInfo> => {
    const providerName = provider.name as ProviderName;
    const admission = providerInfoGenerations.get(providerName) ?? {
      nextGeneration: 0,
    };
    providerInfoGenerations.set(providerName, admission);
    let requireForce = forceRefresh;
    const retrying = catalogRetries.get(providerName);
    if (
      retrying &&
      !forceRefresh &&
      (installRecheck === "background" ||
        retrying.info.modelCatalog?.source === "live") &&
      retrying.catalogCacheKey === provider.getModelCatalogCacheKey?.()
    ) {
      return retrying.info;
    }

    for (;;) {
      const catalogCacheKey = provider.getModelCatalogCacheKey?.();
      let generation = admission.current;
      const canJoinCurrent =
        generation?.inFlight === true &&
        generation.catalogCacheKey === catalogCacheKey &&
        (!requireForce || generation.forced);

      if (!canJoinCurrent) {
        if (!requireForce) {
          const row = acceptedRow(providerName, catalogCacheKey);
          if (row) {
            const info = await retainedInfo(provider, row, installRecheck);
            if (info) return info;
            // Rediscover, unless another caller replaced the row meanwhile.
            requireForce =
              providerInfoOwner.getAccepted(providerName)?.value === row;
            continue;
          }
        }

        generation = admitGeneration(
          admission,
          providerName,
          catalogCacheKey,
          requireForce,
        );
      }
      if (!generation) {
        throw new Error(
          `Failed to admit provider info work for ${providerName}`,
        );
      }

      const sourceVersion = generation.sourceVersion;
      try {
        const result = await providerInfoOwner.run({
          key: providerName,
          sourceVersion,
          compute: () =>
            readProviderInfo(provider, providerName, generation.forced),
          isCurrent: (candidate) =>
            admission.current?.sourceVersion === candidate &&
            provider.getModelCatalogCacheKey?.() === generation.catalogCacheKey,
        });
        if (admission.current?.sourceVersion === sourceVersion) {
          admission.current.inFlight = false;
        }
        if (result.status === "computed") {
          deps.modelInfoService?.ingestModels(
            providerName,
            result.value.info.models ?? [],
          );
        }
        if (result.status !== "stale") return result.value.info;
      } catch (error) {
        if (admission.current?.sourceVersion === sourceVersion) {
          admission.current.inFlight = false;
          throw error;
        }
      }

      // Newer forced work superseded this request. Follow that generation so a
      // legacy complete-response caller never publishes or receives old facts.
      requireForce = false;
    }
  };

  const isRefreshRequest = (c: Context) =>
    c.req.query("refresh") === "true" ||
    c.req.query("refresh") === "1" ||
    c.req.header("cache-control")?.toLowerCase().includes("no-cache") === true;

  const getSubscriptionUsage = (
    provider: AgentProvider,
    forceRefresh: boolean,
  ): Promise<ProviderSubscriptionUsage | null> =>
    readProviderSubscriptionUsage(provider, {
      forceRefresh,
      ttlMs: deps.usageCacheTtlMs,
      loadModels: async () => {
        const info = await getProviderInfo(provider, false);
        return info.authenticated ? (info.models ?? []) : null;
      },
    });

  // GET /api/providers - Get all available providers with auth status and models
  routes.get("/", async (c) => {
    const forceRefresh = isRefreshRequest(c);
    const providerInfos: ProviderInfo[] = await Promise.all(
      getExposedProviders().map((provider) =>
        getProviderInfo(provider, forceRefresh, "background"),
      ),
    );

    return c.json({ providers: providerInfos });
  });

  // Enumeration must not wait for any provider's runtime or account probes.
  routes.get("/descriptors", (c) => {
    const providers: ProviderDescriptor[] = getExposedProviders().map(
      ({ name, displayName }) => ({ name, displayName }),
    );
    return c.json({ providers });
  });

  // GET /api/providers/:name/subscription-usage - normalized account limits
  routes.get("/:name/subscription-usage", async (c) => {
    const forceRefresh = isRefreshRequest(c);
    const name = c.req.param("name");
    const provider = getExposedProvider(name);

    if (!provider) {
      return c.json({ error: "Provider not found" }, 404);
    }

    const usage = await getSubscriptionUsage(provider, forceRefresh);
    return c.json({ usage });
  });

  // GET /api/providers/:name - Get specific provider status with models
  routes.get("/:name", async (c) => {
    const forceRefresh = isRefreshRequest(c);
    const name = c.req.param("name");
    const provider = getExposedProvider(name);

    if (!provider) {
      return c.json({ error: "Provider not found" }, 404);
    }

    const providerInfo = await getProviderInfo(provider, forceRefresh);
    return c.json({ provider: providerInfo });
  });

  const resolveLoginLaunch = async (
    c: Context,
  ): Promise<
    | { provider: AgentProvider; launch: ProviderLoginLaunch }
    | { response: Response }
  > => {
    const provider = getExposedProvider(c.req.param("name") ?? "");
    if (!provider?.getLoginLaunch) {
      return {
        response: c.json({ error: "Provider has no sign-in" }, 404),
      };
    }
    const launch = await provider.getLoginLaunch();
    if (!launch) {
      return {
        response: c.json({ error: "Provider CLI is not installed" }, 409),
      };
    }
    return { provider, launch };
  };

  const loginErrorResponse = (c: Context, error: unknown) => {
    if (error instanceof ProviderLoginError) {
      return c.json({ error: error.message }, error.status);
    }
    throw error;
  };

  // GET /api/providers/:name/login - current or recently finished sign-in
  routes.get("/:name/login", (c) => {
    const name = c.req.param("name") as ProviderName;
    return c.json({ flow: loginService.get(name) });
  });

  // POST /api/providers/:name/login - start a sign-in relayed through YA
  routes.post("/:name/login", async (c) => {
    const resolved = await resolveLoginLaunch(c);
    if ("response" in resolved) return resolved.response;
    const name = resolved.provider.name as ProviderName;
    return c.json({ flow: loginService.start(name, resolved.launch) });
  });

  // POST /api/providers/:name/login/code - paste back an authorization code
  routes.post("/:name/login/code", async (c) => {
    const name = c.req.param("name") as ProviderName;
    const body = (await c.req.json().catch(() => null)) as {
      flowId?: unknown;
      code?: unknown;
    } | null;
    if (typeof body?.flowId !== "string" || typeof body.code !== "string") {
      return c.json({ error: "flowId and code are required" }, 400);
    }
    try {
      return c.json({
        flow: loginService.submitCode(name, body.flowId, body.code),
      });
    } catch (error) {
      return loginErrorResponse(c, error);
    }
  });

  // DELETE /api/providers/:name/login?flowId= - stop a running sign-in
  routes.delete("/:name/login", (c) => {
    const name = c.req.param("name") as ProviderName;
    const flowId = c.req.query("flowId");
    return c.json({ flow: loginService.cancel(name, flowId) });
  });

  // POST /api/providers/:name/login/terminal - sign in on the host's desktop
  routes.post("/:name/login/terminal", async (c) => {
    const resolved = await resolveLoginLaunch(c);
    if ("response" in resolved) return resolved.response;
    try {
      loginService.openHostTerminal(resolved.launch);
      return c.json({ ok: true });
    } catch (error) {
      return loginErrorResponse(c, error);
    }
  });

  return routes;
}
