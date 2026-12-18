import type {
  AgentAuthRouterDashboardCost,
  AgentAuthRouterDashboardLive,
} from "@yep-anywhere/shared/agent-auth-router";
import { useI18n } from "../../i18n";
import { Badge } from "../ui/Badge";
import { SegmentedControl } from "../ui/SegmentedControl";
import { formatCompactNumber, formatCost } from "./quotaUtils";
import styles from "./RouterDashboard.module.css";
import type { DashboardRange } from "./useRouterDashboardData";

export type ClientScope = "all" | "self";

interface LiveKpiStripProps {
  live: AgentAuthRouterDashboardLive | null;
  cost: AgentAuthRouterDashboardCost | null;
  range: DashboardRange;
  onRangeChange: (range: DashboardRange) => void;
  grantAll: boolean;
  clientScope: ClientScope;
  onClientScopeChange: (scope: ClientScope) => void;
}

export function LiveKpiStrip({
  live,
  cost,
  range,
  onRangeChange,
  grantAll,
  clientScope,
  onClientScopeChange,
}: LiveKpiStripProps) {
  const { t } = useI18n();
  const scope =
    live?.scopes.all ??
    (live ? Object.values(live.scopes)[0] : undefined) ??
    null;

  const activeStreams = scope?.active ?? 0;
  const minuteInput =
    (scope?.minute.input ?? 0) +
    (scope?.minute.cacheRead ?? 0) +
    (scope?.minute.cacheWrite ?? 0);
  const minuteCacheRead = scope?.minute.cacheRead ?? 0;
  const minuteOutput = scope?.minute.output ?? 0;
  const minuteRequests = scope?.minute.requests ?? 0;
  const minuteErrors = scope?.minute.errors ?? 0;
  const inputPerSec = minuteInput / 60;
  const outputPerSec = minuteOutput / 60;
  const cacheHitPercent =
    minuteInput > 0 ? Math.round((minuteCacheRead / minuteInput) * 100) : null;

  return (
    <div
      className={styles.kpiStrip}
      data-testid="router-dashboard-kpi-strip"
    >
      <div className={styles.kpiTiles}>
        <div className={styles.kpiTile}>
          <span className={styles.kpiLabel}>
            {t("routerDashKpiActiveStreams")}
          </span>
          <span className={styles.kpiValue}>{activeStreams}</span>
        </div>
        <div className={styles.kpiTile}>
          <span className={styles.kpiLabel}>{t("routerDashKpiTokens")}</span>
          <span className={styles.kpiValue}>
            {formatCompactNumber(inputPerSec)} /{" "}
            {formatCompactNumber(outputPerSec)}
          </span>
        </div>
        <div className={styles.kpiTile}>
          <span className={styles.kpiLabel}>{t("routerDashKpiCacheHit")}</span>
          <span className={styles.kpiValue}>
            {cacheHitPercent === null ? "–" : `${cacheHitPercent}%`}
          </span>
        </div>
        <div className={styles.kpiTile}>
          <span className={styles.kpiLabel}>{t("routerDashKpiRequests")}</span>
          <span className={styles.kpiValue}>
            {formatCompactNumber(minuteRequests)}
            {minuteErrors > 0 && (
              <span className={` ${styles.kpiSub} ${styles.kpiSubError}`}>
                {" "}
                ·{" "}
                {t("routerDashKpiErrorsCount", {
                  count: minuteErrors,
                })}
              </span>
            )}
          </span>
        </div>
      </div>

      <div className={styles.kpiControls}>
        {cost !== null && (
          <Badge
            tone="neutral"
            mono
            tooltip={t("routerDashCostTooltip")}
            data-testid="router-dashboard-cost-pill"
          >
            {`${cost.estimated ? "~" : ""}${formatCost(cost.total)} (${range})`}
          </Badge>
        )}
        <SegmentedControl
          size="small"
          aria-label={t("routerDashRangeLabel")}
          value={range}
          onChange={onRangeChange}
          options={[
            { value: "1h", label: "1h" },
            { value: "24h", label: "24h" },
            { value: "30d", label: "30d" },
          ]}
        />
        {grantAll && (
          <SegmentedControl
            size="small"
            aria-label={t("routerDashClientScopeLabel")}
            value={clientScope}
            onChange={onClientScopeChange}
            options={[
              { value: "all", label: t("routerDashScopeAllClients") },
              { value: "self", label: t("routerDashScopeThisServer") },
            ]}
          />
        )}
      </div>
    </div>
  );
}
