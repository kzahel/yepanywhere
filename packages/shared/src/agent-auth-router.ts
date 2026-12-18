import { EFFORT_LEVEL_ORDER } from "./turn-effort.js";
import type {
  EffortLevel,
  ModelInfo,
  ThinkingConfig,
  ThinkingOption,
} from "./types.js";

export interface AgentAuthRouterStatus {
  /** YA pairing identity. Connecting again after disconnect creates a new id. */
  id?: string;
  /** Effective display label, including the fallback when there is no nickname. */
  label?: string;
  /** Explicit YA nickname. Hosted pairing names are sent to AAR separately. */
  nickname?: string;
  isDefault?: boolean;
  state: "pairing" | "connected" | "revocation-pending" | "disconnected";
  routerId: string | null;
  connectionKind?: "hosted";
  host?: string;
  origin?: string;
  pairingName?: string;
  defaultPairingName?: string;
  pairingExpired?: boolean;
  pairingIssue?: { code: AgentAuthRouterIssueCode; message: string };
  pairing?: {
    userCode: string;
    verificationUri: string;
    expiresAt: string;
    interval: number;
  };
  /**
   * Whether the saved pairing uses a socket other than AAR's default, so the
   * UI can say which without receiving the path. Absent while disconnected
   * and from servers before 2026-10-24.
   */
  customSocket?: boolean;
}

export type AgentAuthRouterIssueCode =
  | "invalid-url"
  | "certificate-invalid"
  | "pairing-pending"
  | "unavailable"
  | "revoked"
  | "identity-mismatch"
  | "protocol-mismatch"
  | "unsafe-socket"
  | "unsupported"
  | "account-unavailable"
  /** Included usage is used up; the session may start by allowing paid credits. */
  | "credits-required"
  | "operation-rejected";

export interface AgentAuthRouterRenewalWarning {
  state: "login_required" | "renewal_failed";
  expiresAt: string;
}

export interface AgentAuthRouterAccount {
  displayName?: string;
  directAccountAccess?: boolean;
  id: string;
  provider: "claude" | "codex" | "antigravity";
  enabled: boolean;
  renewal: string;
}

/** Owner-only, on-demand observation. Contains no socket paths or credentials. */
export interface AgentAuthRouterRecovery extends AgentAuthRouterStatus {
  checkedAt: string;
  reachable: boolean | null;
  pendingCancellations: number;
  accounts: AgentAuthRouterAccount[];
  issue?: { code: AgentAuthRouterIssueCode; message: string };
}

export interface AgentAuthRouterConnectionsResponse {
  routers: AgentAuthRouterStatus[];
  defaultRouterId: string | null;
  defaultPairingName: string;
}

export interface AgentAuthRouterRecoveryList {
  routers: AgentAuthRouterRecovery[];
  defaultRouterId: string | null;
  defaultPairingName: string;
}

export interface AgentAuthRouterSelectionEntry {
  routerId: string;
  connectionId: string;
  label: string;
  kind: "local" | "hosted";
  host?: string;
  isDefault: boolean;
  overview: AgentAuthRouterOverview | null;
  error?: { code: AgentAuthRouterIssueCode; message: string };
}

export interface AgentAuthRouterSelectionList {
  routers: AgentAuthRouterSelectionEntry[];
  defaultRouterId: string | null;
}

/**
 * An AAR pool policy id. The router owns the set; YA offers whatever it lists
 * in `supportedPolicies`/`policies`. Only "manual" changes YA behavior: it
 * needs an account.
 */
export type AgentAuthRouterPoolPolicy = string;
/** Capacity hint for a fresh pool admission (AAR `session-size-v1`). */
export type AgentAuthRouterSessionSize = "small" | "standard" | "large";
/** A router policy with the router's English display name. */
export interface AgentAuthRouterPolicyInfo {
  id: AgentAuthRouterPoolPolicy;
  label: string;
}
export interface AgentAuthRouterPool {
  id: string;
  name: string;
  provider: "claude" | "codex" | "antigravity";
  accountIds: string[];
  policy: AgentAuthRouterPoolPolicy;
  revision: number;
  bindings: { accountId: string; count: number }[];
}
export interface AgentAuthRouterLimitReset {
  label: string | null;
  available: number;
  total: number | null;
  expiresAt: string | null;
  usableNow: boolean | null;
}

export interface AgentAuthRouterLimitResets {
  observedAt: string;
  available: number | null;
  resets: AgentAuthRouterLimitReset[];
  error?: string;
}

export type AgentAuthRouterDashboardRange = "2m" | "10m" | "1h" | "24h" | "30d";

export interface AgentAuthRouterDashboardUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface AgentAuthRouterDashboardScopeRates {
  active: number;
  sessions?: number;
  rate: Record<string, number>;
  minute: Record<string, number>;
}

export interface AgentAuthRouterDashboardQuotaWindow {
  bucket: string;
  windowMinutes: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  scope?: string;
}

export interface AgentAuthRouterDashboardLive {
  at: number;
  epoch?: string;
  scopes: Record<string, AgentAuthRouterDashboardScopeRates>;
  quota: Record<string, AgentAuthRouterDashboardQuotaWindow[]>;
  quotaAt: Record<string, number>;
  quotaChecking: string[];
}

export interface AgentAuthRouterDashboardRequest {
  id: number;
  startedAt: number;
  endedAt: number | null;
  client: string;
  accountId: string;
  poolId: string | null;
  sessionId: string | null;
  route: string;
  model: string | null;
  status: number | null;
  outcome: "active" | "ok" | "error" | "client_closed";
  usage: AgentAuthRouterDashboardUsage;
  estimated: boolean;
  cost: number | null;
  costFlags: number;
  isSelf: boolean;
}

export interface AgentAuthRouterDashboardSessionCost {
  cost: number;
  low: number;
  requests: number;
  unpriced: number;
  estimated: number;
}

export interface AgentAuthRouterDashboardSession {
  sessionId: string;
  client: string;
  accountIds: string[];
  model: string | null;
  firstAt: number;
  lastAt: number;
  requests: number;
  errors: number;
  usage: AgentAuthRouterDashboardUsage;
  estimated: boolean;
  cost: AgentAuthRouterDashboardSessionCost;
  isSelf: boolean;
}

export interface AgentAuthRouterDashboardActivity {
  bucketMs: number;
  accounts: Record<string, (number | null)[]>;
}

export interface AgentAuthRouterDashboardCost {
  total: number;
  estimated: boolean;
  unpriced: number;
}

export interface AgentAuthRouterDashboardSnapshot {
  integrationId: string;
  integrationName: string;
  grantAll: boolean;
  showFableQuota: boolean;
  limitResetsEnabled: boolean;
  range: AgentAuthRouterDashboardRange | string;
  overview: AgentAuthRouterOverview;
  live: AgentAuthRouterDashboardLive;
  requests: AgentAuthRouterDashboardRequest[];
  sessions: AgentAuthRouterDashboardSession[];
  activity: AgentAuthRouterDashboardActivity | null;
  cost: AgentAuthRouterDashboardCost | null;
}

export type AgentAuthRouterDashboardResponse =
  | ({ telemetrySupported: true } & AgentAuthRouterDashboardSnapshot)
  | {
      telemetrySupported: false;
      range: AgentAuthRouterDashboardRange;
      overview: AgentAuthRouterOverview;
    };

