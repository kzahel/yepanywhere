import type { ModelCatalogStatus, ProviderInfo } from "@yep-anywhere/shared";

/** How long a failed live read answers before the next read tries again. */
export const MODEL_CATALOG_RETRY_MS = 60_000;

/**
 * Whether a signed-in provider's last live read failed, leaving a built-in
 * list or an older live one, long enough ago to try again.
 */
export function shouldRetryModelCatalog(
  info: Pick<ProviderInfo, "installed" | "authenticated" | "modelCatalog">,
  readAt: number,
): boolean {
  const { installed, authenticated, modelCatalog } = info;
  return (
    installed &&
    authenticated &&
    (modelCatalog?.source === "fallback" ||
      (modelCatalog?.source === "live" && modelCatalog.error !== undefined)) &&
    Date.now() - readAt >= MODEL_CATALOG_RETRY_MS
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
