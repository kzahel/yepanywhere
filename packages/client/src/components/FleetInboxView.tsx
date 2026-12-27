import { useMemo, useState } from "react";
import { useFleetViewer } from "../hooks/useFleetViewer";
import type { FleetInboxState } from "../hooks/useFleetInbox";
import { useFleetInboxLayout } from "../hooks/useFleetInboxLayout";
import { useInboxTreeExpansion } from "../hooks/useInboxTreeExpansion";
import { useStableFleetCards } from "../hooks/useStableFleetCards";
import { useI18n } from "../i18n";
import {
  buildFleetSections,
  EMPTY_FLEET_INDEX,
  type FleetLayout,
  fleetLiveCounts,
  fleetProjectOptions,
  indexFleetInbox,
  summarizeFleetConnections,
} from "../lib/fleetInboxHierarchy";
import pageStyles from "../layouts/PageLayout.module.css";
import collectionStyles from "./CollectionLayout.module.css";
import { FleetHostStrip } from "./FleetHostStrip";
import type { FleetRowContext } from "./FleetInboxRow";
import styles from "./FleetInboxView.module.css";
import { FleetTreeCard } from "./FleetTreeCard";
import { InboxTierSection, InboxTiers, TIER_CONFIGS } from "./InboxTierSection";
import { Badge } from "./ui/Badge";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { SegmentedControl } from "./ui/SegmentedControl";

export type InboxScope = "local" | "fleet";

/** Longer names are cut by the pill's width, so they also get a tooltip. */
const FULL_NAME_LENGTH = 16;

/** The Inbox header's `Local | Fleet` choice. */
export function InboxScopeControl({
  scope,
  onChange,
}: {
  scope: InboxScope;
  onChange: (scope: InboxScope) => void;
}) {
  const { t } = useI18n();
  return (
    <SegmentedControl<InboxScope>
      aria-label={t("inboxScope")}
      size="small"
      // Each choice is a navigation, so arrow keys only move focus.
      activation="manual"
      value={scope}
      onChange={onChange}
      data-testid="inbox-scope"
      options={[
        {
          value: "local",
          label: t("inboxScopeLocal"),
          "data-testid": "inbox-scope-local",
        },
        {
          value: "fleet",
          label: t("inboxScopeFleet"),
          "data-testid": "inbox-scope-fleet",
        },
      ]}
    />
  );
}

/** How many servers are current, as `5/5 warm` or `4/5 · 1 reconnecting`. */
function ConnectionSummary({
  hosts,
}: {
  hosts: NonNullable<FleetInboxState["snapshot"]>["hosts"];
}) {
  const { t } = useI18n();
  const { total, warm, reconnecting, unavailable } =
    summarizeFleetConnections(hosts);
  const parts = [t("fleetConnectionsWarm", { warm, total })];
  if (reconnecting > 0)
    parts.push(t("fleetConnectionsReconnecting", { count: reconnecting }));
  if (unavailable > 0)
    parts.push(t("fleetConnectionsUnavailable", { count: unavailable }));
  return (
    <Badge
      size="small"
      tone={warm === total ? "success" : "warning"}
      role="img"
      aria-label={`${t("fleetConnectionsLabel")}: ${parts.join(", ")}`}
      data-testid="fleet-connection-summary"
    >
      {parts.join(" · ")}
    </Badge>
  );
}

/**
 * The Fleet Inbox: every paired server's sessions in the Inbox's own tiers,
 * nested under whichever session launched them, on whichever server.
 */
