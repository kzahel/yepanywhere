import type { ModelCatalogStatus, ProviderInfo } from "@yep-anywhere/shared";

/** How long a failed live read answers before the next read tries again. */
export const MODEL_CATALOG_RETRY_MS = 60_000;

/**
 * Whether a built-in list stands in for a signed-in provider's own, and the
 * failure behind it is old enough to try again.
 */
export function shouldRetryModelCatalog(
  info: Pick<ProviderInfo, "installed" | "authenticated" | "modelCatalog">,
  now = Date.now(),
): boolean {
  const { installed, authenticated, modelCatalog } = info;
  return (
    installed &&
    authenticated &&
    modelCatalog?.source === "fallback" &&
    now - Date.parse(modelCatalog.fetchedAt ?? "1970-01-01") >=
      MODEL_CATALOG_RETRY_MS
  );
}

/** Bounded, user-displayable reason a live model read failed. */
export function modelCatalogError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

export function liveModelCatalog(error?: string): ModelCatalogStatus {
  return {
    source: "live",
    fetchedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  };
}

export function fallbackModelCatalog(error?: string): ModelCatalogStatus {
  return {
    source: "fallback",
    fetchedAt: new Date().toISOString(),
    ...(error ? { error } : {}),
  };
}
