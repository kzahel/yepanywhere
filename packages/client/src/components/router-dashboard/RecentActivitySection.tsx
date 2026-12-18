import { useMemo, useState } from "react";
import type {
  AgentAuthRouterDashboardRequest,
  AgentAuthRouterDashboardSession,
  AgentAuthRouterDashboardUsage,
} from "@yep-anywhere/shared/agent-auth-router";
import { useI18n } from "../../i18n";
import { Badge } from "../ui/Badge";
import { SegmentedControl } from "../ui/SegmentedControl";
import type { ClientScope } from "./LiveKpiStrip";
import {
  accountDisplayName,
  COST_FLAG_ESTIMATED,
  formatCompactNumber,
  formatCost,
  formatRelativeAgo,
  type OverviewAccount,
} from "./quotaUtils";
import styles from "./RouterDashboard.module.css";

interface RecentActivitySectionProps {
  accounts: readonly OverviewAccount[];
  sessions: readonly AgentAuthRouterDashboardSession[];
  requests: readonly AgentAuthRouterDashboardRequest[];
  clientScope: ClientScope;
  nowMs: number;
}

type ActivityTab = "sessions" | "requests";

function formatInputUsage(usage: AgentAuthRouterDashboardUsage): string {
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  if (!total) return "–";
  const cachedPct = Math.round((usage.cacheRead / total) * 100);
  return `${formatCompactNumber(total)} (${cachedPct}%)`;
}