export function FleetInboxView({ fleet }: { fleet: FleetInboxState }) {
  const { t } = useI18n();
  const viewer = useFleetViewer();
  const { snapshot, orderVersion, loading, error, refresh, refreshing } = fleet;
  const [layout, setLayout] = useFleetInboxLayout();
  const [hostFilter, setHostFilter] = useState<string>();
  const [projectFilter, setProjectFilter] = useState<string>();

  const index = useMemo(
    () => (snapshot ? indexFleetInbox(snapshot) : EMPTY_FLEET_INDEX),
    [snapshot],
  );
  const hosts = snapshot?.hosts;
  // A server that left the fleet takes its filter with it.
  const serverId = hosts?.some((host) => host.serverId === hostFilter)
    ? hostFilter
    : undefined;
  const grouped = useMemo(
    () =>
      buildFleetSections(index, layout, {
        serverId,
        projectName: projectFilter,
      }),
    [index, layout, serverId, projectFilter],
  );
  const sections = useStableFleetCards(
    grouped,
    JSON.stringify([orderVersion, layout, serverId, projectFilter]),
  );
  const trees = useInboxTreeExpansion(sections, index.tiers.needsAttention);
  const context = useMemo(
    (): FleetRowContext => ({
      hosts: new Map((hosts ?? []).map((host) => [host.serverId, host])),
      rows: index.rows,
      viewer,
    }),
    [hosts, index, viewer],
  );
  const projects = useMemo(
    () => fleetProjectOptions(index, projectFilter),
    [index, projectFilter],
  );
  const liveCounts = useMemo(() => fleetLiveCounts(index), [index]);

  const total = TIER_CONFIGS.reduce(
    (count, config) => count + sections[config.key].length,
    0,
  );
  const filtered = serverId !== undefined || projectFilter !== undefined;

  return (
    <main
      className={`${pageStyles.pageScrollContainer} ${styles.scroller}`}
      data-page-scroll-container
      data-testid="fleet-inbox"
    >
      <div className={pageStyles.pageContentInner} data-page-content-inner>
        {hosts && (
          <FleetHostStrip
            hosts={hosts}
            liveCounts={liveCounts}
            selected={serverId}
            onSelect={setHostFilter}
          />
        )}
        {hosts && (
          <div className={styles.toolbar} data-fleet-toolbar>
            <SegmentedControl<FleetLayout>
              aria-label={t("inboxLayout")}
              size="small"
              value={layout}
              onChange={setLayout}
              data-testid="fleet-layout"
              options={[
                { value: "grouped", label: t("inboxLayoutGrouped") },
                { value: "flat", label: t("inboxLayoutFlat") },
              ]}
            />
            {trees.hasTrees && (
              <Button size="small" onClick={trees.toggleAll}>
                {t(trees.allExpanded ? "inboxCollapseAll" : "inboxExpandAll")}
              </Button>
            )}
            <Button
              size="small"
              busy={refreshing}
              title={t("fleetRefreshTooltip")}
              onClick={() => void refresh()}
              data-testid="fleet-refresh"
            >
              {t("inboxRefresh")}
            </Button>
            <span className={styles.summary}>
              <ConnectionSummary hosts={hosts} />
            </span>
          </div>
        )}
        {projects.length > 0 && (
          <div className={styles.projects} data-testid="fleet-project-pills">
            <SegmentedControl
              aria-label={t("inboxProjectPills")}
              size="small"
              value={projectFilter ?? ""}
              onChange={(value) => setProjectFilter(value || undefined)}
              options={[
                { value: "", label: t("inboxProjectPillsAll") },
                ...projects.map(({ name }) => ({
                  value: name,
                  label: name,
                  className: styles.projectName,
                  tooltip: name.length > FULL_NAME_LENGTH ? name : undefined,
                })),
              ]}
            />
          </div>
        )}

        {loading && (
          <p className={pageStyles.loading} data-loading>
            {t("fleetLoading")}
          </p>
        )}
        {error && (
          <Banner tone={snapshot ? "warning" : "error"}>
            {t("fleetError", { message: error.message })}
          </Banner>
        )}

        {snapshot && total === 0 && (
          <div className={collectionStyles.inboxEmpty} data-inbox-empty>
            <svg
              width="48"
              height="48"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
            <h3>
              {t(filtered ? "inboxFilteredEmptyTitle" : "inboxEmptyTitle")}
            </h3>
            <p>
              {t(
                filtered
                  ? "inboxFilteredEmptyDescription"
                  : "fleetEmptyDescription",
              )}
            </p>
          </div>
        )}

        {snapshot && total > 0 && (
          <InboxTiers>
            {TIER_CONFIGS.map((config) => (
              <InboxTierSection
                key={config.key}
                config={config}
                count={sections[config.key].length}
                sectionAttributes={{ "data-fleet-section": config.key }}
              >
                {sections[config.key].map((group) => (
                  <FleetTreeCard
                    key={group.root.sessionId}
                    group={group}
                    expanded={trees.isExpanded(group.root.sessionId)}
                    onToggleExpanded={trees.toggle}
                    context={context}
                  />
                ))}
              </InboxTierSection>
            ))}
          </InboxTiers>
        )}
      </div>
    </main>
  );
}
