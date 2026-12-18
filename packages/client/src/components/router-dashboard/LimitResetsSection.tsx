import { useState } from "react";
import { useI18n } from "../../i18n";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button } from "../ui/Button";
import {
  accountDisplayName,
  countExpiringSoonResets,
  formatExpiresIn,
  groupAccountResets,
  type OverviewAccount,
  type ResetUrgency,
} from "./quotaUtils";
import styles from "./RouterDashboard.module.css";

interface LimitResetsSectionProps {
  accounts: readonly OverviewAccount[];
  limitResetsEnabled: boolean;
  nowMs: number;
}

const URGENCY_TONE: Record<ResetUrgency, BadgeTone> = {
  day: "danger",
  week: "warning",
  fortnight: "info",
  later: "neutral",
  expired: "neutral",
  unknown: "neutral",
};

export function LimitResetsSection({
  accounts,
  limitResetsEnabled,
  nowMs,
}: LimitResetsSectionProps) {
  const { t } = useI18n();
  const groups = groupAccountResets(accounts, nowMs);
  const totalAvailable = groups.reduce((sum, g) => sum + g.totalCount, 0);
  const activeAvailable = groups
    .filter((g) => g.urgency !== "expired")
    .reduce((sum, g) => sum + g.totalCount, 0);
  const soonCount = countExpiringSoonResets(accounts, nowMs);
  const [expanded, setExpanded] = useState(true);

  if (!limitResetsEnabled || totalAvailable === 0) {
    return null;
  }

  const urgencyLabel = (urgency: ResetUrgency): string => {
    switch (urgency) {
      case "day":
        return t("routerDashResetsExpiringToday");
      case "week":
        return t("routerDashResetsThisWeek");
      case "fortnight":
        return t("routerDashResetsNextTwoWeeks");
      case "later":
        return t("routerDashResetsLater");
      case "expired":
        return t("routerDashResetsExpired");
      case "unknown":
        return t("routerDashResetsNoExpiry");
    }
  };

  return (
    <section
      className={styles.section}
      aria-label={t("routerDashResetsHeading")}
    >
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h2 className={styles.sectionTitle}>
            {t("routerDashResetsHeading")}
          </h2>
          <Badge
            size="small"
            shape="count"
            tone={soonCount > 0 ? "warning" : "neutral"}
          >
            {activeAvailable}
          </Badge>
        </div>
        <Button
          variant="ghost"
          size="small"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? t("routerDashHide") : t("routerDashShow")}
        </Button>
      </div>

      {expanded && (
        <div className={styles.resetsGroups}>
          {groups.map((group) => (
            <div key={group.urgency} className={styles.resetsGroup}>
              <h3 className={styles.resetsGroupTitle}>
                <span>{urgencyLabel(group.urgency)}</span>
                <Badge
                  size="small"
                  shape="count"
                  tone={URGENCY_TONE[group.urgency]}
                >
                  {group.totalCount}
                </Badge>
              </h3>
              <ul className={styles.resetsList}>
                {group.rows.map((reset, index) => {
                  const quantity =
                    reset.available > 1 || (reset.total ?? 0) > 1
                      ? ` · ${reset.available}${reset.total ? ` / ${reset.total}` : ""}`
                      : "";
                  return (
                    <li
                      key={`${reset.account.id}-${index}`}
                      className={styles.resetRow}
                    >
                      <div className={styles.resetDetails}>
                        <Badge size="small" tone={URGENCY_TONE[group.urgency]}>
                          {formatExpiresIn(reset.expiresAt, nowMs)}
                        </Badge>
                        <span>{`${reset.label ?? t("routerDashResetDefaultLabel")}${quantity}`}</span>
                        <span className={styles.resetMeta}>
                          {reset.expiresAt
                            ? new Date(reset.expiresAt).toLocaleString()
                            : t("routerDashResetsNoExpiry")}
                        </span>
                      </div>
                      <Badge size="small" tone="neutral">
                        {`${accountDisplayName(reset.account)} · ${reset.account.provider}`}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
