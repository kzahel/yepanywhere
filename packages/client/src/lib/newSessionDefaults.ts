import {
  type EffortLevel,
  isWithdrawnCodexModel,
  type ModelInfo,
  type NewSessionDefaults,
  type ProviderInfo,
  type ProviderName,
  type ProviderSessionDefaults,
  type ThinkingMode,
} from "@yep-anywhere/shared";

export function getPreferredModelId(
  models: ModelInfo[],
  preferredModelId?: string | null,
): string | null {
  if (preferredModelId) {
    const matchingPreferredModel = models.find(
      (m) => m.id === preferredModelId,
    );
    if (matchingPreferredModel) return matchingPreferredModel.id;
    return preferredModelId;
  }

  return models.find((model) => model.isDefault)?.id ?? models[0]?.id ?? null;
}

export function providerRequiresAdvertisedModel(
  providerName: ProviderName | null | undefined,
): boolean {
  return providerName === "claude-gateway";
}

export function getPreferredProviderModelId(
  providerName: ProviderName,
  models: ModelInfo[],
  savedModelId?: string | null,
): string | null {
  // A saved choice of a withdrawn Codex model stays saved but is not
  // preselected: every turn on it fails.
  const preferredModelId =
    providerName === "codex" &&
    savedModelId &&
    isWithdrawnCodexModel(savedModelId)
      ? null
      : savedModelId;
  if (providerRequiresAdvertisedModel(providerName)) {
    return (
      models.find((model) => model.id === preferredModelId)?.id ??
      models.find((model) => model.isDefault)?.id ??
      models[0]?.id ??
      null
    );
  }

  return getPreferredModelId(models, preferredModelId);
}

export function hasRequiredProviderModel(
  providerName: ProviderName | null | undefined,
  models: readonly ModelInfo[],
  selectedModelId: string | null | undefined,
): boolean {
  if (!providerRequiresAdvertisedModel(providerName)) return true;
  return (
    selectedModelId !== null &&
    selectedModelId !== undefined &&
    models.some((model) => model.id === selectedModelId)
  );
}

export interface ProviderDefaultSeed {
  model?: string | null;
  serviceTier?: string | null;
  thinkingMode?: ThinkingMode | null;
  effortLevel?: EffortLevel | null;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function compactProviderDefaults(
  defaults: ProviderSessionDefaults,
): ProviderSessionDefaults {
  const compacted: ProviderSessionDefaults = {};
  const model = nonEmpty(defaults.model);
  const serviceTier = nonEmpty(defaults.serviceTier);
  const helperSideModel = nonEmpty(defaults.helperSideModel);
  if (model) compacted.model = model;
  if (serviceTier) compacted.serviceTier = serviceTier;
  const routerPoolId = nonEmpty(defaults.routerPoolId);
  if (routerPoolId) {
    compacted.routerPoolId = routerPoolId;
    const routerId = nonEmpty(defaults.routerId);
    if (routerId) compacted.routerId = routerId;
    const routerAccountId = nonEmpty(defaults.routerAccountId);
    const routerPolicy = nonEmpty(defaults.routerPolicy);
    if (routerAccountId) compacted.routerAccountId = routerAccountId;
    if (routerPolicy) compacted.routerPolicy = routerPolicy;
    if (defaults.routerClaudeAiConnectors === true)
      compacted.routerClaudeAiConnectors = true;
  }
  if (defaults.thinkingMode) compacted.thinkingMode = defaults.thinkingMode;
  if (defaults.effortLevel) compacted.effortLevel = defaults.effortLevel;
  if (helperSideModel) compacted.helperSideModel = helperSideModel;
  return compacted;
}

export function getProviderSessionDefaults(
  defaults: NewSessionDefaults | null | undefined,
  providerName: ProviderName,
  seed: ProviderDefaultSeed = {},
): ProviderSessionDefaults {
  const scoped = defaults?.providers?.[providerName] ?? {};
  const legacyMatchesProvider = defaults?.provider === providerName;

  return compactProviderDefaults({
    model:
      scoped.model ??
      (legacyMatchesProvider ? defaults?.model : undefined) ??
      nonEmpty(seed.model),
    serviceTier:
      scoped.serviceTier ??
      (legacyMatchesProvider ? defaults?.serviceTier : undefined) ??
      nonEmpty(seed.serviceTier),
    routerId: scoped.routerId,
    routerPoolId: scoped.routerPoolId,
    routerAccountId: scoped.routerAccountId,
    routerPolicy: scoped.routerPolicy,
    routerClaudeAiConnectors: scoped.routerClaudeAiConnectors,
    thinkingMode: scoped.thinkingMode ?? seed.thinkingMode ?? undefined,
    effortLevel: scoped.effortLevel ?? seed.effortLevel ?? undefined,
    helperSideModel: scoped.helperSideModel ?? undefined,
  });
}

export function withProviderSessionDefaults(
  defaults: NewSessionDefaults | null | undefined,
  providerName: ProviderName,
  updates: ProviderSessionDefaults,
  seed: ProviderDefaultSeed = {},
): NewSessionDefaults {
  const { helperSideModel: _legacyHelperSideModel, ...baseDefaults } =
    (defaults ?? {}) as NewSessionDefaults & { helperSideModel?: string };
  const providerDefaults = compactProviderDefaults({
    ...getProviderSessionDefaults(defaults, providerName, seed),
    ...updates,
  });

  return {
    ...baseDefaults,
    providers: {
      ...defaults?.providers,
      [providerName]: providerDefaults,
    },
  };
}

/**
 * Stand-in row for seeding the form before any provider has been probed.
 *
 * It carries no status or capability claims: it exists so the saved provider
 * and its provider-local model defaults can resolve, and it is replaced by the
 * probed row the moment one arrives. It is never rendered as a provider card.
 */
export function unprobedProviderRow(name: ProviderName): ProviderInfo {
  return {
    name,
    displayName: name,
    installed: false,
    authenticated: false,
    enabled: false,
  };
}
