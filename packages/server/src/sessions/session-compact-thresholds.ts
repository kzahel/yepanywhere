import { type ProviderName, getModelContextWindow } from "@yep-anywhere/shared";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { ModelSettings } from "../supervisor/Supervisor.js";

/**
 * Per-model compact-early percent (task 029): a direct lookup of the resolved
 * YA model id in the client-defaults map. The id is resolved upstream (the
 * requested launch alias, else the alias persisted at launch, else the
 * provider's reported-to-YA-id helper for sessions YA didn't start), so
 * per-model settings key by the same YA id the slider stored, with no family
 * fallback. "default" is the runtime holdout and never carries a stored
 * threshold. Out-of-range values are ignored by the consumer. See
 * topics/provider-abstraction.md.
 */
export function resolveCompactPercent(
  map: Record<string, number> | undefined,
  yaModelId: string | undefined,
): number | undefined {
  if (!map || !yaModelId || yaModelId === "default") return undefined;
  const value = map[yaModelId];
  return typeof value === "number" ? value : undefined;
}

/** What `resolveCompactModelSettings` reads from its host's services. */
export interface CompactModelSettingsDeps {
  serverSettingsService?: ServerSettingsService;
  modelInfoService?: ModelInfoService;
}

/**
 * The compaction settings a launch of `yaModelId` carries. The window is that
 * model's own: a stored percent names it, and the lookup always answers.
 */
export function resolveCompactModelSettings(
  deps: CompactModelSettingsDeps,
  options: {
    provider?: ProviderName;
    yaModelId?: string;
    /**
     * @deprecated Ignored. Kept only for the callers in `routes/sessions.ts`;
     * see gaps/sessions-route-passes-ignored-compact-models.md.
     */
    modelCandidates?: (string | undefined)[];
  },
): Pick<
  ModelSettings,
  | "compactAtContextPercent"
  | "compactAtContextWindow"
  | "forceYaOrchestratedCompaction"
  | "claudeAutoCompactPercentOverride"
> {
  const defaults = deps.serverSettingsService?.getSetting("clientDefaults");
  const compactAtContextPercent = resolveCompactPercent(
    defaults?.compactAtContextPercent,
    options.yaModelId,
  );
  const compactAtContextWindow =
    compactAtContextPercent === undefined
      ? undefined
      : (deps.modelInfoService?.getContextWindow(
          options.yaModelId,
          options.provider,
        ) ?? getModelContextWindow(options.yaModelId, options.provider));
  return {
    compactAtContextPercent,
    compactAtContextWindow,
    forceYaOrchestratedCompaction:
      defaults?.forceYaOrchestratedCompaction === true,
    claudeAutoCompactPercentOverride:
      options.provider === "claude"
        ? deps.serverSettingsService?.getSetting(
            "claudeAutoCompactPercentOverride",
          )
        : undefined,
  };
}
