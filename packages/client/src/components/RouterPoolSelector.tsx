import optionStyles from "./NewSessionOptionsPanel.module.css";
import {
  resolveRouterModel,
  routerAliasTargets,
  routerModelSupportsThinking,
  routerModelSupportsServiceTier,
  type AgentAuthRouterOverview,
  type AgentAuthRouterPool,
  type AgentAuthRouterPoolPolicy,
  type AgentAuthRouterSelectionEntry,
  type AppSessionSummary,
  type EffortLevel,
  type ModelInfo,
  type ProviderSessionDefaults,
  type ThinkingOption,
} from "@yep-anywhere/shared";
import { memo, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { FilterDropdown, type FilterOption } from "./FilterDropdown";
import styles from "./RouterPoolSelector.module.css";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
export interface RouterSelection {
  sourceKey: string;
  routerId?: string;
  poolId: string;
  /** A picked account; the router pins it with policy "manual". */
  accountId: string;
  /** A policy overriding the pool default; absent means the default. */
  policy?: string;
}

export function preferredRouterSelection(
  defaults: ProviderSessionDefaults,
  sourceKey: string,
): RouterSelection | null {
  return defaults.routerPoolId
    ? {
        sourceKey,
        poolId: defaults.routerPoolId,
        ...(defaults.routerId ? { routerId: defaults.routerId } : {}),
        accountId: defaults.routerAccountId ?? "",
        ...(defaults.routerPolicy ? { policy: defaults.routerPolicy } : {}),
      }
    : null;
}

type RouterPoolTarget = Pick<RouterSelection, "routerId" | "poolId">;

export function encodeRouterPoolChoice({ routerId, poolId }: RouterPoolTarget) {
  return routerId ? JSON.stringify([routerId, poolId]) : poolId;
}

export function routerPoolChoices(
  routers: readonly AgentAuthRouterSelectionEntry[],
  provider: string,
) {
  const ordered = [...routers].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  );
  return ordered.flatMap((router) => {
    const data = router.overview;
    if (!data || router.error) return [];
    const routerId = router.routerId || undefined;
    return data.pools
      .filter((pool) => pool.provider === provider)
      .map((pool, index) => ({
        pool,
        data,
        routerId,
        key: encodeRouterPoolChoice({ routerId, poolId: pool.id }),
        groupLabelBefore:
          routers.length > 1 && index === 0 ? router.label : undefined,
        triggerLabel:
          routers.length > 1 ? `${pool.name} · ${router.label}` : undefined,
      }));
  });
}

export function overviewForRouter(
  routers: readonly AgentAuthRouterSelectionEntry[],
  routerId: string | undefined,
) {
  const router = routers.find((entry) => entry.routerId === (routerId ?? ""));
  return router && !router.error ? router.overview : null;
}

/** Restore only currently usable preferences, without changing the saved pick. */
export function restoreRouterSelection(
  preference: RouterSelection | null,
  routers: readonly AgentAuthRouterSelectionEntry[],
  provider: string | null,
  model: string | null,
  thinking: ThinkingOption,
): RouterSelection | null {
  if (!preference || !provider) return null;
  const legacyDiscovery = routers.every(({ routerId }) => !routerId);
  const choice = routerPoolChoices(routers, provider).find(
    ({ pool, routerId }) =>
      pool.id === preference.poolId &&
      (legacyDiscovery ||
        !preference.routerId ||
        routerId === preference.routerId),
  );
  if (!choice) return null;
  const { pool, data, routerId } = choice;
  const members = routerPoolMembers(data, pool.id, provider, model, thinking);
  if (!members.length) return null;
  const restored =
    preference.routerId === routerId ? preference : { ...preference, routerId };
  if (preference.accountId) {
    return members.some((a) => a.id === preference.accountId) ? restored : null;
  }
  if (
    preference.policy &&
    !routerPolicies(data).some((p) => p.id === preference.policy)
  )
    return null;
  return (preference.policy ?? pool.policy) === "manual" && members.length !== 1
    ? null
    : restored;
}

const DIRECT = "";

const POLICY_OPTION = "policy:";

/** The router's English name for a policy, or its id. */
export function routerPolicyLabel(
  data: Pick<AgentAuthRouterOverview, "policies"> | null | undefined,
  policy: AgentAuthRouterPoolPolicy,
): string {
  return data?.policies?.find((p) => p.id === policy)?.label ?? policy;
}

/** Policies the router offers, in its order. */
function routerPolicies(data: AgentAuthRouterOverview | null) {
  return (
    data?.policies ??
    data?.supportedPolicies?.map((id) => ({ id, label: id })) ??
    []
  );
}

