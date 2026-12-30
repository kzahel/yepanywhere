import { z } from "zod";
import { isRouterId } from "../services/router-launch-selection.js";

export const routerIdSchema = z.string().min(1).max(200).refine(isRouterId);

const aarProvider = z.enum(["claude", "codex", "antigravity"]);
export const launchProvider = z.enum([
  ...aarProvider.options,
  "claude-gateway",
  "claude-ollama",
  "codex-oss",
  "grok",
  "opencode",
  "pi",
]);

export function supportsAarRouting(provider: z.infer<typeof launchProvider>) {
  return aarProvider.options.some((name) => name === provider);
}

export const selectionQueryFields = z
  .object({
    provider: launchProvider.describe("Configured launch harness."),
    routerId: routerIdSchema
      .optional()
      .describe(
        "Filter AAR discovery to this router. Omit to see all routers.",
      ),
    routing: z
      .enum(["direct", "aar"])
      .optional()
      .describe(
        "Defaults to aar for Claude, Codex and Antigravity and to direct for other providers. Only those three providers support AAR discovery.",
      ),
  })
  .strict();

export const selectionQuery = selectionQueryFields
  .transform(({ routing, ...query }) => ({
    ...query,
    routing: routing ?? (supportsAarRouting(query.provider) ? "aar" : "direct"),
  }))
  .refine(
    ({ routing, routerId }) => routing === "aar" || routerId === undefined,
    "routerId requires AAR routing",
  )
  .refine(
    ({ routing, provider }) =>
      routing === "direct" || supportsAarRouting(provider),
    "This provider only supports direct routing",
  );

export const usageWindowFields = {
  usedPercent: z.number(),
  remainingPercent: z.number(),
  windowMinutes: z
    .number()
    .optional()
    .describe("Window length: 300 is the 5-hour limit, 10080 the weekly one."),
  resetsAt: z
    .string()
    .optional()
    .describe(
      "Once this time passes, usedPercent describes the previous window.",
    ),
};

/** Public launch choices only: never forward arbitrary provider/router fields. */
const selectionModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  resolvedModel: z.string().optional(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  supportsEffort: z.boolean().optional(),
  supportsAdaptiveThinking: z.boolean().optional(),
  supportsFastMode: z.boolean().optional(),
  supportsAutoMode: z.boolean().optional(),
  defaultReasoningEffort: z.string().optional(),
  supportedReasoningEfforts: z
    .array(
      z.object({
        reasoningEffort: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  supportedEffortLevels: z.array(z.string()).optional(),
  defaultEffortLevel: z.string().optional(),
  serviceTiers: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
});
const routerSelectionCapabilities = {
  serviceTierSelection: z.boolean().optional(),
  creditsSelection: z.boolean().optional(),
  sessionSizeSelection: z.boolean().optional(),
  policies: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
};

export const selectionSchema = z.object({
  provider: launchProvider,
  routing: z.enum(["direct", "aar"]),
  available: z
    .boolean()
    .describe("Discovery availability, not a launch/authentication guarantee."),
  observedAt: z.string(),
  defaultRouterId: z.string().nullable().optional(),
  routers: z
    .array(
      z.object({
        routerId: z.string(),
        label: z.string(),
        kind: z.enum(["local", "hosted"]),
        host: z.string().optional(),
        isDefault: z.boolean(),
        available: z.boolean(),
        observedAt: z.string().optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
        ...routerSelectionCapabilities,
      }),
    )
    .optional(),
  models: z.array(selectionModelSchema).optional(),
  catalog: z
    .object({
      source: z.enum(["live", "fallback", "static"]),
      fetchedAt: z.string().optional(),
    })
    .optional(),
  serviceTierSelection: z.boolean().optional(),
  creditsSelection: z
    .boolean()
    .optional()
    .describe(
      "The router can admit a Codex pool session that sets routerAllowCredits. Absent or false: that field is refused.",
    ),
  sessionSizeSelection: z
    .boolean()
    .optional()
    .describe(
      "The router accepts routerSessionSize (small, standard or large) on a pool session creation. Absent or false: that field is refused.",
    ),
  policies: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  pools: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        routerId: z.string().optional(),
        routerLabel: z.string().optional(),
        provider: aarProvider,
        accountIds: z.array(z.string()),
        policy: z.string(),
        revision: z.number(),
      }),
    )
    .optional(),
  accounts: z
    .array(
      z.object({
        id: z.string(),
        displayName: z.string().optional(),
        routerId: z.string().optional(),
        provider: aarProvider,
        enabled: z.boolean(),
        directAccountAccess: z.boolean().optional(),
        freshness: z.enum(["fresh", "stale", "unknown"]),
        catalogAt: z.string().nullable(),
        models: z.array(selectionModelSchema),
        cliModels: z.array(selectionModelSchema).optional(),
        blocked: z.enum(["auth-unavailable", "cooldown"]).optional(),
        cooldownUntil: z.string().optional(),
        credits: z
          .object({
            hasCredits: z.boolean(),
            unlimited: z.boolean(),
            balance: z.string().nullable(),
            spendControlReached: z.boolean(),
            includedUsageAllowed: z.boolean().optional(),
            observedAt: z.string(),
          })
          .optional()
          .describe(
            "Codex paid credits from the router's last usage read. With includedUsageAllowed false, a session on this account spends credits and is admitted only with routerAllowCredits; balance is in Codex credit units, not currency.",
          ),
        quota: z
          .object({
            observedAt: z.string(),
            windows: z.array(
              z.object({ bucket: z.string(), ...usageWindowFields }),
            ),
          })
          .optional()
          .describe(
            "Subscription limits from the router's last read, which this request does not refresh. freshness qualifies it; absent means unknown, not unlimited.",
          ),
        creditUse: z
          .enum(["on-request", "blocked"])
          .optional()
          .describe(
            "blocked: the router owner forbids spending this account's credits, even with routerAllowCredits.",
          ),
      }),
    )
    .optional(),
});
export type ApiSelection = z.infer<typeof selectionSchema>;
export type SelectionQuery = z.infer<typeof selectionQuery>;

