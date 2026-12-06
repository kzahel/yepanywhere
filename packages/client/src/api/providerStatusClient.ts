import type { ProviderInfo, ProviderName } from "@yep-anywhere/shared";
import type { ClientSummarySourceKey } from "../lib/clientSummaryStore";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";

/**
 * Provider status reads addressed to one source. A probe, and the named
 * rechecks that follow it, keep asking the host whose cache they fill even
 * when the user switches hosts before they run.
 */
function sourceFetch<T>(
  sourceKey: ClientSummarySourceKey,
  path: string,
  refresh: boolean | undefined,
): Promise<T> {
  return getSourceRuntimeRegistry()
    .getOrCreateSourceRuntime(sourceKey)
    .transport.fetch<T>(
      path,
      refresh ? { headers: { "Cache-Control": "no-cache" } } : undefined,
    );
}

export function fetchSourceProviders(
  sourceKey: ClientSummarySourceKey,
  options?: { refresh?: boolean },
): Promise<{ providers: ProviderInfo[] }> {
  return sourceFetch(
    sourceKey,
    options?.refresh ? "/providers?refresh=1" : "/providers",
    options?.refresh,
  );
}

/**
 * Fetch one provider's status and model catalog.
 *
 * The aggregate `/providers` request waits for every exposed provider, so a
 * slow unselected provider delays the selected one. This route resolves the
 * selected provider on its own; the server coalesces it with any aggregate
 * request already probing that provider.
 */
export function fetchSourceProvider(
  sourceKey: ClientSummarySourceKey,
  provider: ProviderName,
  options?: { refresh?: boolean },
): Promise<{ provider: ProviderInfo }> {
  return sourceFetch(
    sourceKey,
    `/providers/${encodeURIComponent(provider)}${
      options?.refresh ? "?refresh=1" : ""
    }`,
    options?.refresh,
  );
}