const EFFORT_KEYS = {
  low: "effortLevelLowLabel",
  medium: "effortLevelMediumLabel",
  high: "effortLevelHighLabel",
  xhigh: "effortLevelExtraHighLabel",
  max: "effortLevelMaxLabel",
} as const satisfies Record<EffortLevel, string>;

const WINDOW_SHORT_KEYS = {
  five_hour: "routerWindowShortFiveHour",
  seven_day: "routerWindowShortWeekly",
  seven_day_opus: "routerWindowShortWeeklyOpus",
  seven_day_sonnet: "routerWindowShortWeeklySonnet",
  seven_day_oauth_apps: "routerWindowShortWeeklyApps",
  "gemini-5h": "routerWindowShortGeminiFiveHour",
  "gemini-weekly": "routerWindowShortGeminiWeekly",
  "3p-5h": "routerWindowShortThirdPartyFiveHour",
  "3p-weekly": "routerWindowShortThirdPartyWeekly",
  "gemini-argon-wtu-weekly": "routerWindowShortArgonWeekly",
  "gemini-carbon-wtu-weekly": "routerWindowShortCarbonWeekly",
} as const;

type OverviewAccount = AgentAuthRouterOverview["accounts"][number];
type QuotaWindow = OverviewAccount["windows"][number];
type Translate = ReturnType<typeof useI18n>["t"];
export type RouterBinding = NonNullable<AppSessionSummary["routerBinding"]>;

/**
 * Compact session-header label for a pin: the saved pool and account names,
 * never the raw account id. Pins saved before names were kept fall back to
 * the policy.
 */
