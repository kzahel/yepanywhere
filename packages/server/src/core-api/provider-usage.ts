import type { ProviderSubscriptionUsage } from "@yep-anywhere/shared";
import type { AgentProvider } from "../sdk/providers/types.js";
import {
  lastObservedSubscriptionUsage,
  readProviderSubscriptionUsage,
} from "../services/provider-subscription-usage-reader.js";
import { CoreApiError } from "./errors.js";
import {
  type ApiProviderUsage,
  providerUsageSchema,
} from "./provider-usage-contracts.js";

/**
 * Read on request through the provider's own SDK or app-server protocol.
 * Antigravity is deliberately absent: an API caller polling limits must never
 * cause `agy` to be queried, so it reports only what YA already observed.
 */
const LIVE_PROVIDERS = new Set(["claude", "codex"]);
const OBSERVED_PROVIDERS = new Set(["antigravity"]);

type UsageItem = ApiProviderUsage["items"][number];

export type ApiUsageProvider = Pick<AgentProvider, "name"> &
  Partial<Pick<AgentProvider, "getAvailableModels" | "getSubscriptionUsage">>;

function observed(
  usage: ProviderSubscriptionUsage,
  source: NonNullable<UsageItem["source"]>,
): Omit<UsageItem, "provider"> {
  return {
    status: "observed",
    source,
    observedAt: usage.fetchedAt,
    windows: usage.windows.map(({ scope, ...window }) => ({
      id: window.id,
      usedPercent: window.usedPercent,
      remainingPercent: Math.max(0, 100 - window.usedPercent),
      windowMinutes: window.windowDurationMinutes,
      resetsAt: window.resetsAt,
      estimated: window.estimated,
      ...(scope.type === "models"
        ? { label: scope.label, models: scope.modelIds }
        : { category: scope.category }),
    })),
  };
}

async function readItem(
  provider: ApiUsageProvider,
): Promise<Omit<UsageItem, "provider">> {
  if (OBSERVED_PROVIDERS.has(provider.name)) {
    const last = await lastObservedSubscriptionUsage(provider);
    return last ? observed(last, "last-observed") : { status: "not-observed" };
  }
  if (!LIVE_PROVIDERS.has(provider.name)) return { status: "unsupported" };
  const usage = await readProviderSubscriptionUsage(provider, {
    loadModels: async () => (await provider.getAvailableModels?.()) ?? [],
  }).catch(() => null);
  return usage ? observed(usage, "live") : { status: "unavailable" };
}

/** Direct-login subscription limits; AAR account limits are in selection. */
export async function readProviderUsage(
  providers: readonly ApiUsageProvider[],
  requested: UsageItem["provider"] | undefined,
): Promise<ApiProviderUsage> {
  const selected = providers.filter(({ name }) =>
    requested
      ? name === requested
      : LIVE_PROVIDERS.has(name) || OBSERVED_PROVIDERS.has(name),
  );
  if (requested && selected.length === 0)
    throw new CoreApiError(
      "invalid_request",
      "Provider is not configured on this server",
      400,
    );
  return providerUsageSchema.parse({
    items: await Promise.all(
      selected.map(async (provider) => ({
        provider: provider.name,
        ...(await readItem(provider)),
      })),
    ),
  });
}
