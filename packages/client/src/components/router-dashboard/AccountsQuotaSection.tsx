import { useMemo, useState } from "react";
import type { AgentAuthRouterOverview } from "@yep-anywhere/shared";
import type {
  AgentAuthRouterDashboardActivity,
  AgentAuthRouterDashboardLive,
  AgentAuthRouterDashboardQuotaWindow,
  AgentAuthRouterDashboardRequest,
} from "@yep-anywhere/shared/agent-auth-router";
import { useI18n } from "../../i18n";
import { Badge } from "../ui/Badge";
import { Button, IconButton } from "../ui/Button";
import { Select } from "../ui/Field";
import { SegmentedControl } from "../ui/SegmentedControl";
import {
  accountDisplayName,
  elapsedPercent,
  formatCompactNumber,
  formatRelativeAgo,
  formatResetRelative,
  loginExpiryState,
  QUOTA_STALE_MS,
  quotaLabel,
  quotaPaceLevel,
  quotaVisible,
  resetPassed,
  roundTenth,
  sortQuotaWindows,
  type OverviewAccount,
} from "./quotaUtils";
import styles from "./RouterDashboard.module.css";

interface AccountsQuotaSectionProps {
  overview: AgentAuthRouterOverview;
  live: AgentAuthRouterDashboardLive | null;
  requests: AgentAuthRouterDashboardRequest[];
  activity: AgentAuthRouterDashboardActivity | null;
  telemetryActive: boolean;
  showFableQuota: boolean;
  nowMs: number;
  canRefresh: boolean;
  refreshingAccounts: ReadonlySet<string>;
  onRefreshAccount: (accountId: string) => void;
  onRefreshAll: (accountIds: readonly string[]) => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

const PROVIDER_COLORS: Record<string, string> = {
  claude: "var(--provider-claude)",
  codex: "var(--provider-codex)",
  antigravity: "var(--provider-gemini)",
};

const RefreshIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <polyline points="23 4 23 10 17 10" />
    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
  </svg>
);

function formatCreditsBalance(balance: string | null): string {
  if (!balance) return "";
  const numeric = Number(balance);
  if (!Number.isFinite(numeric)) return balance;
  return formatCompactNumber(Math.floor(numeric));
}

/**
 * Prefer live quota readings only when they are at least as recent as the
 * account's overview observation so a manual refresh isn't masked by an older
 * live snapshot.
 */
function resolveAccountQuota(
  account: OverviewAccount,
  live: AgentAuthRouterDashboardLive | null,
  showFableQuota: boolean,
): {
  windows: AgentAuthRouterDashboardQuotaWindow[];
  observedAtMs: number;
} {
  const overviewAt = Date.parse(account.quota?.observedAt ?? "");
  const liveWindows = live?.quota?.[account.id];
  const liveAt = live?.quotaAt?.[account.id] ?? Number.NaN;
  const useLive =
    !!liveWindows &&
    (!Number.isFinite(overviewAt) ||
      (Number.isFinite(liveAt) && liveAt >= overviewAt));
  const rawWindows = useLive ? liveWindows : account.windows;
  return {
    windows: rawWindows.filter((w) => quotaVisible(w.bucket, showFableQuota)),
    observedAtMs: useLive ? liveAt : overviewAt,
  };
}