export function routerBindingChip(
  t: Translate,
  binding: RouterBinding,
  action:
    | "routerChipTooltipOpen"
    | "routerChipTooltipSwitch" = "routerChipTooltipOpen",
): { label: string; tooltip: string } {
  const policy = binding.policyLabel ?? binding.policy;
  const names = [binding.poolName, binding.accountDisplayName].filter(Boolean);
  return {
    label: names.join(" · ") || policy || t("routerChipFallback"),
    tooltip: [
      t("routerChipTooltipTitle"),
      binding.routerLabel &&
        t("routerChipTooltipRouter", { router: binding.routerLabel }),
      binding.poolName &&
        t("routerChipTooltipPool", { pool: binding.poolName }),
      t("routerChipTooltipAccount", {
        account: binding.accountDisplayName ?? binding.accountId,
      }),
      policy && t("routerChipTooltipPolicy", { policy }),
      binding.reason,
      t(action),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/** Enabled accounts whose models a selection can launch: the pool's, or all. */
export function routedAccounts(
  data: AgentAuthRouterOverview | null,
  provider: string | null,
  poolId?: string,
): OverviewAccount[] {
  const pool = data?.pools.find((p) => p.id === poolId);
  return (data?.accounts ?? []).filter(
    (a) =>
      a.enabled &&
      a.provider === provider &&
      (!poolId || pool?.accountIds.includes(a.id)),
  );
}

export function routedModels(
  data: AgentAuthRouterOverview | null,
  provider: string | null,
  poolId?: string,
): ModelInfo[] {
  const result = new Map<string, ModelInfo>();
  for (const a of routedAccounts(data, provider, poolId)) {
    for (const model of a.models) {
      const previous = result.get(model.id);
      result.set(model.id, {
        ...model,
        supportsEffort: model.supportsEffort ?? false,
        ...(previous
          ? {
              supportsEffort: !!(
                previous.supportsEffort || model.supportsEffort
              ),
              supportsAdaptiveThinking:
                previous.supportsAdaptiveThinking ||
                model.supportsAdaptiveThinking,
              serviceTiers: [
                ...new Map(
                  [
                    ...(previous.serviceTiers ?? []),
                    ...(model.serviceTiers ?? []),
                  ].map((t) => [t.id, t]),
                ).values(),
              ],
              supportedReasoningEfforts: [
                ...new Map(
                  [
                    ...(previous.supportedReasoningEfforts ?? []),
                    ...(model.supportedReasoningEfforts ?? []),
                  ].map((e) => [e.reasoningEffort, e]),
                ).values(),
              ],
            }
          : {}),
      });
    }
  }
  return [...result.values()];
}

/** Every overview account the pool names for this provider, enabled or not. */
export function routerPoolAccounts(
  data: AgentAuthRouterOverview | null,
  poolId: string,
  provider: string | null,
): OverviewAccount[] {
  const pool = data?.pools.find(
    (p) => p.id === poolId && p.provider === provider,
  );
  return (
    data?.accounts.filter(
      (a) => a.provider === provider && pool?.accountIds.includes(a.id),
    ) ?? []
  );
}

export function routerPoolMembers(
  data: AgentAuthRouterOverview | null,
  poolId: string,
  provider: string | null,
  model: string | null,
  thinking: ThinkingOption,
  serviceTier?: string | null,
) {
  const concreteModel = resolveRouterModel(
    model,
    routedModels(data, provider, poolId),
    routerAliasTargets(routedAccounts(data, provider, poolId)),
  );
  return routerPoolAccounts(data, poolId, provider).filter(
    (a) =>
      a.enabled &&
      routerModelSupportsThinking(
        a.models.find((m) => m.id === concreteModel),
        thinking,
        a.provider,
      ) &&
      routerModelSupportsServiceTier(
        a.models.find((m) => m.id === concreteModel),
        serviceTier,
      ),
  );
}

/**
 * When the form holds the synthetic `"default"` placeholder (which direct
 * providers use, but AAR accounts do not advertise unless resolved via CLI
 * aliases), pick a concrete model this pool can run along with its compatible
 * members so the user can choose the pool first instead of hitting a dead end.
 */
export function routerPoolFallbackModel(
  data: AgentAuthRouterOverview | null,
  poolId: string,
  provider: string | null,
  thinking: ThinkingOption,
  serviceTier?: string | null,
): { model: ModelInfo; members: OverviewAccount[] } | undefined {
  const poolModels = routedModels(data, provider, poolId);
  if (!poolModels.length) return undefined;
  const ordered = [
    ...poolModels.filter((m) => m.isDefault),
    ...poolModels.filter((m) => !m.isDefault),
  ];
  for (const candidate of ordered) {
    const members = routerPoolMembers(
      data,
      poolId,
      provider,
      candidate.id,
      thinking,
      serviceTier,
    );
    if (members.length) return { model: candidate, members };
  }
  return undefined;
}

export interface RouterAccountIssue {
  /** A blocking issue makes the account unselectable; advice does not. */
  blocking: boolean;
  text: string;
}

function effortLabel(t: Translate, thinking: ThinkingOption): string {
  const effort = thinking.replace(/^on:/, "") as EffortLevel;
  return EFFORT_KEYS[effort] ? t(EFFORT_KEYS[effort]) : effort;
}

function antigravityModelScope(
  concreteModel: string | undefined,
): "gemini" | "gemini-argon" | "gemini-carbon" | "3p" | undefined {
  if (!concreteModel) return undefined;
  const lower = concreteModel.toLowerCase();
  if (lower.startsWith("gemini-pro-orchestrator-")) return undefined;
  if (lower.startsWith("gemini-")) {
    if (lower.includes("argon")) return "gemini-argon";
    if (lower.includes("carbon")) return "gemini-carbon";
    return "gemini";
  }
  if (lower.startsWith("claude-") || lower.startsWith("gpt-")) return "3p";
  return undefined;
}

/** Windows that bound the selected model: provider-wide or the model's family. */
function applicableAccountWindows(
  account: OverviewAccount,
  concreteModel: string | undefined,
): QuotaWindow[] {
  const windows = account.windows ?? [];
  if (account.provider === "antigravity") {
    const scope = antigravityModelScope(concreteModel);
    if (!scope) return windows.filter((w) => w.scope === "all");
    const hasDedicated =
      (scope === "gemini-argon" || scope === "gemini-carbon") &&
      windows.some((w) => w.scope === scope);
    return windows.filter(
      (w) =>
        w.scope === "all" ||
        w.scope === scope ||
        (!hasDedicated &&
          (scope === "gemini-argon" || scope === "gemini-carbon") &&
          w.scope === "gemini"),
    );
  }
  return windows.filter(
    (w) =>
      w.scope === "all" ||
      (w.scope !== "unknown" && !!concreteModel?.includes(w.scope)),
  );
}

function quotaExhausted(
  account: OverviewAccount,
  concreteModel: string | undefined,
): boolean {
  if (
    account.provider === "codex" &&
    account.quota?.ordinaryUsageAllowed !== undefined
  )
    return !account.quota.ordinaryUsageAllowed;
  return applicableAccountWindows(account, concreteModel).some(
    (w) => w.remainingPercent === 0,
  );
}

/** Lowest remaining percent among the windows that bound the model. */
export function tightestRemaining(
  account: OverviewAccount,
  concreteModel: string | undefined,
): number | null {
  const percents = applicableAccountWindows(account, concreteModel)
    .filter((w) => w.remainingPercent !== null)
    .map((w) => w.remainingPercent as number);
  const remaining = percents.length ? Math.min(...percents) : null;
  return remaining === 0 && account.quota?.ordinaryUsageAllowed === true
    ? null
    : remaining;
}

const LOGIN_EXPIRY_WARN_MS = 3 * 86_400_000;

/**
 * Non-blocking warning for an upcoming login expiry or early token renewal
 * failure, giving a heads-up before the account stops working.
 */
export function routerAccountLoginWarning(
  t: Translate,
  account: Pick<OverviewAccount, "loginExpiresAt" | "renewalWarning">,
  now = Date.now(),
): string | null {
  const loginExpiresAt =
    typeof account.loginExpiresAt === "string" ? account.loginExpiresAt : null;
  const loginExpiresAtMs = loginExpiresAt ? Date.parse(loginExpiresAt) : NaN;
  const hasValidLoginExpiry = Number.isFinite(loginExpiresAtMs);

  const warning = account.renewalWarning;
  if (
    warning &&
    (warning.state === "login_required" ||
      warning.state === "renewal_failed") &&
    typeof warning.expiresAt === "string"
  ) {
    const renewalExpiresAtMs = Date.parse(warning.expiresAt);
    if (Number.isFinite(renewalExpiresAtMs)) {
      const useLoginExpiry =
        warning.state === "login_required" &&
        hasValidLoginExpiry &&
        loginExpiresAtMs < renewalExpiresAtMs;
      const effectiveMs = useLoginExpiry
        ? loginExpiresAtMs
        : renewalExpiresAtMs;
      const effectiveIso = useLoginExpiry
        ? (loginExpiresAt as string)
        : warning.expiresAt;
      if (effectiveMs <= now) return t("routerReasonLoginExpired");
      return t(
        warning.state === "login_required"
          ? "routerReasonRenewalLoginRequired"
          : "routerReasonRenewalFailed",
        { time: formatReset(effectiveIso, now) },
      );
    }
  }

  if (hasValidLoginExpiry) {
    const remainingMs = loginExpiresAtMs - now;
    if (remainingMs <= 0) return t("routerReasonLoginExpired");
    if (remainingMs <= LOGIN_EXPIRY_WARN_MS)
      return t("routerReasonLoginExpiring", {
        time: formatReset(loginExpiresAt as string, now),
      });
  }
  return null;
}

/**
 * Why an account cannot, or may not, serve the selection, derived only from
 * the overview YA already holds. Cached quota and auth states are advice:
 * AAR decides at launch, so they never make an account unselectable here.
 */
export function routerAccountIssue(
  t: Translate,
  account: OverviewAccount,
  model: string | null,
  modelLabel: string,
  concreteModel: string | undefined,
  thinking: ThinkingOption,
  serviceTier?: string | null,
  now = Date.now(),
): RouterAccountIssue | null {
  if (!account.enabled)
    return { blocking: true, text: t("routerReasonDisabled") };
  if (!model) return { blocking: true, text: t("routerReasonChooseModel") };
  const catalogModel = account.models.find((m) => m.id === concreteModel);
  if (!catalogModel)
    return {
      blocking: true,
      text: t("routerReasonModelUnavailable", { model: modelLabel }),
    };
  if (!routerModelSupportsThinking(catalogModel, thinking, account.provider))
    return {
      blocking: true,
      text: t("routerReasonEffortUnsupported", {
        effort: effortLabel(t, thinking),
      }),
    };
  if (!routerModelSupportsServiceTier(catalogModel, serviceTier))
    return { blocking: true, text: t("routerReasonSpeedUnsupported") };
  if (account.blocked === "auth-unavailable")
    return { blocking: false, text: t("routerReasonAuthBlocked") };
  if (account.blocked === "cooldown")
    return {
      blocking: false,
      text: account.cooldownUntil
        ? t("routerReasonCooldownUntil", {
            time: new Date(account.cooldownUntil).toLocaleTimeString(),
          })
        : t("routerReasonCooldown"),
    };
  if (quotaExhausted(account, concreteModel))
    return { blocking: false, text: t("routerReasonExhausted") };
  const loginWarning = routerAccountLoginWarning(t, account, now);
  if (loginWarning) return { blocking: false, text: loginWarning };
  return null;
}

/** Why no account in the pool can serve the selection. */
export function poolReason(
  t: Translate,
  accounts: OverviewAccount[],
  model: string | null,
  modelLabel: string,
  concreteModel: string | undefined,
  thinking: ThinkingOption,
  serviceTier?: string | null,
  { canChangeModel = false }: { canChangeModel?: boolean } = {},
): string {
  const enabled = accounts.filter((a) => a.enabled);
  if (!enabled.length) return t("routerReasonNoEnabledAccounts");
  if (!model) return t("routerReasonChooseModel");
  const offering = enabled.filter((a) =>
    a.models.some((m) => m.id === concreteModel),
  );
  if (!offering.length) {
    if (
      canChangeModel &&
      model === "default" &&
      enabled.some((a) => a.models.length > 0)
    ) {
      const anySupportsThinking = enabled.some((a) =>
        a.models.some((m) =>
          routerModelSupportsThinking(m, thinking, a.provider),
        ),
      );
      if (!anySupportsThinking) {
        return t("routerReasonNoAccountSupportsEffort", {
          effort: effortLabel(t, thinking),
        });
      }
      if (serviceTier) {
        return t("routerReasonSpeedUnsupported");
      }
    }
    return t(
      canChangeModel
        ? "routerReasonNoAccountOffersTryAnotherModel"
        : "routerReasonNoAccountOffers",
      { model: modelLabel },
    );
  }
  if (
    offering.some((a) =>
      routerModelSupportsThinking(
        a.models.find((m) => m.id === concreteModel),
        thinking,
        a.provider,
      ),
    ) &&
    serviceTier
  )
    return t("routerReasonSpeedUnsupported");
  return t("routerReasonNoAccountSupportsEffort", {
    effort: effortLabel(t, thinking),
  });
}

function windowShortLabel(t: Translate, w: QuotaWindow): string {
  const key = WINDOW_SHORT_KEYS[w.bucket as keyof typeof WINDOW_SHORT_KEYS];
  if (key) return t(key);
  if (w.windowMinutes === null) return w.bucket;
  return w.windowMinutes < 1440
    ? t("routerWindowShortHours", {
        hours: Math.max(1, Math.round(w.windowMinutes / 60)),
      })
    : t("routerWindowShortDays", {
        days: Math.max(1, Math.round(w.windowMinutes / 1440)),
      });
}

/**
 * A time of day for resets later today; month and day otherwise. A bare
 * time reads as today, so a reset tomorrow evening, though under 24 hours
 * away, must carry its date.
 */
export function formatReset(resetsAt: string, now = Date.now()): string {
  const at = new Date(resetsAt);
  const today = new Date(now);
  const sameDay =
    at.getFullYear() === today.getFullYear() &&
    at.getMonth() === today.getMonth() &&
    at.getDate() === today.getDate();
  return at.toLocaleString(
    undefined,
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  );
}

function remainingTone(percent: number | null): string {
  if (percent === null) return styles.quotaUnknown ?? "";
  if (percent <= 0) return styles.quotaDanger ?? "";
  if (percent < 25) return styles.quotaWarning ?? "";
  return "";
}

const OBSERVATION_AGE_QUIET_MS = 10 * 60 * 1000;

/**
 * How long ago the quota was observed, or null when recent enough to leave
 * unsaid. AAR's own `freshness` flag turns stale after two minutes because it
 * gates automatic admission; that threshold says nothing useful to a person.
 * An observation AAR took from a proxied response's rate-limit headers is
 * worded as coming from a request, since no check was run.
 */
export function observationAge(
  t: Translate,
  observedAt: string,
  now = Date.now(),
  source: "probe" | "inference" = "probe",
): string | null {
  const age = now - Date.parse(observedAt);
  if (!Number.isFinite(age) || age < OBSERVATION_AGE_QUIET_MS) return null;
  const inference = source === "inference";
  if (age < 60 * 60 * 1000)
    return t(
      inference ? "routerQuotaUsedMinutes" : "routerQuotaCheckedMinutes",
      { minutes: Math.round(age / 60000) },
    );
  if (age < 24 * 60 * 60 * 1000)
    return t(inference ? "routerQuotaUsedHours" : "routerQuotaCheckedHours", {
      hours: Math.round(age / 3600000),
    });
  return t(inference ? "routerQuotaUsedOn" : "routerQuotaCheckedOn", {
    date: new Date(observedAt).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    }),
  });
}

/** Every cached quota window for the account, one short line each. */
function AccountQuota({ account }: { account: OverviewAccount }) {
  const { t } = useI18n();
  const windows = account.windows ?? [];
  if (!account.quota && !windows.length)
    return (
      <span className={`${styles.quota} ${styles.quotaUnknown}`}>
        {t("routerQuotaNotObserved")}
      </span>
    );
  const age = account.quota
    ? observationAge(
        t,
        account.quota.observedAt,
        Date.now(),
        account.quota.source ?? "probe",
      )
    : null;
  return (
    <span
      className={styles.quota}
      title={
        account.quota
          ? t("routerQuotaObservedTitle", {
              time: new Date(account.quota.observedAt).toLocaleString(),
            })
          : undefined
      }
    >
      {windows.map((w) => (
        <span
          key={w.bucket}
          className={remainingTone(
            account.quota?.ordinaryUsageAllowed && w.remainingPercent === 0
              ? null
              : w.remainingPercent,
          )}
        >
          {account.quota?.ordinaryUsageAllowed && w.remainingPercent === 0
            ? t("subscriptionUsageAllowed")
            : w.remainingPercent === null
              ? t("routerQuotaLineUnknown", { window: windowShortLabel(t, w) })
              : w.resetsAt
                ? t("routerQuotaLine", {
                    window: windowShortLabel(t, w),
                    percent: Math.round(w.remainingPercent),
                    reset: formatReset(w.resetsAt),
                  })
                : t("routerQuotaLineNoReset", {
                    window: windowShortLabel(t, w),
                    percent: Math.round(w.remainingPercent),
                  })}
          {w.remainingCapacityUnits != null && (
            <>
              {" "}
              ·{" "}
              {t("subscriptionUsageCapacity", {
                units: w.remainingCapacityUnits,
              })}
            </>
          )}
        </span>
      ))}
      {age && <span className={styles.quotaUnknown}>{age}</span>}
      {account.error && (
        <span className={styles.quotaWarning} title={account.error}>
          {t("routerQuotaRefreshFailed")}
        </span>
      )}
    </span>
  );
}

type RouterStatusTone = "ready" | "advice" | "blocked";

const TONES: Record<RouterStatusTone, string | undefined> = {
  ready: styles.ready,
  advice: styles.advice,
  blocked: styles.blocked,
};

function statusDot(tone: RouterStatusTone) {
  return <span className={`${styles.dot} ${TONES[tone]}`} />;
}

/**
 * A labelled dropdown section styled like New Session's other options. The
 * existing session's Account pane uses it too, so both surfaces match.
 */
export function RouterDropdownSection({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`${optionStyles.newSessionHelperSection} ${styles.section}`}
      data-new-session-helper-section
    >
      <h3>{label}</h3>
      {children}
    </div>
  );
}

