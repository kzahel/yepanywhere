import type {
  AgentAuthRouterDashboardQuotaWindow,
  AgentAuthRouterLimitReset,
  AgentAuthRouterOverview,
} from "@yep-anywhere/shared/agent-auth-router";

export const QUOTA_STALE_MS = 15 * 60_000;
export const FABLE_QUOTA_BUCKET = "seven_day_fable";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const LOGIN_EXPIRING_SOON_MS = 7 * DAY_MS;

export const COST_FLAG_ESTIMATED = 1;

export type OverviewAccount = AgentAuthRouterOverview["accounts"][number];

export function quotaVisible(
  bucket: string,
  showFableQuota: boolean | undefined,
): boolean {
  return showFableQuota !== false || bucket !== FABLE_QUOTA_BUCKET;
}

const GENERAL_BUCKETS =
  /^(?:five_hour|seven_day|codex:(?:primary|secondary)|gemini-(?:5h|weekly))$/;

function bucketRank(bucket: string): number {
  if (GENERAL_BUCKETS.test(bucket)) return 0;
  if (bucket.startsWith("3p-")) return 2;
  return 1;
}

export function sortQuotaWindows<
  T extends { bucket: string; windowMinutes?: number | null },
>(windows: readonly T[]): T[] {
  const minutes = (w: T) => w.windowMinutes ?? Number.POSITIVE_INFINITY;
  return [...windows].sort(
    (a, b) =>
      minutes(a) - minutes(b) ||
      bucketRank(a.bucket) - bucketRank(b.bucket) ||
      a.bucket.localeCompare(b.bucket),
  );
}

export function quotaLabel(
  w: Pick<AgentAuthRouterDashboardQuotaWindow, "bucket" | "windowMinutes">,
): string {
  if (w.bucket === FABLE_QUOTA_BUCKET) return "7d Fable";
  if (w.bucket === "seven_day") return "7d all";
  if (w.bucket === "gemini-5h") return "5h";
  if (w.bucket === "gemini-weekly") return "7d";
  const name = w.bucket
    .replace(/^codex:/, "")
    .replace(/^five_hour/, "5h")
    .replace(/^seven_day/, "7d")
    .replace(/-wtu-/, "-")
    .replace(/-weekly$/, " 7d")
    .replace(/-5h$/, " 5h")
    .replaceAll("_", " ");
  const m = w.windowMinutes;
  if (!/^(primary|secondary)$/.test(name) || !m) return name;
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}