export function RecentActivitySection({
  accounts,
  sessions,
  requests,
  clientScope,
  nowMs,
}: RecentActivitySectionProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ActivityTab>("sessions");

  const accountNameMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, accountDisplayName(a)])),
    [accounts],
  );
  const labelAccount = (id: string) => accountNameMap.get(id) ?? id;

  const visibleSessions = useMemo(
    () =>
      (clientScope === "self"
        ? sessions.filter((s) => s.isSelf)
        : sessions
      ).slice(0, 25),
    [sessions, clientScope],
  );

  const visibleRequests = useMemo(
    () =>
      (clientScope === "self"
        ? requests.filter((r) => r.isSelf)
        : requests
      ).slice(0, 25),
    [requests, clientScope],
  );

  const streamingSessionIds = useMemo(
    () =>
      new Set(
        requests
          .filter((r) => r.outcome === "active" && r.sessionId)
          .map((r) => r.sessionId!),
      ),
    [requests],
  );

  return (
    <section
      className={styles.section}
      aria-label={t("routerDashActivityHeading")}
    >
      <div className={styles.sectionHeader}>
        <h2 className={styles.sectionTitle}>
          {t("routerDashActivityHeading")}
        </h2>
        <SegmentedControl
          size="small"
          aria-label={t("routerDashActivityViewLabel")}
          value={tab}
          onChange={setTab}
          options={[
            {
              value: "sessions",
              label: t("routerDashActivitySessions", {
                count: visibleSessions.length,
              }),
            },
            {
              value: "requests",
              label: t("routerDashActivityRequests", {
                count: visibleRequests.length,
              }),
            },
          ]}
        />
      </div>

      {tab === "sessions" ? (
        visibleSessions.length === 0 ? (
          <p className={styles.mutedText}>{t("routerDashNoSessions")}</p>
        ) : (
          <>
            <div className={styles.tableScroll}>
              <table className={styles.dataTable}>
                <thead>
                  <tr>
                    <th scope="col">{t("routerDashColClientAccount")}</th>
                    <th scope="col">{t("routerDashColModel")}</th>
                    <th scope="col">{t("routerDashColRequests")}</th>
                    <th scope="col">{t("routerDashColInput")}</th>
                    <th scope="col">{t("routerDashColOutput")}</th>
                    <th scope="col" title={t("routerDashCostTooltip")}>
                      {t("routerDashColCost")}
                    </th>
                    <th scope="col">{t("routerDashColLastActive")}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleSessions.map((session) => {
                    const streaming = streamingSessionIds.has(
                      session.sessionId,
                    );
                    const idle = !streaming && nowMs - session.lastAt > 300_000;
                    const route = `${session.client} → ${session.accountIds.map(labelAccount).join(", ")}`;
                    const hasCost =
                      session.cost.requests > session.cost.unpriced;
                    return (
                      <tr
                        key={session.sessionId}
                        className={idle ? styles.idleRow : undefined}
                      >
                        <td className={styles.truncateCell} title={route}>
                          {route}
                        </td>
                        <td
                          className={styles.truncateCell}
                          title={session.model ?? ""}
                        >
                          {session.model ?? "–"}
                        </td>
                        <td className={styles.numericCell}>
                          {session.requests}
                          {session.errors > 0 && (
                            <span className={styles.kpiSubError}>
                              {` (${session.errors})`}
                            </span>
                          )}
                        </td>
                        <td className={styles.numericCell}>
                          {formatInputUsage(session.usage)}
                        </td>
                        <td className={styles.numericCell}>
                          {`${session.estimated ? "~" : ""}${formatCompactNumber(session.usage.output)}`}
                        </td>
                        <td className={styles.numericCell}>
                          {hasCost
                            ? `${session.cost.estimated > 0 ? "~" : ""}${formatCost(session.cost.cost)}`
                            : "–"}
                        </td>
                        <td className={styles.numericCell}>
                          {streaming ? (
                            <Badge size="small" tone="accent">
                              {t("routerDashStreaming")}
                            </Badge>
                          ) : (
                            formatRelativeAgo(session.lastAt, nowMs)
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className={styles.mobileCards}>
              {visibleSessions.map((session) => {
                const streaming = streamingSessionIds.has(session.sessionId);
                const route = `${session.client} → ${session.accountIds.map(labelAccount).join(", ")}`;
                const hasCost = session.cost.requests > session.cost.unpriced;
                return (
                  <div key={session.sessionId} className={styles.mobileCard}>
                    <div className={styles.mobileCardHeader}>
                      <span className={styles.accountName}>{route}</span>
                      {streaming ? (
                        <Badge size="small" tone="accent">
                          {t("routerDashStreaming")}
                        </Badge>
                      ) : (
                        <span className={styles.resetMeta}>
                          {formatRelativeAgo(session.lastAt, nowMs)}
                        </span>
                      )}
                    </div>
                    <div className={styles.mobileStats}>
                      <span>{session.model ?? "–"}</span>
                      <span>
                        {t("routerDashMobileReqCount", {
                          count: session.requests,
                        })}
                      </span>
                      <span>{formatInputUsage(session.usage)}</span>
                      <span>
                        {`${session.estimated ? "~" : ""}${formatCompactNumber(session.usage.output)} out`}
                      </span>
                      {hasCost && (
                        <span>
                          {`${session.cost.estimated > 0 ? "~" : ""}${formatCost(session.cost.cost)}`}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )
      ) : visibleRequests.length === 0 ? (
        <p className={styles.mutedText}>{t("routerDashNoRequests")}</p>
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.dataTable}>
              <thead>
                <tr>
                  <th scope="col">{t("routerDashColClientAccount")}</th>
                  <th scope="col">{t("routerDashColModel")}</th>
                  <th scope="col">{t("routerDashColInput")}</th>
                  <th scope="col">{t("routerDashColOutput")}</th>
                  <th scope="col" title={t("routerDashCostTooltip")}>
                    {t("routerDashColCost")}
                  </th>
                  <th scope="col">{t("routerDashColStatus")}</th>
                </tr>
              </thead>
              <tbody>
                {visibleRequests.map((req) => {
                  const route = `${req.client} → ${labelAccount(req.accountId)}`;
                  const priced = req.cost !== null && req.cost !== undefined;
                  return (
                    <tr
                      key={req.id}
                      className={
                        req.outcome === "error" ? styles.errorRow : undefined
                      }
                    >
                      <td className={styles.truncateCell} title={route}>
                        {route}
                      </td>
                      <td
                        className={styles.truncateCell}
                        title={req.model ?? req.route}
                      >
                        {req.model ?? req.route}
                      </td>
                      <td className={styles.numericCell}>
                        {formatInputUsage(req.usage)}
                      </td>
                      <td className={styles.numericCell}>
                        {req.usage.output || req.outcome !== "active"
                          ? `${req.estimated ? "~" : ""}${formatCompactNumber(req.usage.output)}`
                          : "–"}
                      </td>
                      <td className={styles.numericCell}>
                        {priced
                          ? `${req.costFlags & COST_FLAG_ESTIMATED ? "~" : ""}${formatCost(req.cost!)}`
                          : "–"}
                      </td>
                      <td className={styles.numericCell}>
                        {req.outcome === "active" ? (
                          <Badge size="small" tone="accent">
                            {t("routerDashStreaming")}
                          </Badge>
                        ) : req.outcome === "client_closed" ? (
                          t("routerDashCancelled")
                        ) : (
                          String(
                            req.status ??
                              formatRelativeAgo(req.startedAt, nowMs),
                          )
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className={styles.mobileCards}>
            {visibleRequests.map((req) => {
              const route = `${req.client} → ${labelAccount(req.accountId)}`;
              const priced = req.cost !== null && req.cost !== undefined;
              return (
                <div key={req.id} className={styles.mobileCard}>
                  <div className={styles.mobileCardHeader}>
                    <span className={styles.accountName}>{route}</span>
                    {req.outcome === "active" ? (
                      <Badge size="small" tone="accent">
                        {t("routerDashStreaming")}
                      </Badge>
                    ) : (
                      <span className={styles.resetMeta}>
                        {formatRelativeAgo(req.startedAt, nowMs)}
                      </span>
                    )}
                  </div>
                  <div className={styles.mobileStats}>
                    <span>{req.model ?? req.route}</span>
                    <span>{formatInputUsage(req.usage)}</span>
                    <span>
                      {req.usage.output || req.outcome !== "active"
                        ? `${req.estimated ? "~" : ""}${formatCompactNumber(req.usage.output)} out`
                        : "–"}
                    </span>
                    {priced && (
                      <span>
                        {`${req.costFlags & COST_FLAG_ESTIMATED ? "~" : ""}${formatCost(req.cost!)}`}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
