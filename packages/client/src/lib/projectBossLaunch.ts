import {
  DEFAULT_RECAP_AFTER_SECONDS,
  type NewSessionDefaults,
  normalizeRecapAfterSeconds,
  type ProviderInfo,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { VersionInfo } from "../api/serverMetadataClient";
import type { SessionOptions } from "../api/sessionApiTypes";
import { getProviderSessionDefaults } from "./newSessionDefaults";
import {
  getDefaultHelperSideModel,
  getPreferredPromptSuggestionMode,
  getPreferredRecapMode,
  resolvePromptSuggestionMode,
  resolveRecapMode,
  toThinkingOption,
} from "./newSessionOptions";
import { routerLaunchFields } from "./newSessionStartDecisions";
import { providerSupportsLocalSessionSandbox } from "./providerCapabilities";
import { getUiCreationProvenance } from "./sessionCreationProvenance";
import { serverHasAvailableSessionSandbox } from "./sessionSandboxAvailability";

/**
 * What a new boss session starts with: the saved boss choices, and the
 * ordinary new-session defaults for everything they leave out. Null when
 * nothing is saved, or the saved provider or model is not offered now: the
 * user then chooses in the New Session form, and nothing is substituted.
 */
export function projectBossLaunchOptions({
  launch,
  defaults,
  providers,
  version,
}: {
  launch: NewSessionDefaults | undefined;
  defaults: NewSessionDefaults | undefined;
  providers: readonly ProviderInfo[];
  version: VersionInfo | null | undefined;
}): SessionOptions | null {
  const provider = providers.find(
    ({ name, installed }) => name === launch?.provider && installed,
  );
  if (!launch || !provider) return null;
  const models = provider.models ?? [];
  const own = getProviderSessionDefaults(launch, provider.name);
  if (own.model && models.length && !models.some(({ id }) => id === own.model))
    return null;

  const usual = getProviderSessionDefaults(defaults, provider.name);
  const model = own.model ?? usual.model;
  const thinkingMode = own.thinkingMode ?? usual.thinkingMode;
  const effort = own.effortLevel ?? usual.effortLevel ?? "high";
  // A tier or a router pool chosen for one model says nothing about another.
  const sameModel = model === usual.model;
  const serviceTier = sameModel ? usual.serviceTier : undefined;
  const pooled =
    sameModel &&
    usual.routerPoolId &&
    serverHasCapability(version, SERVER_CAPABILITIES.agentAuthRouter.name)
      ? { poolId: usual.routerPoolId, routerId: usual.routerId }
      : null;
  const sandboxLevel =
    providerSupportsLocalSessionSandbox(provider.name) &&
    serverHasAvailableSessionSandbox(version)
      ? defaults?.sandboxLevel
      : undefined;
  const recapMode = resolveRecapMode(
    provider,
    getPreferredRecapMode(provider, defaults),
  );
  return {
    creationProvenance: getUiCreationProvenance(version),
    provider: provider.name,
    model,
    mode: launch.permissionMode ?? defaults?.permissionMode ?? "default",
    // Antigravity has no way to turn thinking off, only to not mention it.
    ...(thinkingMode &&
    !(provider.name === "antigravity" && thinkingMode === "off")
      ? { thinking: toThinkingOption(thinkingMode, effort) }
      : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...routerLaunchFields({
      routed: pooled,
      routerAccountId: usual.routerAccountId,
      routerPolicy: usual.routerPolicy,
      routerClaudeAiConnectors: usual.routerClaudeAiConnectors === true,
    }),
    ...(sandboxLevel ? { sandboxLevel } : {}),
    ...(sandboxLevel === "project-write"
      ? { sandboxNetworkFirewall: defaults?.sandboxNetworkFirewall !== false }
      : {}),
    recapMode:
      sandboxLevel === "project-write" && recapMode === "side-session"
        ? "off"
        : recapMode,
    recapAfterSeconds: normalizeRecapAfterSeconds(
      defaults?.recapAfterSeconds ?? DEFAULT_RECAP_AFTER_SECONDS,
    ),
    promptSuggestionMode: resolvePromptSuggestionMode(
      provider,
      getPreferredPromptSuggestionMode(defaults),
    ),
    helperSideModel: getDefaultHelperSideModel(models, usual),
  };
}

/** The New Session form's address, with the saved boss choices selected. */
export function projectBossFormSearch(
  projectId: string,
  launch: NewSessionDefaults | undefined,
): string {
  const params = new URLSearchParams({ projectId });
  if (launch?.provider) {
    params.set("provider", launch.provider);
    const own = getProviderSessionDefaults(launch, launch.provider);
    if (own.model) params.set("model", own.model);
    if (own.thinkingMode)
      params.set(
        "thinking",
        toThinkingOption(own.thinkingMode, own.effortLevel ?? "high"),
      );
  }
  if (launch?.permissionMode)
    params.set("permissionMode", launch.permissionMode);
  return params.toString();
}
