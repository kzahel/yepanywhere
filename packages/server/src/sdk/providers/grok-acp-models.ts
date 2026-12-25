import type { EffortLevel, ModelInfo } from "@yep-anywhere/shared";
import { asRecordValue, nonemptyString } from "./grok-acp-value-guards.js";

/**
 * Compatibility fallback for older installations whose model command/cache
 * cannot be read. Current installations are discovered dynamically.
 */
export const LEGACY_GROK_MODELS: ModelInfo[] = [
  {
    id: "grok-build",
    name: "Grok Build",
    description: "Best for advanced coding tasks",
    contextWindow: 512000,
    isDefault: true,
  },
];

const GROK_EFFORT_LEVELS = new Set<EffortLevel>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function effortLevel(value: unknown): EffortLevel | undefined {
  const candidate = nonemptyString(value) as EffortLevel | undefined;
  return candidate && GROK_EFFORT_LEVELS.has(candidate) ? candidate : undefined;
}

function parseGrokModelsOutput(output: string | undefined): {
  defaultModelId?: string;
  modelIds: string[];
} {
  const modelIds: string[] = [];
  let defaultModelId: string | undefined;
  for (const line of output?.split(/\r?\n/) ?? []) {
    const declaredDefault = line.match(/^\s*Default model:\s*(\S+)\s*$/i);
    if (declaredDefault) {
      defaultModelId = declaredDefault[1];
      continue;
    }
    const listed = line.match(/^\s*[-*]\s+(\S+)(?:\s+\(default\))?\s*$/i);
    if (!listed) continue;
    const listedId = listed[1];
    if (!listedId) continue;
    modelIds.push(listedId);
    if (/\(default\)\s*$/i.test(line)) {
      defaultModelId = listedId;
    }
  }
  return { defaultModelId, modelIds };
}

/**
 * Normalize the object-keyed model cache shipped by current Grok versions.
 * `grok models` remains authoritative for visibility/order/default selection;
 * cache entries contribute richer names, descriptions, context, and efforts.
 */
export function normalizeGrokModels(
  rawCache: unknown,
  modelsOutput?: string,
): ModelInfo[] {
  const root = asRecordValue(rawCache);
  const rawModels = root?.models;
  const cached = new Map<string, ModelInfo>();

  const entries: Array<[string | undefined, unknown]> = Array.isArray(rawModels)
    ? rawModels.map((value) => [undefined, value])
    : Object.entries(asRecordValue(rawModels) ?? {});

  for (const [cacheKey, value] of entries) {
    const wrapper = asRecordValue(value);
    const info = asRecordValue(wrapper?.info) ?? wrapper;
    if (!info || info.hidden === true) continue;

    const id =
      nonemptyString(info.id) ??
      nonemptyString(info.model) ??
      nonemptyString(cacheKey);
    if (!id) continue;

    const reasoningEfforts = Array.isArray(info.reasoning_efforts)
      ? info.reasoning_efforts
          .map((value) => asRecordValue(value))
          .filter(
            (value): value is Record<string, unknown> => value !== undefined,
          )
      : [];
    const supportedEffortLevels = reasoningEfforts
      .map((value) => effortLevel(value.value ?? value.id))
      .filter((value): value is EffortLevel => value !== undefined);
    // Prefer the first advertised default. Grok 1.0.4's 4.6 marked both xhigh
    // and high as default:true, and the CLI/ACP default was the first row;
    // 1.0.60 marks only high. The cache's info.reasoning_effort can lag the
    // rows.
    const defaultEffortLevel =
      reasoningEfforts
        .filter((value) => value.default === true)
        .map((value) => effortLevel(value.value ?? value.id))
        .find((value): value is EffortLevel => value !== undefined) ??
      effortLevel(info.reasoning_effort);
    const contextWindow =
      typeof info.context_window === "number" ? info.context_window : undefined;
    const supportsEffort =
      info.supports_reasoning_effort === true ||
      supportedEffortLevels.length > 0;

    cached.set(id, {
      id,
      name: nonemptyString(info.name) ?? id,
      ...(nonemptyString(info.description)
        ? { description: nonemptyString(info.description) }
        : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(supportsEffort ? { supportsEffort: true } : {}),
      ...(supportedEffortLevels.length > 0
        ? {
            supportedEffortLevels,
            supportedReasoningEfforts: reasoningEfforts.flatMap((value) => {
              const reasoningEffort = nonemptyString(value.value ?? value.id);
              return reasoningEffort
                ? [
                    {
                      reasoningEffort,
                      ...(nonemptyString(value.description)
                        ? { description: nonemptyString(value.description) }
                        : {}),
                    },
                  ]
                : [];
            }),
          }
        : {}),
      ...(defaultEffortLevel
        ? {
            defaultEffortLevel,
            defaultReasoningEffort: defaultEffortLevel,
          }
        : {}),
    });
  }

  const listing = parseGrokModelsOutput(modelsOutput);
  const ids =
    listing.modelIds.length > 0 ? listing.modelIds : Array.from(cached.keys());
  const models = ids.map(
    (id): ModelInfo =>
      cached.get(id) ?? {
        id,
        name: id,
      },
  );
  const defaultModelId = listing.defaultModelId ?? models[0]?.id;
  return models.map((model) => ({
    ...model,
    ...(model.id === defaultModelId ? { isDefault: true } : {}),
  }));
}