/** Rows shared by New Session's selector and the session Account pane. */
export function routerDirectOption(
  t: Translate,
  disabled: boolean,
  label = t("routerDirect"),
): FilterOption<string> {
  return {
    value: DIRECT,
    label,
    description: t("routerDirectDescription"),
    icon: statusDot("ready"),
    disabled,
  };
}

/** A held choice the router no longer lists; visible but not selectable. */
export function routerHeldOption(
  value: string,
  label: string,
): FilterOption<string> {
  return { value, label, icon: statusDot("blocked"), disabled: true };
}

export function routerPoolOption(
  t: Translate,
  pool: { id: string; name: string; accountIds: string[] },
  {
    compatible,
    modelLabel,
    reason,
    best,
    policyLabel,
    disabled,
    switchesModel = false,
  }: {
    compatible: number;
    modelLabel: string;
    /** Why no account fits; shown when `compatible` is zero. */
    reason: string;
    /** Best remaining percent among the fitting accounts. */
    best: number | null;
    policyLabel?: string;
    disabled: boolean;
    /** True when selecting this pool replaces the placeholder `"default"` model. */
    switchesModel?: boolean;
  },
): FilterOption<string> {
  return {
    value: pool.id,
    label: pool.name,
    description: [
      policyLabel,
      compatible
        ? t(
            switchesModel
              ? "routerPoolSwitchesModel"
              : "routerPoolCompatibleAccounts",
            {
              count: compatible,
              total: pool.accountIds.length,
              model: modelLabel,
            },
          )
        : reason,
      best !== null &&
        t("routerPoolBestRemaining", { percent: Math.round(best) }),
    ]
      .filter(Boolean)
      .join(" · "),
    icon: statusDot(compatible ? "ready" : "blocked"),
    disabled: disabled || compatible === 0,
  };
}

