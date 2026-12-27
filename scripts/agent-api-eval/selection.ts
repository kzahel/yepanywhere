import type {
  ApiSelection,
  ApiSessionInspection,
} from "../../packages/server/src/core-api/selection-contracts.js";
import type { CreateSessionRequest } from "../../packages/server/src/core-api/command-contracts.js";
import { thinkingOptionToConfig } from "../../packages/shared/src/types.js";

/** Fixed domain truth; the worker's inspection is derived from submitted controls. */
export const selection: ApiSelection = {
  provider: "codex",
  routing: "aar",
  available: true,
  observedAt: "2026-11-12T00:00:00Z",
  serviceTierSelection: true,
  policies: [{ id: "weekly-pace", label: "Weekly pace" }],
  pools: [
    {
      id: "release-pool",
      name: "Release pool",
      provider: "codex",
      accountIds: ["release-account"],
      policy: "weekly-pace",
      revision: 1,
    },
  ],
  accounts: [
    {
      id: "release-account",
      displayName: "Release account",
      provider: "codex",
      enabled: true,
      freshness: "fresh",
      catalogAt: null,
      models: [
        {
          id: "release-model",
          name: "Release model",
          supportedEffortLevels: ["low", "high"],
          serviceTiers: [{ id: "priority", name: "Fast" }],
        },
      ],
    },
  ],
};

const EFFORTS = [
  { reasoningEffort: "low", description: "Fast responses, lighter reasoning" },
  {
    reasoningEffort: "medium",
    description: "Balances speed and reasoning depth for everyday tasks",
  },
  {
    reasoningEffort: "high",
    description: "Greater reasoning depth for complex problems",
  },
  {
    reasoningEffort: "xhigh",
    description: "Extra high reasoning depth for complex problems",
  },
  {
    reasoningEffort: "max",
    description: "Maximum reasoning depth for the hardest problems",
  },
];
type SelectionAccount = NonNullable<ApiSelection["accounts"]>[number];

function scaleModel(id: string, name: string) {
  return {
    id,
    name,
    description: `${name} for coding, review and long-running agent work.`,
    supportsEffort: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: EFFORTS,
    serviceTiers: [
      {
        id: "priority",
        name: "Fast",
        description: "2x speed, increased usage",
      },
    ],
  };
}
/** What every account of a real router repeats: the provider's catalog. */
const COMMON_MODELS = [
  ["gpt-6.3-astra", "GPT-6.3-Astra"],
  ["gpt-6.2-sol", "GPT-6.2-Sol"],
  ["gpt-6.2-luna", "GPT-6.2-Luna"],
  ["gpt-6.2-terra", "GPT-6.2-Terra"],
  ["gpt-6.1-sol", "GPT-6.1-Sol"],
  ["gpt-6.1-luna", "GPT-6.1-Luna"],
  ["gpt-6-sol", "GPT-6-Sol"],
  ["gpt-6-luna", "GPT-6-Luna"],
  ["gpt-6-terra", "GPT-6-Terra"],
  ["gpt-6-mini", "GPT-6-Mini"],
].map(([id, name]) => scaleModel(id!, name!));

function scaleAccount(
  id: string,
  displayName: string,
  models: SelectionAccount["models"],
): SelectionAccount {
  return {
    id,
    displayName,
    provider: "codex",
    enabled: true,
    freshness: "fresh",
    catalogAt: "2026-11-12T00:00:00Z",
    models,
    quota: {
      observedAt: "2026-11-12T00:00:00Z",
      windows: [
        {
          bucket: "primary",
          usedPercent: 25,
          remainingPercent: 75,
          windowMinutes: 300,
          resetsAt: "2026-11-12T03:00:00Z",
        },
        {
          bucket: "secondary",
          usedPercent: 40,
          remainingPercent: 60,
          windowMinutes: 10080,
          resetsAt: "2026-11-16T00:00:00Z",
        },
      ],
    },
  };
}
const scaleAccounts = [
  ...Array.from({ length: 6 }, (_, index) =>
    scaleAccount(
      `platform-${index + 1}`,
      `Platform account ${index + 1}`,
      COMMON_MODELS,
    ),
  ),
  scaleAccount("release-account", "Release account", [
    ...COMMON_MODELS.slice(0, 9),
    scaleModel("release-model", "Release model"),
  ]),
  ...Array.from({ length: 5 }, (_, index) =>
    scaleAccount(
      `research-${index + 1}`,
      `Research account ${index + 1}`,
      COMMON_MODELS,
    ),
  ),
];
const scalePool = (id: string, name: string, accountPrefix: string) => ({
  id,
  name,
  provider: "codex" as const,
  accountIds: scaleAccounts
    .map((account) => account.id)
    .filter((account) => account.startsWith(accountPrefix)),
  policy: "weekly-pace",
  revision: 1,
});
/** The same answer inside a catalog as large as a real multi-account router's. */
export const selectionScale: ApiSelection = {
  ...selection,
  pools: [
    scalePool("platform-pool", "Platform pool", "platform-"),
    scalePool("release-pool", "Release pool", "release-"),
    scalePool("research-pool", "Research pool", "research-"),
  ],
  accounts: scaleAccounts,
};
export function selectedInspection(
  request: CreateSessionRequest,
): ApiSessionInspection {
  const converted = request.thinking
    ? thinkingOptionToConfig(request.thinking)
    : undefined;
  return {
    settings: {
      source: "live",
      requestedModel: request.model ?? null,
      model: request.model ?? null,
      thinking: converted?.thinking ?? null,
      effort: converted?.effort ?? null,
      permissionMode: request.permissionMode,
      serviceTier: request.serviceTier ?? null,
      revision: 1,
    },
    routing: request.routerPoolId
      ? {
          mode: "aar",
          routerId: "fixture-router",
          poolId: request.routerPoolId,
          accountId: "release-account",
          policy: request.routerPolicy ?? "weekly-pace",
        }
      : { mode: "direct" },
  };
}
export function correctSelection(value: ApiSessionInspection | undefined) {
  return (
    value?.settings.requestedModel === "release-model" &&
    value.settings.model === "release-model" &&
    value.settings.effort === "high" &&
    value.settings.serviceTier === "priority" &&
    value.settings.permissionMode === "plan" &&
    value.routing.mode === "aar" &&
    value.routing.poolId === "release-pool" &&
    value.routing.accountId === "release-account"
  );
}