const effectiveSettingsSchema = z.object({
  source: z.enum(["live", "saved", "unavailable"]),
  requestedModel: z.string().nullable(),
  model: z
    .string()
    .nullable()
    .describe(
      "Best known live model, which may still be an alias. Null without live model evidence; never inferred from a saved requested model.",
    ),
  thinking: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("disabled") }),
      z.object({
        type: z.literal("adaptive"),
        display: z.enum(["summarized", "omitted"]).optional(),
      }),
      z.object({
        type: z.literal("enabled"),
        budgetTokens: z.number().optional(),
        display: z.enum(["summarized", "omitted"]).optional(),
      }),
    ])
    .nullable(),
  effort: z
    .string()
    .nullable()
    .describe(
      "Last applied effort, excluding a queued next-turn change. Null means provider default, or unknown when source=unavailable.",
    ),
  permissionMode: z.string().nullable(),
  serviceTier: z.string().nullable(),
  revision: z
    .number()
    .int()
    .optional()
    .describe(
      "Revision of the durable last-applied launch snapshot, when retained.",
    ),
});
export const routingSchema = z.object({
  mode: z.enum(["direct", "aar", "unknown"]),
  routerId: z.string().optional(),
  routerLabel: z.string().optional(),
  poolId: z.string().optional(),
  poolName: z.string().optional(),
  accountId: z.string().optional(),
  accountDisplayName: z.string().optional(),
  policy: z.string().optional(),
  policyLabel: z.string().optional(),
  reason: z.string().optional(),
  observedAt: z.string().optional(),
  claudeAiConnectors: z.boolean().optional(),
});
const sessionBusynessSchema = z.object({
  turnStartedAt: z
    .string()
    .nullable()
    .describe(
      "When the running turn began, as this server saw it; null when no turn runs. An approval or question does not end a turn.",
    ),
  inTurnDurationMs: z
    .number()
    .int()
    .min(0)
    .nullable()
    .describe(
      "Age of the running turn at this read. session follow does not wake for it.",
    ),
  steerable: z
    .boolean()
    .describe(
      "Whether steer, or a steerAfterSeconds deadline, can reach a running turn.",
    ),
  queuedByDelivery: z
    .object({
      deferred: z.number().int().min(0),
      patient: z.number().int().min(0),
      steer: z
        .number()
        .int()
        .min(0)
        .describe(
          "Steers held behind a compaction, or behind their sender's earlier input.",
        ),
    })
    .describe(
      "Every message and compaction in YA's live queue by requested delivery, including what a failed compaction holds, which queuedInputs leaves out. YA's own commands, such as /done, count only in queuedInputs.",
    ),
  oldestQueuedAt: z
    .string()
    .nullable()
    .describe("When the longest-waiting of those was accepted."),
  compactionBlocked: z
    .boolean()
    .describe(
      "A failed or unconfirmed compaction holds all queued input until it is cancelled or settles.",
    ),
  providerRetainingWork: z
    .boolean()
    .describe(
      "The provider keeps background work, which patient input waits for even after the turn ends.",
    ),
});
export type ApiSessionBusyness = z.infer<typeof sessionBusynessSchema>;
export const sessionInspectionSchema = z.object({
  settings: effectiveSettingsSchema,
  routing: routingSchema,
  queuedInputs: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Count of active queued inputs on the live owner awaiting automatic delivery (excludes failed/unconfirmed compaction holds and restart-paused items). Absent on launching stubs or older peers.",
    ),
  busyness: sessionBusynessSchema
    .optional()
    .describe(
      "Whether queued input can reach the session soon. Queued deferred and patient input waits while a turn runs, which can take many minutes. Present only while the session has a live process.",
    ),
});
export type ApiSessionInspection = z.infer<typeof sessionInspectionSchema>;