export type AgentAuthRouterPoolInput = Omit<AgentAuthRouterPool, "bindings">;
export interface AgentAuthRouterOverview {
  /** False for router-owned pools. Absent on legacy servers/routers. */
  canManagePools?: boolean;
  supportedPolicies?: AgentAuthRouterPoolPolicy[];
  /** Router display names; absent from routers before 2026-10-11. */
  policies?: AgentAuthRouterPolicyInfo[];
  admissionRefresh?: boolean;
  /** YA and AAR both validate tier-aware account selection. Absent means unavailable. */
  serviceTierSelection?: boolean;
  /**
   * Claude discovery when YA and AAR (`gateway-token-header-v1`) can keep
   * claude.ai connectors in a routed session. `login` is this computer's
   * claude.ai login, null without one. Absent means unavailable.
   */
  claudeAiConnectors?: { login: { email?: string } | null };
  /** AAR (`credits-v1`) admits a pool session that allows paid Codex credits. Absent means unavailable. */
  creditsSelection?: boolean;
  /** AAR (`session-size-v1`) accepts a fresh pool admission's session size hint. Absent means unavailable. */
  sessionSizeSelection?: boolean;
  observedAt: string;
  quotaFreshSeconds: number;
  pools: AgentAuthRouterPool[];
  accounts: (AgentAuthRouterAccount & {
    freshness: "fresh" | "stale" | "unknown";
    models: ModelInfo[];
    catalogAt: string | null;
    /**
     * The account's own Claude CLI model rows (AAR `catalog-cli-models-v1`),
     * mapped by YA's server exactly like the direct Claude model list. Absent
     * for Codex, older routers, and accounts whose CLI has not been read yet.
     */
    cliModels?: ModelInfo[];
    cliModelsAt?: string;
    attemptedAt: string | null;
    error: string | null;
    blocked?: "auth-unavailable" | "cooldown";
    cooldownUntil?: string;
    /** ISO timestamp when the saved login expires; absent on older routers. */
    loginExpiresAt?: string | null;
    /** Early renewal failure while the current access token remains usable until `expiresAt`. */
    renewalWarning?: AgentAuthRouterRenewalWarning | null;
    /** Codex accounts on `credits-v1` routers: whether the AAR owner lets sessions spend credits. */
    creditUse?: "on-request" | "blocked";
    /** When the saved login needs an interactive sign-in, as last read by the router. */
    loginExpiresAt?: string | null;
    /** `source` is absent from routers without quota-inference-headers-v1. */
    quota: {
      observedAt: string;
      source?: "probe" | "inference";
      ordinaryUsageAllowed?: boolean;
      /** When `ordinaryUsageAllowed` and `credits` were read; passive headers do not move it. */
      ordinaryUsageObservedAt?: string;
      planType?: string;
      planCapacityUnits?: number;
      /** Granted usage-limit resets, read only while the router setting is enabled. */
      limitResets?: AgentAuthRouterLimitResets;
      /**
       * Paid Codex credits read with the usage (AAR `credits-v1`). Codex spends
       * them once included usage runs out; `balance` is in the provider's own
       * credit units, not a currency.
       */
      credits?: {
        hasCredits: boolean;
        unlimited: boolean;
        balance: string | null;
        spendControlReached: boolean;
      };
    } | null;
    windows: {
      bucket: string;
      windowMinutes: number | null;
      usedPercent: number | null;
      remainingPercent: number | null;
      remainingCapacityUnits?: number | null;
      resetsAt: string | null;
      scope:
        | "all"
        | "opus"
        | "sonnet"
        | "gemini"
        | "gemini-argon"
        | "gemini-carbon"
        | "3p"
        | "unknown";
    }[];
  })[];
  selection?: {
    poolId: string;
    policy?: AgentAuthRouterPoolPolicy;
    model: string | null;
    decisions: {
      accountId: string;
      reason: string;
      evidence?: {
        headroomPercent: number | null;
        limitingBuckets: string[];
        reservations: number;
        catalogAt: string | null;
        quotaAt: string | null;
      };
    }[];
  };
}

/** Explicit effort must come from the selected account, never the direct login. */
export function routerModelSupportsThinking(
  model: ModelInfo | undefined,
  thinking: ThinkingOption = "auto",
  provider?: string,
): boolean {
  if (!model) return false;
  if (thinking === "auto" || thinking === "off") return true;
  if (
    model.supportsEffort === false ||
    model.supportsAdaptiveThinking === false
  )
    return false;
  const effort = thinking.replace(/^on:/, "");
  if (provider === "antigravity") {
    if (model.supportsEffort !== true) return false;
    if (model.supportedEffortLevels?.length)
      return model.supportedEffortLevels.some((level) => level === effort);
  }
  return !!model.supportedReasoningEfforts?.some(
    (r) =>
      r.reasoningEffort === effort ||
      (effort === "max" && r.reasoningEffort === "ultra"),
  );
}

/**
 * One row of AAR's `cliModels`: the account CLI's `initialize.models` entry,
 * the same shape as the Claude Agent SDK's `supportedModels()` rows.
 */
export interface AgentAuthRouterCliModel {
  value: string;
  displayName: string;
  description?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
}

const routerText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0
    ? value.slice(0, max)
    : undefined;

/**
 * Type-check and bound router-reported CLI rows with the same limits AAR
 * applies. YA does not rely on the router having done so.
 */
export function sanitizeRouterCliModels(
  value: unknown,
): AgentAuthRouterCliModel[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 64).flatMap((entry): AgentAuthRouterCliModel[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    if (
      typeof row.value !== "string" ||
      !row.value.length ||
      row.value.length > 200
    )
      return [];
    const model: AgentAuthRouterCliModel = {
      value: row.value,
      displayName: routerText(row.displayName, 200) ?? row.value,
    };
    const description = routerText(row.description, 300);
    if (description) model.description = description;
    if (
      typeof row.resolvedModel === "string" &&
      row.resolvedModel.length > 0 &&
      row.resolvedModel.length <= 200
    )
      model.resolvedModel = row.resolvedModel;
    for (const flag of [
      "supportsEffort",
      "supportsAdaptiveThinking",
      "supportsFastMode",
      "supportsAutoMode",
    ] as const) {
      if (typeof row[flag] === "boolean") model[flag] = row[flag];
    }
    if (Array.isArray(row.supportedEffortLevels))
      model.supportedEffortLevels = [
        ...new Set(
          row.supportedEffortLevels
            .slice(0, 16)
            .filter((level): level is string => typeof level === "string")
            .map((level) => level.slice(0, 32)),
        ),
      ];
    return [model];
  });
}