function Sparkline({
  values,
  max,
}: {
  values: (number | null)[];
  max: number;
}) {
  if (!values.length) {
    return <span className={styles.quotaEmpty}>–</span>;
  }
  const width = 92;
  const height = 22;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const step = values.length > 1 ? innerW / (values.length - 1) : 0;
  const segments: string[] = [];
  let current: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const val = values[i];
    if (val == null || !Number.isFinite(val)) {
      if (current.length > 1) segments.push(`M${current.join("L")}`);
      current = [];
      continue;
    }
    const x = pad + i * step;
    const ratio = max > 0 ? Math.min(1, Math.max(0, val / max)) : 0;
    const y = pad + innerH - ratio * innerH;
    current.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  if (current.length > 1) segments.push(`M${current.join("L")}`);

  return (
    <svg
      className={styles.sparkline}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {segments.map((d, idx) => (
        <path
          key={idx}
          d={d}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

function QuotaMeters({
  windows,
  observedAtMs,
  source,
  checking,
  error,
  nowMs,
}: {
  windows: readonly AgentAuthRouterDashboardQuotaWindow[];
  observedAtMs: number;
  source?: "probe" | "inference";
  checking: boolean;
  error: string | null;
  nowMs: number;
}) {
  const { t } = useI18n();
  const shown = sortQuotaWindows(windows.filter((w) => w.usedPercent != null));
  if (!shown.length) {
    return (
      <div
        className={styles.quotaEmpty}
        title={!checking && error ? error : undefined}
      >
        {checking
          ? t("routerDashQuotaChecking")
          : error
            ? t("routerDashQuotaFailed")
            : t("routerDashQuotaNotChecked")}
      </div>
    );
  }
  const stale =
    !Number.isFinite(observedAtMs) || nowMs - observedAtMs > QUOTA_STALE_MS;
  const hasReset = shown.some((w) => resetPassed(w, nowMs));
  const note = checking
    ? t("routerDashQuotaChecking")
    : hasReset
      ? t("routerDashQuotaResetSinceRead")
      : stale
        ? Number.isFinite(observedAtMs)
          ? t("routerDashQuotaAsOf", {
              ago: formatRelativeAgo(observedAtMs, nowMs),
            })
          : t("routerDashQuotaAgeUnknown")
        : "";
  const sourceLabel =
    source === "inference"
      ? t("routerDashQuotaSourceInference")
      : t("routerDashQuotaSourceProbe");

  return (
    <div className={styles.quotaCellWrap}>
      <div
        className={`${styles.meters}${stale || hasReset ? ` ${styles.metersStale}` : ""}`}
      >
        {shown.map((w) => {
          const used = Math.min(100, Math.max(0, w.usedPercent ?? 0));
          const remaining = Math.max(0, 100 - used);
          const passed = resetPassed(w, nowMs);
          const pace = elapsedPercent(w, nowMs);
          const level = quotaPaceLevel(used, pace, passed);
          const label = quotaLabel(w);
          const resetFormatted = w.resetsAt
            ? new Date(w.resetsAt).toLocaleString(undefined, {
                weekday: "short",
                hour: "numeric",
                minute: "2-digit",
              })
            : null;
          const resetRel = formatResetRelative(w.resetsAt, nowMs);
          const agePart = Number.isFinite(observedAtMs)
            ? `${sourceLabel} ${formatRelativeAgo(observedAtMs, nowMs)}`
            : sourceLabel;
          const titleParts = [
            `${label}: ${roundTenth(used)}% used, ${roundTenth(remaining)}% left`,
            passed && resetFormatted
              ? `reset ${resetFormatted}, not reread since`
              : resetFormatted
                ? `resets ${resetFormatted}${resetRel ? ` (${resetRel})` : ""}`
                : "reset time unknown",
            ...(pace !== null
              ? [`pace: ${Math.round(pace)}% of window elapsed`]
              : []),
            agePart,
          ];
          return (
            <div
              key={w.bucket}
              className={styles.meter}
              data-level={level === "normal" ? undefined : level}
              title={titleParts.join(" · ")}
              role="meter"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(used)}
            >
              <span className={styles.meterLabel}>{label}</span>
              <span className={styles.meterTrack}>
                <span
                  className={styles.meterFill}
                  style={{ width: `${used}%` }}
                />
                {pace !== null && (
                  <span
                    className={styles.meterPace}
                    style={{ left: `${pace}%` }}
                    data-testid={`pace-mark-${w.bucket}`}
                  />
                )}
              </span>
              <span
                className={styles.meterValue}
              >{`${Math.round(used)}%`}</span>
            </div>
          );
        })}
      </div>
      {note && (
        <div className={styles.meterNote}>
          <span className={styles.meterNoteText}>{note}</span>
        </div>
      )}
    </div>
  );
}

function AccountBadges({
  account,
  nowMs,
}: {
  account: OverviewAccount;
  nowMs: number;
}) {
  const { t } = useI18n();
  const loginState = loginExpiryState(account.loginExpiresAt, nowMs);
  const credits = account.quota?.credits;
  const providerColor = PROVIDER_COLORS[account.provider];

  return (
    <div className={styles.accountMeta}>
      <Badge
        size="small"
        palette={providerColor ? { color: providerColor } : undefined}
      >
        {PROVIDER_LABELS[account.provider] ?? account.provider}
      </Badge>
      {!account.enabled && (
        <Badge size="small" tone="neutral">
          {t("routerAccountDisabledLabel")}
        </Badge>
      )}
      {account.blocked === "auth-unavailable" && (
        <Badge size="small" tone="danger">
          {t("routerDashBadgeAuthRequired")}
        </Badge>
      )}
      {account.blocked === "cooldown" && (
        <Badge size="small" tone="warning">
          {t("routerDashBadgeCooldown")}
        </Badge>
      )}
      {loginState === "expired" && (
        <Badge size="small" tone="danger">
          {t("routerDashBadgeLoginExpired")}
        </Badge>
      )}
      {loginState === "soon" && (
        <Badge
          size="small"
          tone="warning"
          tooltip={
            account.loginExpiresAt
              ? new Date(account.loginExpiresAt).toLocaleString()
              : undefined
          }
        >
          {t("routerDashBadgeLoginExpiring")}
        </Badge>
      )}
      {credits?.hasCredits && (
        <Badge size="small" tone="info" mono>
          {credits.unlimited
            ? t("routerDashBadgeCreditsUnlimited")
            : t("routerDashBadgeCredits", {
                balance: formatCreditsBalance(credits.balance),
              })}
        </Badge>
      )}
    </div>
  );
}

export function AccountsQuotaSection({
  overview,
  live,
  requests,
  activity,
  telemetryActive,
  showFableQuota,
  nowMs,
  canRefresh,
  refreshingAccounts,
  onRefreshAccount,
  onRefreshAll,
}: AccountsQuotaSectionProps) {
  const { t } = useI18n();
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [poolFilter, setPoolFilter] = useState<string>("");

  const presentProviders = useMemo(() => {
    const order = ["claude", "codex", "antigravity"];
    const found = new Set<string>(overview.accounts.map((a) => a.provider));
    return order.filter((p) => found.has(p));
  }, [overview.accounts]);

  const effectiveProvider =
    providerFilter !== "all" && !presentProviders.includes(providerFilter)
      ? "all"
      : providerFilter;

  const selectedPool = overview.pools.find((p) => p.id === poolFilter) ?? null;

  const filteredAccounts = useMemo(() => {
    return overview.accounts.filter((account) => {
      if (
        effectiveProvider !== "all" &&
        account.provider !== effectiveProvider
      ) {
        return false;
      }
      if (selectedPool && !selectedPool.accountIds.includes(account.id)) {
        return false;
      }
      return true;
    });
  }, [overview.accounts, effectiveProvider, selectedPool]);

  const enabledAccountIds = useMemo(
    () => filteredAccounts.filter((a) => a.enabled).map((a) => a.id),
    [filteredAccounts],
  );

  const lastRequestByAccount = useMemo(() => {
    const map = new Map<string, number>();
    for (const req of requests) {
      const prev = map.get(req.accountId);
      if (prev === undefined || req.startedAt > prev) {
        map.set(req.accountId, req.startedAt);
      }
    }
    return map;
  }, [requests]);

  const sparklineMax = useMemo(() => {
    if (!activity) return 0;
    let peak = 1;
    for (const values of Object.values(activity.accounts)) {
      for (const value of values) {
        if (value != null && value > peak) peak = value;
      }
    }
    return peak;
  }, [activity]);

  const showSparkline = telemetryActive && activity !== null;
  const anyRefreshing = refreshingAccounts.size > 0;

  return (
    <section
      className={styles.section}
      aria-label={t("routerDashAccountsHeading")}
    >
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h2 className={styles.sectionTitle}>
            {t("routerDashAccountsHeading")}
          </h2>
          <Badge size="small" shape="count">
            {filteredAccounts.length}
          </Badge>
        </div>
        {canRefresh && (
          <Button
            size="small"
            disabled={enabledAccountIds.length === 0}
            busy={anyRefreshing}
            onClick={() => onRefreshAll(enabledAccountIds)}
          >
            {t("routerDashRefreshAll")}
          </Button>
        )}
      </div>

      {(presentProviders.length > 1 || overview.pools.length > 0) && (
        <div className={styles.filterBar}>
          <div className={styles.filterGroup}>
            {presentProviders.length > 1 && (
              <SegmentedControl
                size="small"
                aria-label={t("routerDashFilterProvider")}
                value={effectiveProvider}
                onChange={setProviderFilter}
                options={[
                  { value: "all", label: t("routerDashFilterAll") },
                  ...presentProviders.map((provider) => ({
                    value: provider,
                    label: PROVIDER_LABELS[provider] ?? provider,
                  })),
                ]}
              />
            )}
            {overview.pools.length > 0 && (
              <Select
                size="small"
                className={styles.poolSelect}
                aria-label={t("routerPool")}
                value={selectedPool?.id ?? ""}
                onChange={(event) => setPoolFilter(event.target.value)}
              >
                <option value="">{t("routerPoolAllAccounts")}</option>
                {overview.pools.map((pool) => (
                  <option key={pool.id} value={pool.id}>
                    {pool.name} ·{" "}
                    {PROVIDER_LABELS[pool.provider] ?? pool.provider}
                  </option>
                ))}
              </Select>
            )}
          </div>
        </div>
      )}

      {filteredAccounts.length === 0 ? (
        <p className={styles.mutedText}>{t("routerNoAccounts")}</p>
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.dataTable}>
              <thead>
                <tr>
                  <th scope="col">{t("routerDashColAccount")}</th>
                  <th scope="col" title={t("routerDashColQuotaTooltip")}>
                    {t("routerDashColQuota")}
                  </th>
                  {telemetryActive && (
                    <th scope="col">{t("routerDashColStreamsRate")}</th>
                  )}
                  {telemetryActive && (
                    <th scope="col">{t("routerDashColLastRequest")}</th>
                  )}
                  {showSparkline && (
                    <th scope="col">{t("routerDashColActivity")}</th>
                  )}
                  {canRefresh && (
                    <th scope="col" aria-label={t("routerRefreshUsage")} />
                  )}
                </tr>
              </thead>
              <tbody>
                {filteredAccounts.map((account) => {
                  const scope = live?.scopes[`account:${account.id}`];
                  const { windows, observedAtMs } = resolveAccountQuota(
                    account,
                    live,
                    showFableQuota,
                  );
                  const isChecking =
                    refreshingAccounts.has(account.id) ||
                    !!live?.quotaChecking?.includes(account.id);
                  const inRate =
                    (scope?.rate.input ?? 0) +
                    (scope?.rate.cacheRead ?? 0) +
                    (scope?.rate.cacheWrite ?? 0);
                  const outRate = scope?.rate.output ?? 0;
                  const lastAt = lastRequestByAccount.get(account.id);
                  const sparkValues = activity?.accounts[account.id] ?? [];

                  return (
                    <tr key={account.id}>
                      <td>
                        <div className={styles.accountIdentity}>
                          <div className={styles.accountNameRow}>
                            <span className={styles.accountName}>
                              {accountDisplayName(account)}
                            </span>
                          </div>
                          <AccountBadges account={account} nowMs={nowMs} />
                        </div>
                      </td>
                      <td>
                        <QuotaMeters
                          windows={windows}
                          observedAtMs={observedAtMs}
                          source={account.quota?.source}
                          checking={isChecking}
                          error={account.error}
                          nowMs={nowMs}
                        />
                      </td>
                      {telemetryActive && (
                        <td className={styles.numericCell}>
                          {`${scope?.active ?? 0} · ${formatCompactNumber(inRate)}/${formatCompactNumber(outRate)}`}
                        </td>
                      )}
                      {telemetryActive && (
                        <td className={styles.numericCell}>
                          {lastAt !== undefined
                            ? formatRelativeAgo(lastAt, nowMs)
                            : "–"}
                        </td>
                      )}
                      {showSparkline && (
                        <td>
                          <Sparkline values={sparkValues} max={sparklineMax} />
                        </td>
                      )}
                      {canRefresh && (
                        <td>
                          <IconButton
                            size="dense"
                            label={t("routerDashRefreshAccount", {
                              account: accountDisplayName(account),
                            })}
                            disabled={!account.enabled}
                            busy={refreshingAccounts.has(account.id)}
                            onClick={() => onRefreshAccount(account.id)}
                          >
                            <RefreshIcon />
                          </IconButton>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className={styles.mobileCards}>
            {filteredAccounts.map((account) => {
              const scope = live?.scopes[`account:${account.id}`];
              const { windows, observedAtMs } = resolveAccountQuota(
                account,
                live,
                showFableQuota,
              );
              const isChecking =
                refreshingAccounts.has(account.id) ||
                !!live?.quotaChecking?.includes(account.id);
              const inRate =
                (scope?.rate.input ?? 0) +
                (scope?.rate.cacheRead ?? 0) +
                (scope?.rate.cacheWrite ?? 0);
              const outRate = scope?.rate.output ?? 0;
              const lastAt = lastRequestByAccount.get(account.id);

              return (
                <div key={account.id} className={styles.mobileCard}>
                  <div className={styles.mobileCardHeader}>
                    <div className={styles.accountIdentity}>
                      <span className={styles.accountName}>
                        {accountDisplayName(account)}
                      </span>
                      <AccountBadges account={account} nowMs={nowMs} />
                    </div>
                    {canRefresh && (
                      <IconButton
                        size="small"
                        label={t("routerDashRefreshAccount", {
                          account: accountDisplayName(account),
                        })}
                        disabled={!account.enabled}
                        busy={refreshingAccounts.has(account.id)}
                        onClick={() => onRefreshAccount(account.id)}
                      >
                        <RefreshIcon />
                      </IconButton>
                    )}
                  </div>
                  <QuotaMeters
                    windows={windows}
                    observedAtMs={observedAtMs}
                    source={account.quota?.source}
                    checking={isChecking}
                    error={account.error}
                    nowMs={nowMs}
                  />
                  {telemetryActive && (
                    <div className={styles.mobileStats}>
                      <span>
                        {t("routerDashMobileStreams", {
                          count: scope?.active ?? 0,
                        })}
                      </span>
                      <span>
                        {`${formatCompactNumber(inRate)} / ${formatCompactNumber(outRate)} tok/s`}
                      </span>
                      <span>
                        {lastAt !== undefined
                          ? formatRelativeAgo(lastAt, nowMs)
                          : "–"}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
