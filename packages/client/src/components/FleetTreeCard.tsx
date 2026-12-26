import { useId } from "react";
import { useI18n } from "../i18n";
import {
  fleetHostIcon,
  fleetHostName,
  peerLauncherHost,
} from "../lib/fleetHostDisplay";
import {
  type FleetTreeGroup,
  fleetHostSpread,
  fleetLaunchRoute,
} from "../lib/fleetInboxHierarchy";
import {
  type InboxChildStatus,
  inboxChildStatus,
  isLiveInboxSection,
} from "../lib/inboxHierarchy";
import { formatSessionRelativeTime } from "../lib/sessionAge";
import {
  FleetApprovalActions,
  FleetCachedBadge,
  FleetChildRow,
  FleetExternalMark,
  FleetHostBadge,
  type FleetRowContext,
  FleetSessionLink,
  fleetApprovalKey,
  fleetItemTitle,
  fleetRowLink,
  useFleetHostName,
} from "./FleetInboxRow";
import styles from "./FleetTreeCard.module.css";
import { getTierConfig } from "./InboxTierSection";
import { InboxChildStatusMark } from "./InboxTreeCard";
import { ProviderBadge } from "./ProviderBadge";
import { Badge } from "./ui/Badge";
import { ButtonBase } from "./ui/Button";

const VISIBLE_LABELS = 2;

/** An idle root above live work. */
function rootIsIdle(group: FleetTreeGroup): boolean {
  return (
    isLiveInboxSection(group.section) && !isLiveInboxSection(group.rootState)
  );
}

function RootMark({ group }: { group: FleetTreeGroup }) {
  const section = group.rootState ?? group.rootSection;
  if (!section || rootIsIdle(group))
    return <span className={styles.idleMark} aria-hidden="true" />;
  return (
    <InboxChildStatusMark status={inboxChildStatus(group.root, section)} />
  );
}

/** A launching server the fleet does not list, as its session remembers it. */
function launcherHost(
  { createdByPeer }: FleetTreeGroup["root"]["item"],
  serverId: string,
  context: FleetRowContext,
) {
  const host = context.hosts.get(serverId);
  if (host || createdByPeer?.serverId !== serverId) return host;
  return peerLauncherHost(createdByPeer);
}

/**
 * The servers a cross-server launch went between, as `☁️ → 🏋️`. A session
 * launched on its own server shows that server alone.
 */
function RootHosts({
  group,
  context,
}: {
  group: FleetTreeGroup;
  context: FleetRowContext;
}) {
  const { t } = useI18n();
  const { item } = group.root;
  const route = fleetLaunchRoute(item);
  const to = useFleetHostName(item.serverId, context);
  if (!route)
    return <FleetHostBadge serverId={item.serverId} context={context} />;
  const launcher = launcherHost(item, route.from, context);
  const from = fleetHostName(launcher, t("fleetPeerFallback"));
  return (
    <span
      className={styles.route}
      role="img"
      aria-label={t("fleetRouteLabel", { from, to })}
      title={t("fleetRouteLabel", { from, to })}
      data-testid="fleet-route"
    >
      {fleetHostIcon(launcher)}
      <span className={styles.routeArrow}>→</span>
      {fleetHostIcon(context.hosts.get(route.to))}
    </span>
  );
}

/** Who launched a root from another server: `via ☁️ parent title`. */
function RootLauncher({
  group,
  context,
}: {
  group: FleetTreeGroup;
  context: FleetRowContext;
}) {
  const { t } = useI18n();
  const route = fleetLaunchRoute(group.root.item);
  if (!route) return null;
  const launcher = launcherHost(group.root.item, route.from, context);
  const parent = context.rows.get(group.root.createdBySessionId ?? "");
  const name = parent
    ? fleetItemTitle(parent.item)
    : fleetHostName(launcher, t("fleetPeerFallback"));
  return (
    <span className={styles.launcher} data-testid="fleet-via-parent">
      {t("fleetViaParent", {
        parent: `${fleetHostIcon(launcher)} ${name}`,
      })}
    </span>
  );
}

/** Counts in the order they matter; those the user may act on stand out. */
const ROLLUP: readonly [InboxChildStatus, string, boolean][] = [
  ["attention", "inboxChildrenAttentionMany", true],
  ["generating", "inboxChildrenGenerating", true],
  ["waiting", "inboxChildrenWaiting", false],
  ["queued", "inboxChildrenQueued", false],
  ["background", "inboxChildrenBackground", false],
  ["recent", "inboxChildrenRecent", false],
  ["unread", "inboxChildrenUnread", false],
];

function ChildrenSummary({ group }: { group: FleetTreeGroup }) {
  const { t } = useI18n();
  return (
    <span className={styles.summary}>
      {ROLLUP.map(([status, label, strong]) => {
        const count = group.childCounts[status];
        if (count === 0) return null;
        return (
          <span
            key={status}
            className={`${styles.rollup} ${strong ? styles.rollupStrong : ""}`}
          >
            <InboxChildStatusMark status={status} />
            {status === "attention" && count === 1
              ? t("inboxChildrenAttentionOne")
              : t(label as never, { count })}
          </span>
        );
      })}
    </span>
  );
}

/** The servers a tree's sessions run on, shown once it leaves its root's. */
function HostSpread({
  group,
  context,
}: {
  group: FleetTreeGroup;
  context: FleetRowContext;
}) {
  const { t } = useI18n();
  const fallback = t("fleetPeerFallback");
  const spread = fleetHostSpread(group);
  if (spread.length < 2) return null;
  const label = t("fleetHostSpread", {
    hosts: spread
      .map((serverId) => fleetHostName(context.hosts.get(serverId), fallback))
      .join(", "),
  });
  return (
    <span
      className={styles.spread}
      role="img"
      aria-label={label}
      title={label}
      data-testid="fleet-host-spread"
    >
      {spread.map((serverId) => (
        <span key={serverId}>{fleetHostIcon(context.hosts.get(serverId))}</span>
      ))}
    </span>
  );
}