/**
 * The concrete catalog id a CLI row launches. The CLI reports extended-context
 * variants as `<id>[1m]`; router catalogs and admission use the bare id.
 */
export function routerCliModelTarget(model: ModelInfo): string | undefined {
  return model.resolvedModel?.replace(/\[1m\]$/, "") || undefined;
}

/**
 * What each CLI row launches across these accounts: the concrete id they all
 * report, or `null` when they disagree or report none. Empty when no account
 * carries CLI rows, as with routers older than `catalog-cli-models-v1`.
 */
export function routerAliasTargets(
  accounts: readonly { cliModels?: ModelInfo[] }[],
): Map<string, string | null> {
  const targets = new Map<string, string | null>();
  for (const account of accounts)
    for (const model of account.cliModels ?? []) {
      const target = routerCliModelTarget(model) ?? null;
      const previous = targets.get(model.id);
      targets.set(
        model.id,
        previous === undefined || previous === target ? target : null,
      );
    }
  return targets;
}

/**
 * Resolve a selection to a concrete catalog id. With CLI rows (`aliases`
 * non-empty) only the accounts' reported targets count; without them, only
 * ordinary family aliases are guessed, never composite modes or arbitrary
 * names.
 */
export function resolveRouterModel(
  model: string | null | undefined,
  models: readonly ModelInfo[],
  aliases?: ReadonlyMap<string, string | null>,
): string | undefined {
  if (!model) return undefined;
  if (models.some((m) => m.id === model)) return model;
  if (aliases?.size) {
    const target = aliases.get(model);
    return target && models.some((m) => m.id === target) ? target : undefined;
  }
  if (!["opus", "sonnet", "haiku", "fable"].includes(model)) return undefined;
  return models
    .filter((m) => m.id.startsWith(`claude-${model}-`))
    .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0]?.id;
}

function resolveAntigravityRouterModel(
  modelId: string,
  models: readonly ModelInfo[],
): { modelId: string; embeddedEffort?: EffortLevel } | undefined {
  if (models.some((row) => row.id === modelId)) return { modelId };
  const embeddedEffort = EFFORT_LEVEL_ORDER.find((level) =>
    modelId.endsWith(`-${level}`),
  );
  if (!embeddedEffort) return undefined;
  const base = modelId.slice(0, -(embeddedEffort.length + 1));
  // Keep the requested level even when this account cannot serve it. Otherwise
  // a fallback to the current pin's base id would silently switch to Auto.
  if (models.some((row) => row.id === base))
    return { modelId: base, embeddedEffort };
}

/** Resolve the preferred available model and carry forward its legacy effort. */
export function resolveRouterSessionModel(
  provider: string,
  candidates: readonly string[],
  models: readonly ModelInfo[],
): { modelId: string; embeddedEffort?: EffortLevel } | undefined {
  if (provider !== "antigravity") {
    for (const candidate of candidates) {
      const modelId = resolveRouterModel(candidate, models);
      if (modelId) return { modelId };
    }
    return undefined;
  }

  const resolved = candidates.flatMap(
    (candidate) => resolveAntigravityRouterModel(candidate, models) ?? [],
  );
  const preferred = resolved[0];
  if (!preferred || preferred.embeddedEffort) return preferred;
  // A live process can report the base id while the saved id still carries
  // the requested effort.
  return (
    resolved.find(
      ({ modelId, embeddedEffort }) =>
        modelId === preferred.modelId && embeddedEffort,
    ) ?? preferred
  );
}

export function routerThinkingOption(
  settings?: { thinking?: ThinkingConfig | null; effort?: EffortLevel | null },
  embeddedEffort?: EffortLevel,
): ThinkingOption {
  if (settings?.thinking?.type === "disabled") return "off";
  const effort = settings?.effort ?? embeddedEffort;
  return effort ? `on:${effort}` : "auto";
}

/** Tier availability belongs to the pinned account and exact model. */
export function routerModelSupportsServiceTier(
  model: ModelInfo | undefined,
  tier?: string | null,
): boolean {
  return (
    !!model &&
    (!tier ||
      tier === "default" ||
      !!model.serviceTiers?.some((t) => t.id === tier))
  );
}
