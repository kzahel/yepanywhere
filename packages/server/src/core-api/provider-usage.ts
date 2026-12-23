import type { ProviderSubscriptionUsage } from "@yep-anywhere/shared";
import { z } from "zod";
import type { AgentProvider } from "../sdk/providers/types.js";
import {
  lastObservedSubscriptionUsage,
  readProviderSubscriptionUsage,
} from "../services/provider-subscription-usage-reader.js";
import { CoreApiError } from "./errors.js";
import { launchProvider, usageWindowFields } from "./selection-contracts.js";

/**
 * Read on request through the provider's own SDK or app-server protocol.
 * Antigravity is deliberately absent: an API caller polling limits must never
 * cause `agy` to be queried, so it reports only what YA already observed.
 */
const LIVE_PROVIDERS = new Set(["claude", "codex"]);
const OBSERVED_PROVIDERS = new Set(["antigravity"]);

export const usageQueryFields = z
  .object({
    provider: launchProvider
      .optional()
      .describe(
        "Configured provider. Omit for every configured provider that can report subscription limits.",
      ),
  })
  .strict();

export const providerUsageSchema = z.object({
  items: z.array(
    z.object({
      provider: launchProvider,
      status: z
        .enum(["observed", "not-observed", "unavailable", "unsupported"])
        .describe(
          "observed: windows are present. not-observed: YA has no reading yet and this request does not start one. unavailable: the direct login has no subscription limits or could not be read. unsupported: this provider cannot report limits. Only observed says anything about capacity.",
        ),
      source: z
        .enum(["live", "last-observed"])
        .optional()
        .describe(
          "live: read for this request or within the last minute. last-observed: the latest reading YA made for its own UI, of any age; windows marked estimated are brought up to now.",
        ),
      observedAt: z.string().optional(),
      windows: z
        .array(
          z.object({
            id: z.string(),
            ...usageWindowFields,
            estimated: z
              .literal(true)
              .optional()
              .describe(
                "Projected from local token counts since observedAt, not reported by the provider.",
              ),
            label: z.string().optional(),
            models: z
              .array(z.string())
              .optional()
              .describe(
                "Model ids this limit applies to. Absent: the whole account, or the category when present.",
              ),
            category: z.literal("oauthApps").optional(),
          }),
        )
        .optional(),
    }),
  ),
});
export type ApiProviderUsage = z.infer<typeof providerUsageSchema>;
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