export function elapsedPercent(
  w: Pick<AgentAuthRouterDashboardQuotaWindow, "windowMinutes" | "resetsAt">,
  now = Date.now(),
): number | null {
  if (!w.windowMinutes || !w.resetsAt) return null;
  const resetMs = Date.parse(w.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const elapsed = 1 - (resetMs - now) / (w.windowMinutes * 60_000);
  return elapsed >= 0 && elapsed <= 1 ? elapsed * 100 : null;
}

export function resetPassed(
  w: Pick<AgentAuthRouterDashboardQuotaWindow, "resetsAt">,
  now = Date.now(),
): boolean {
  if (!w.resetsAt) return false;
  const resetMs = Date.parse(w.resetsAt);
  return Number.isFinite(resetMs) && resetMs <= now;
}

export type QuotaPaceLevel = "normal" | "warning" | "critical";

export function quotaPaceLevel(
  usedPercent: number,
  pacePercent: number | null,
  passed: boolean,
): QuotaPaceLevel {
  if (passed) return "normal";
  if (usedPercent >= 95) return "critical";
  if (
    usedPercent >= 80 ||
    (pacePercent !== null &&
      usedPercent - pacePercent >= 15 &&
      usedPercent >= 50)
  ) {
    return "warning";
  }
  return "normal";
}

export function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

export function accountDisplayName(
  account: Pick<OverviewAccount, "id" | "displayName">,
): string {
  if (account.displayName) return account.displayName;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(account.id)
    ? `${account.id.slice(0, 8)}…`
    : account.id;
}

export function loginExpiryState(
  loginExpiresAt: string | null | undefined,
  now = Date.now(),
): "expired" | "soon" | null {
  if (!loginExpiresAt) return null;
  const at = Date.parse(loginExpiresAt);
  if (!Number.isFinite(at)) return null;
  const left = at - now;
  if (left <= 0) return "expired";
  if (left <= LOGIN_EXPIRING_SOON_MS) return "soon";
  return null;
}

export type ResetUrgency =
  | "day"
  | "week"
  | "fortnight"
  | "later"
  | "expired"
  | "unknown";

export const RESET_URGENCY_ORDER: readonly ResetUrgency[] = [
  "day",
  "week",
  "fortnight",
  "later",
  "expired",
  "unknown",
];

export function resetUrgency(
  expiresAt: string | null,
  now = Date.now(),
): ResetUrgency {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return "unknown";
  const left = at - now;
  if (left <= 0) return "expired";
  if (left < DAY_MS) return "day";
  if (left < 7 * DAY_MS) return "week";
  if (left < 14 * DAY_MS) return "fortnight";
  return "later";
}

export function formatExpiresIn(
  expiresAt: string | null,
  now = Date.now(),
): string {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return "no expiry";
  const left = at - now;
  if (left <= 0) return "expired";
  const unit = (n: number, name: string) =>
    `in ${n} ${name}${n === 1 ? "" : "s"}`;
  if (left < HOUR_MS)
    return unit(Math.max(1, Math.floor(left / 60_000)), "min");
  if (left < DAY_MS) return unit(Math.floor(left / HOUR_MS), "hr");
  if (left < 60 * DAY_MS) return unit(Math.floor(left / DAY_MS), "day");
  return unit(Math.floor(left / (30 * DAY_MS)), "mo");
}

export interface AccountLimitReset extends AgentAuthRouterLimitReset {
  account: OverviewAccount;
}

export function collectAccountResets(
  accounts: readonly OverviewAccount[],
): AccountLimitReset[] {
  const rows = accounts.flatMap((account) =>
    (account.quota?.limitResets?.resets ?? [])
      .filter((r) => r.available > 0)
      .map((r) => ({ ...r, account })),
  );
  const sortAt = (r: AccountLimitReset) => {
    const parsed = r.expiresAt ? Date.parse(r.expiresAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
  };
  return rows.sort((a, b) => sortAt(a) - sortAt(b));
}

export function groupAccountResets(
  accounts: readonly OverviewAccount[],
  now = Date.now(),
): { urgency: ResetUrgency; rows: AccountLimitReset[]; totalCount: number }[] {
  const rows = collectAccountResets(accounts);
  return RESET_URGENCY_ORDER.map((urgency) => {
    const matching = rows.filter(
      (r) => resetUrgency(r.expiresAt, now) === urgency,
    );
    return {
      urgency,
      rows: matching,
      totalCount: matching.reduce((sum, r) => sum + r.available, 0),
    };
  }).filter((group) => group.rows.length > 0);
}

export function countExpiringSoonResets(
  accounts: readonly OverviewAccount[],
  now = Date.now(),
): number {
  return collectAccountResets(accounts)
    .filter((r) => {
      const urgency = resetUrgency(r.expiresAt, now);
      return urgency === "day" || urgency === "week";
    })
    .reduce((sum, r) => sum + r.available, 0);
}

export function formatCompactNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${Math.round(value / 1_000)}k`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  if (abs >= 10 || Number.isInteger(value)) return String(Math.round(value));
  return value.toFixed(1);
}

export function formatCost(cost: number): string {
  if (cost >= 100) return `$${cost.toFixed(0)}`;
  if (cost >= 10) return `$${cost.toFixed(1)}`;
  if (cost >= 0.01 || cost === 0) return `$${cost.toFixed(2)}`;
  return `$${cost.toFixed(3)}`;
}

export function formatRelativeAgo(
  timestampMs: number,
  now = Date.now(),
): string {
  if (!Number.isFinite(timestampMs)) return "–";
  const diff = Math.max(0, now - timestampMs);
  if (diff < 60_000) return `${Math.max(1, Math.floor(diff / 1000))}s ago`;
  if (diff < HOUR_MS) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
  return `${Math.floor(diff / DAY_MS)}d ago`;
}

export function formatResetRelative(
  resetsAt: string | null,
  now = Date.now(),
): string {
  if (!resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return "";
  const left = at - now;
  if (left <= 0) return "passed";
  if (left < HOUR_MS) return `in ${Math.max(1, Math.floor(left / 60_000))}m`;
  if (left < DAY_MS) {
    const hrs = Math.floor(left / HOUR_MS);
    const mins = Math.floor((left % HOUR_MS) / 60_000);
    return mins > 0 ? `in ${hrs}h ${mins}m` : `in ${hrs}h`;
  }
  const days = Math.floor(left / DAY_MS);
  const hrs = Math.floor((left % DAY_MS) / HOUR_MS);
  return hrs > 0 ? `in ${days}d ${hrs}h` : `in ${days}d`;
}
