import { useState } from "react";
import { Link } from "react-router-dom";
import type { AgentAuthRouterRecovery } from "@yep-anywhere/shared";
import { AgentAuthRouterPools } from "../components/AgentAuthRouterPools";
import { PageHeader } from "../components/PageHeader";
import { AccountsQuotaSection } from "../components/router-dashboard/AccountsQuotaSection";
import { LimitResetsSection } from "../components/router-dashboard/LimitResetsSection";
import {
  LiveKpiStrip,
  type ClientScope,
} from "../components/router-dashboard/LiveKpiStrip";
import { RecentActivitySection } from "../components/router-dashboard/RecentActivitySection";
import styles from "../components/router-dashboard/RouterDashboard.module.css";
import { useRouterDashboardData } from "../components/router-dashboard/useRouterDashboardData";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button, buttonClassName } from "../components/ui/Button";
import { Tabs, type TabItem } from "../components/ui/Tabs";
import { useMinuteNow } from "../hooks/useRelativeNow";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import pageStyles from "../layouts/PageLayout.module.css";

const ROUTER_HOST_SCOPE = {};

function routerHealthState(
  router: AgentAuthRouterRecovery,
): "ok" | "warn" | "error" {
  if (router.state === "revocation-pending" || router.issue) return "error";
  if (router.state === "pairing" || router.reachable === false) return "warn";
  return "ok";
}