export interface FleetTreeCardProps {
  group: FleetTreeGroup;
  expanded: boolean;
  /** Called with the root's `${serverId}:${sessionId}` key. */
  onToggleExpanded: (rootKey: string) => void;
  context: FleetRowContext;
}

/**
 * One Fleet Inbox entry: a session on any paired server, and under it the
 * sessions it launched, on whichever servers those run.
 */
export function FleetTreeCard({
  group,
  expanded,
  onToggleExpanded,
  context,
}: FleetTreeCardProps) {
  const { t } = useI18n();
  const drawerId = useId();
  const { children, hiddenChildCount, rootState } = group;
  const rootKey = group.root.sessionId;
  const { item } = group.root;
  const title = fleetItemTitle(item);
  const link = fleetRowLink(item, context);
  const host = useFleetHostName(item.serverId, context);
  const pending =
    rootState === "needsAttention"
      ? getTierConfig(rootState).getBadge?.(item)
      : null;
  const labels = item.labels ?? [];
  const config = item.modelConfig;
  return (
    <li
      className={`${styles.card} ${
        group.section === "needsAttention" || rootState === "needsAttention"
          ? styles.cardAttention
          : ""
      }`}
      data-fleet-tree={rootKey}
      data-fleet-server={item.serverId}
      data-testid="fleet-tree"
    >
      <div className={styles.root}>
        <FleetSessionLink
          item={item}
          link={link}
          context={context}
          className={styles.rootLink}
        >
          <span className={styles.titleLine}>
            <RootHosts group={group} context={context} />
            <span className={styles.markSlot}>
              <RootMark group={group} />
            </span>
            <span
              className={`${styles.title} ${item.hasUnread ? styles.titleUnread : ""}`}
            >
              {title}
            </span>
            {item.hasUnread && (
              <span className={styles.srOnly}>{t("sessionUnreadLabel")}</span>
            )}
            {rootIsIdle(group) && (
              <Badge size="small" tooltip={t("inboxParentIdleTooltip")}>
                {t("inboxParentIdle")}
              </Badge>
            )}
            {rootState === "background" && group.section !== "background" && (
              <Badge size="small" tooltip={t("inboxParentBackgroundTooltip")}>
                {t("inboxParentBackground")}
              </Badge>
            )}
            {link.kind === "external" && <FleetExternalMark />}
          </span>
          <span className={styles.meta} data-fleet-meta>
            <span className={styles.details}>
              <span className={styles.project} title={item.projectName}>
                {item.projectName}
              </span>
              <span className={styles.age}>
                {formatSessionRelativeTime(item.updatedAt)}
              </span>
              <span className={styles.host}>{host}</span>
              {pending && (
                <Badge tone={pending.tone} size="small">
                  {t(pending.label as never)}
                </Badge>
              )}
              <FleetCachedBadge item={item} context={context} />
              {labels.slice(0, VISIBLE_LABELS).map((label) => (
                <Badge key={label} size="small" className={styles.label}>
                  <span className={styles.labelText}>{label}</span>
                </Badge>
              ))}
              {labels.length > VISIBLE_LABELS && (
                <Badge
                  size="small"
                  tooltip={t("inboxSessionLabels", {
                    labels: labels.join(", "),
                  })}
                >
                  +{labels.length - VISIBLE_LABELS}
                </Badge>
              )}
              <RootLauncher group={group} context={context} />
            </span>
            {config && (config.model || config.thinking || config.effort) && (
              <span className={styles.model}>
                <span className={styles.fullModel}>
                  <ProviderBadge {...config} showThinking />
                </span>
                <span className={styles.shortModel}>
                  <ProviderBadge {...config} showThinking condensed />
                </span>
              </span>
            )}
          </span>
        </FleetSessionLink>
        <FleetApprovalActions
          key={fleetApprovalKey(item)}
          item={item}
          className={styles.rootApproval}
        />
      </div>
      {children.length > 0 && (
        <div className={styles.strip}>
          <ButtonBase
            className={styles.toggle}
            data-fleet-tree-toggle={rootKey}
            aria-expanded={expanded}
            aria-controls={expanded ? drawerId : undefined}
            onClick={() => onToggleExpanded(rootKey)}
          >
            <svg
              viewBox="0 0 12 12"
              aria-hidden="true"
              className={`${styles.chevron} ${expanded ? styles.chevronExpanded : ""}`}
            >
              <path d="m4 2 4 4-4 4" />
            </svg>
            <span className={styles.srOnly}>
              {t("inboxChildrenOf", { title })}
            </span>
            <ChildrenSummary group={group} />
            <HostSpread group={group} context={context} />
            {hiddenChildCount > 0 && (
              <span className={styles.hiddenCount}>
                {t("inboxChildrenHidden", { count: hiddenChildCount })}
              </span>
            )}
          </ButtonBase>
        </div>
      )}
      {expanded && children.length > 0 && (
        <div id={drawerId} className={styles.drawer}>
          <ul className={styles.outline}>
            {children.map((child) => (
              <FleetChildRow
                key={child.item.sessionId}
                child={child}
                root={item}
                context={context}
              />
            ))}
          </ul>
          {hiddenChildCount > 0 && (
            <p className={styles.footnote}>
              {hiddenChildCount === 1
                ? t("inboxChildrenHiddenNoteOne")
                : t("inboxChildrenHiddenNoteMany", { count: hiddenChildCount })}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