/** Best remaining percent among accounts, each judged by its own model. */
export function bestRemaining(
  accounts: OverviewAccount[],
  concreteModel: (account: OverviewAccount) => string | undefined,
): number | null {
  const remaining = accounts
    .map((a) => tightestRemaining(a, concreteModel(a)))
    .filter((r): r is number => r !== null);
  return remaining.length ? Math.max(...remaining) : null;
}

export function routerAccountOption(
  t: Translate,
  account: OverviewAccount,
  index: number,
  issue: RouterAccountIssue | null,
  disabled: boolean,
  note?: string,
): FilterOption<string> {
  return {
    value: account.id,
    label:
      account.displayName || t("routerAccountNumber", { number: index + 1 }),
    description: [note, issue?.text].filter(Boolean).join(" · ") || undefined,
    icon: statusDot(issue ? (issue.blocking ? "blocked" : "advice") : "ready"),
    meta: <AccountQuota account={account} />,
    disabled: disabled || !!issue?.blocking,
  };
}

export const RouterPoolSelector = memo(function RouterPoolSelector({
  routers,
  failedRouters,
  provider,
  model,
  thinking,
  value,
  onChange,
  sourceKey,
  busy,
  restorePending = false,
  error,
  retry,
  disabled,
  showCaption = false,
  serviceTier,
}: {
  routers: readonly AgentAuthRouterSelectionEntry[];
  failedRouters: readonly AgentAuthRouterSelectionEntry[];
  provider: string;
  model: string | null;
  thinking: ThinkingOption;
  value: RouterSelection | null;
  onChange: (
    value: RouterSelection | null,
    options?: { model?: string },
  ) => void;
  sourceKey: string;
  busy: boolean;
  restorePending?: boolean;
  error: boolean;
  retry: () => void;
  disabled: boolean;
  showCaption?: boolean;
  serviceTier?: string | null;
}) {
  const { t } = useI18n();
  const choices = routerPoolChoices(routers, provider);
  if (
    !value &&
    !choices.length &&
    !error &&
    !failedRouters.length &&
    !restorePending
  )
    return null;
  const selectedKey = value ? encodeRouterPoolChoice(value) : DIRECT;
  const selected = choices.find((choice) => choice.key === selectedKey);
  const pool = selected?.pool;
  const data = selected?.data ?? null;
  const members = value?.poolId
    ? routerPoolMembers(
        data,
        value.poolId,
        provider,
        model,
        thinking,
        serviceTier,
      )
    : [];
  const unavailable = !!value && (!pool || !members.length);
  const poolLabel = t("routerPool");
  const accountLabel = t("routerAccount");
  const describePool = (
    data: AgentAuthRouterOverview,
    pool: AgentAuthRouterPool,
    key: string,
  ) => {
    const poolId = pool.id;
    const accounts = routerPoolAccounts(data, poolId, provider);
    const poolModels = routedModels(data, provider, poolId);
    const concreteModel = resolveRouterModel(
      model,
      poolModels,
      routerAliasTargets(routedAccounts(data, provider, poolId)),
    );
    const modelLabel =
      poolModels.find((m) => m.id === concreteModel)?.name ?? model ?? "";
    const fallback =
      model === "default" && !concreteModel && selectedKey !== key
        ? routerPoolFallbackModel(data, poolId, provider, thinking, serviceTier)
        : undefined;
    return { accounts, concreteModel, modelLabel, fallback };
  };
  const poolAccounts = selected
    ? describePool(selected.data, selected.pool, selectedKey)
    : null;
  // Any pool offers its default, the router's other automatic policies, and
  // each account. The pool's policy is only a default.
  const listed = routerPolicies(data);
  const automatic = pool
    ? [
        ...(listed.some((p) => p.id === pool.policy)
          ? []
          : [{ id: pool.policy, label: pool.policy }]),
        ...listed,
      ]
        .filter((p) => p.id !== "manual")
        .sort(
          (a, b) => Number(b.id === pool.policy) - Number(a.id === pool.policy),
        )
    : [];
  const chooseAccount =
    pool && poolAccounts?.accounts.length ? (
      <RouterDropdownSection label={accountLabel}>
        <FilterDropdown<string>
          label={accountLabel}
          options={[
            ...automatic.map((p) => ({
              value: `${POLICY_OPTION}${p.id}`,
              label: p.label,
              description:
                p.id === pool.policy ? t("routerPolicyPoolDefault") : undefined,
              icon: statusDot(members.length ? "ready" : "blocked"),
              disabled: disabled || !members.length,
            })),
            ...poolAccounts.accounts.map((a, index) =>
              routerAccountOption(
                t,
                a,
                index,
                routerAccountIssue(
                  t,
                  a,
                  model,
                  poolAccounts.modelLabel,
                  poolAccounts.concreteModel,
                  thinking,
                  serviceTier,
                ),
                disabled,
              ),
            ),
          ]}
          selected={
            value?.accountId
              ? [value.accountId]
              : value?.policy
                ? [`${POLICY_OPTION}${value.policy}`]
                : pool.policy !== "manual"
                  ? [`${POLICY_OPTION}${pool.policy}`]
                  : members.length === 1 && members[0]
                    ? [members[0].id]
                    : []
          }
          onChange={([choice]) => {
            if (disabled || !value || choice === undefined) return;
            if (!choice.startsWith(POLICY_OPTION))
              return onChange({
                ...value,
                accountId: choice,
                policy: undefined,
              });
            const policy = choice.slice(POLICY_OPTION.length);
            onChange({
              ...value,
              accountId: "",
              policy: policy === pool.policy ? undefined : policy,
            });
          }}
          multiSelect={false}
          placeholder={t("routerPoolChooseAccount")}
          fullWidth
          triggerClassName={styles.leftAlignedTrigger}
        />
        {showCaption && (
          <p className={styles.caption}>{t("routerAccountCaption")}</p>
        )}
      </RouterDropdownSection>
    ) : null;
  return (
    <>
      <RouterDropdownSection label={poolLabel}>
        <FilterDropdown<string>
          label={poolLabel}
          options={[
            routerDirectOption(
              t,
              disabled,
              routers.length > 1 ? t("sessionAccountDirectLogin") : undefined,
            ),
            ...(value?.poolId && !pool
              ? [routerHeldOption(selectedKey, t("routerPoolUnavailable"))]
              : []),
            ...choices.map(({ pool: p, data, key, groupLabelBefore }) => {
              const { accounts, concreteModel, modelLabel, fallback } =
                describePool(data, p, key);
              const compatible =
                fallback?.members ??
                routerPoolMembers(
                  data,
                  p.id,
                  provider,
                  model,
                  thinking,
                  serviceTier,
                );
              const effectiveConcrete = fallback?.model.id ?? concreteModel;
              return {
                ...routerPoolOption(t, p, {
                  policyLabel: routerPolicyLabel(data, p.policy),
                  compatible: compatible.length,
                  modelLabel: fallback?.model.name ?? modelLabel,
                  switchesModel: Boolean(fallback),
                  reason: poolReason(
                    t,
                    accounts,
                    model,
                    modelLabel,
                    concreteModel,
                    thinking,
                    serviceTier,
                    { canChangeModel: true },
                  ),
                  best: bestRemaining(compatible, () => effectiveConcrete),
                  disabled: disabled || error,
                }),
                value: key,
                groupLabelBefore,
              };
            }),
          ]}
          selected={restorePending ? [] : [selectedKey]}
          triggerContent={selected?.triggerLabel}
          placeholder={t("routerChecking")}
          onChange={([key]) => {
            if (disabled || key === undefined) return;
            if (key === DIRECT) return onChange(null);
            const choice = choices.find((item) => item.key === key);
            if (!choice) return;
            const nextSelection = {
              sourceKey,
              poolId: choice.pool.id,
              ...(choice.routerId ? { routerId: choice.routerId } : {}),
              accountId: "",
            };
            const { fallback } = describePool(choice.data, choice.pool, key);
            if (fallback) {
              onChange(nextSelection, { model: fallback.model.id });
            } else {
              onChange(nextSelection);
            }
          }}
          multiSelect={false}
          fullWidth
          triggerClassName={styles.leftAlignedTrigger}
        />
        {error ? (
          <Banner
            tone="error"
            compact
            className={styles.message}
            actions={
              <Button variant="ghost" size="small" onClick={retry}>
                {t("routerRetry")}
              </Button>
            }
          >
            {t("routerDiscoveryFailed")}
          </Banner>
        ) : unavailable ? (
          <Banner tone="warning" compact className={styles.message}>
            {t("routerSelectionUnavailable")}
          </Banner>
        ) : busy && !restorePending ? (
          <div className={styles.status} role="status">
            <span>{t("routerChecking")}</span>
          </div>
        ) : null}
        {!error && (
          <RouterDiscoveryWarning failedRouters={failedRouters} retry={retry} />
        )}
        {showCaption && (
          <p className={styles.caption}>{t("routerPoolCaption")}</p>
        )}
      </RouterDropdownSection>
      {chooseAccount}
    </>
  );
});

export function RouterDiscoveryWarning({
  failedRouters,
  retry,
}: {
  failedRouters: readonly AgentAuthRouterSelectionEntry[];
  retry: () => void;
}) {
  const { t } = useI18n();
  if (!failedRouters.length) return null;
  return (
    <Banner
      tone="warning"
      compact
      className={styles.message}
      actions={
        <Button variant="ghost" size="small" onClick={retry}>
          {t("routerRetry")}
        </Button>
      }
    >
      {t("routerDiscoveryPartial", {
        routers: failedRouters.map((router) => router.label).join(", "),
      })}
    </Banner>
  );
}