export function RouterDashboardPage() {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const { isWideScreen } = useNavigationLayout();
  const minuteNow = useMinuteNow();
  const dashboard = useRouterDashboardData();
  const [clientScope, setClientScope] = useState<ClientScope>("all");

  const nowMs = Math.max(dashboard.live?.at ?? 0, minuteNow);
  const settingsProvidersHref = `${basePath}/settings/providers`;

  const routerTabs: TabItem<string>[] = dashboard.routers.map((router) => {
    const id = router.id ?? router.routerId ?? "default";
    const label = router.label || router.host || t("routerLocalLabel");
    const health = routerHealthState(router);
    return {
      value: id,
      ariaLabel: label,
      label: (
        <span className={styles.routerTabLabel}>
          <span
            className={styles.healthDot}
            data-health={health}
            aria-hidden="true"
          />
          <span>{label}</span>
          {router.isDefault && (
            <Badge size="small" tone="neutral">
              {t("routerDefaultBadge")}
            </Badge>
          )}
        </span>
      ),
    };
  });

  const effectiveClientScope: ClientScope = dashboard.grantAll
    ? clientScope
    : "self";

  const canRefreshAccounts =
    dashboard.activeRouter?.state === "connected" &&
    (dashboard.supportsMulti || dashboard.supportsPools);

  const renderBody = () => {
    if (!dashboard.ready || dashboard.routersLoading) {
      return (
        <p role="status" className={styles.mutedText}>
          {t("routerDashLoading")}
        </p>
      );
    }

    if (dashboard.isLimitedUser || !dashboard.supportsRouter) {
      return (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>
            {dashboard.isLimitedUser
              ? t("routerDashOwnerOnly")
              : t("routerDashUnavailable")}
          </p>
        </div>
      );
    }

    if (dashboard.routersError) {
      return (
        <Banner
          tone="error"
          actions={
            <Button size="small" onClick={() => void dashboard.reloadRouters()}>
              {t("routerRetry")}
            </Button>
          }
        >
          {dashboard.routersError}
        </Banner>
      );
    }

    if (dashboard.routers.length === 0) {
      return (
        <div className={styles.emptyState}>
          <p className={styles.emptyText}>{t("routerDashNoRouters")}</p>
          <Link
            to={settingsProvidersHref}
            className={buttonClassName({ variant: "primary", size: "small" })}
          >
            {t("routerDashManageInSettings")}
          </Link>
        </div>
      );
    }

    const activeRouter = dashboard.activeRouter;

    return (
      <div className={styles.dashboard}>
        <div className={styles.routerBar}>
          {routerTabs.length > 0 && dashboard.selectedRouterId && (
            <Tabs
              className={styles.routerTabs}
              aria-label={t("routerDashRouterTabsLabel")}
              tabs={routerTabs}
              value={dashboard.selectedRouterId}
              onChange={dashboard.selectRouter}
            />
          )}
          <Link
            to={settingsProvidersHref}
            className={buttonClassName({
              variant: "ghost",
              size: "small",
              className: styles.manageLink,
            })}
          >
            {t("routerDashManageInSettings")}
          </Link>
        </div>

        {activeRouter && activeRouter.state !== "connected" && (
          <Banner
            tone="warning"
            actions={
              <Link
                to={settingsProvidersHref}
                className={buttonClassName({
                  variant: "secondary",
                  size: "small",
                })}
              >
                {t("routerDashManageInSettings")}
              </Link>
            }
          >
            {activeRouter.issue?.message ??
              (activeRouter.state === "revocation-pending"
                ? t("routerRevocationPending")
                : t("routerPairing"))}
          </Banner>
        )}

        {dashboard.streamRevoked && (
          <Banner tone="warning">{t("routerDashStreamRevoked")}</Banner>
        )}

        {dashboard.dataError && (
          <Banner tone="error" compact>
            {dashboard.dataError}
          </Banner>
        )}

        {dashboard.telemetryActive && (
          <LiveKpiStrip
            live={dashboard.live}
            cost={dashboard.cost}
            range={dashboard.range}
            onRangeChange={dashboard.setRange}
            grantAll={dashboard.grantAll}
            clientScope={effectiveClientScope}
            onClientScopeChange={setClientScope}
          />
        )}

        {dashboard.dataLoading && !dashboard.overview && (
          <p role="status" className={styles.mutedText}>
            {t("routerDashLoading")}
          </p>
        )}

        {dashboard.overview && (
          <>
            <AccountsQuotaSection
              key={dashboard.selectedRouterId ?? "default"}
              overview={dashboard.overview}
              live={dashboard.live}
              requests={dashboard.requests}
              activity={dashboard.activity}
              telemetryActive={dashboard.telemetryActive}
              showFableQuota={dashboard.showFableQuota}
              nowMs={nowMs}
              canRefresh={canRefreshAccounts}
              refreshingAccounts={dashboard.refreshingAccounts}
              onRefreshAccount={(accountId) =>
                void dashboard.refreshAccount(accountId)
              }
              onRefreshAll={(accountIds) =>
                void dashboard.refreshAllAccounts(accountIds)
              }
            />

            <LimitResetsSection
              accounts={dashboard.overview.accounts}
              limitResetsEnabled={dashboard.limitResetsEnabled}
              nowMs={nowMs}
            />

            {dashboard.telemetryActive && (
              <RecentActivitySection
                accounts={dashboard.overview.accounts}
                sessions={dashboard.sessions}
                requests={dashboard.requests}
                clientScope={effectiveClientScope}
                nowMs={nowMs}
              />
            )}

            {dashboard.overview.canManagePools === true && (
              <details className={styles.legacyDetails}>
                <summary className={styles.legacySummary}>
                  {t("routerDashLegacyPoolEditor")}
                </summary>
                <AgentAuthRouterPools
                  connectionId={
                    dashboard.supportsMulti
                      ? (activeRouter?.id ?? undefined)
                      : undefined
                  }
                />
              </details>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <MainContent isWideScreen={isWideScreen}>
      <PageHeader
        title={t("routerDashPageTitle")}
        hostScope={ROUTER_HOST_SCOPE}
      />
      <main
        className={pageStyles.pageScrollContainer}
        data-page-scroll-container
      >
        <div className={pageStyles.pageContentInner} data-page-content-inner>
          {renderBody()}
        </div>
      </main>
    </MainContent>
  );
}
