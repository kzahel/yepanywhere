import type { AgentProvider } from "../sdk/providers/types.js";
import type { ModelSettings } from "./SessionActivationCoordinator.js";

/**
 * Pure gate for the per-model compact-early threshold (task 029): true when a
 * valid percent (1–99) and a known context window put live usage at or over
 * the token threshold (percent% × window). Anything unknown or out of range
 * yields false — the trigger never fires on missing usage. Semantics are
 * "current usage already crosses the threshold", not a prediction of the next
 * turn's size.
 */
export function crossesCompactThreshold(
  percent: number | undefined,
  contextWindow: number | undefined,
  inputTokens: number | undefined,
): boolean {
  if (typeof percent !== "number" || percent <= 0 || percent >= 100) {
    return false;
  }
  if (typeof contextWindow !== "number" || contextWindow <= 0) return false;
  if (typeof inputTokens !== "number" || !Number.isFinite(inputTokens)) {
    return false;
  }
  return inputTokens >= (percent / 100) * contextWindow;
}

export function resolveNativeCompactTokenLimit(
  provider:
    | Pick<AgentProvider, "supportsNativeCompactThreshold">
    | null
    | undefined,
  settings:
    | Pick<
        ModelSettings,
        | "compactAtContextPercent"
        | "compactAtContextWindow"
        | "forceYaOrchestratedCompaction"
      >
    | undefined,
): number | undefined {
  if (
    provider?.supportsNativeCompactThreshold !== true ||
    settings?.forceYaOrchestratedCompaction === true
  ) {
    return undefined;
  }
  const percent = settings?.compactAtContextPercent;
  const contextWindow = settings?.compactAtContextWindow;
  if (
    typeof percent !== "number" ||
    percent <= 0 ||
    percent >= 100 ||
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return undefined;
  }
  return Math.max(1, Math.round((percent / 100) * contextWindow));
}

export function resolveLaunchCompactPercentOverride(
  provider:
    | Pick<AgentProvider, "supportsLaunchCompactPercentOverride">
    | null
    | undefined,
  settings: Pick<ModelSettings, "claudeAutoCompactPercentOverride"> | undefined,
): number | undefined {
  if (provider?.supportsLaunchCompactPercentOverride !== true) {
    return undefined;
  }
  return settings?.claudeAutoCompactPercentOverride;
}

export function shouldYaOrchestrateCompactThreshold(
  provider:
    | Pick<AgentProvider, "supportsNativeCompactThreshold">
    | null
    | undefined,
  forceYaOrchestratedCompaction: boolean | undefined,
): boolean {
  return (
    forceYaOrchestratedCompaction === true ||
    provider?.supportsNativeCompactThreshold !== true
  );
}
