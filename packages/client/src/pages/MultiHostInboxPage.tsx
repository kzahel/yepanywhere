import styles from "./MultiHostInboxPage.module.css";
import pageStyles from "../layouts/PageLayout.module.css";
import { useCallback, useEffect, useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { MULTI_HOST_STATUS_KEYS } from "../components/ActiveHostsDialog";
import {
  MultiHostHostMarker,
  MultiHostStatusDot,
} from "../components/MultiHostHostMarker";
import { PageHeader } from "../components/PageHeader";
import { ThinkingIndicator } from "../components/ThinkingIndicator";
import { YepAnywhereLogo } from "../components/YepAnywhereLogo";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button, buttonClassName } from "../components/ui/Button";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import { useMultiHostHostActions } from "../hooks/useMultiHostHostActions";
import { useMultiHostInboxSources } from "../hooks/useMultiHostInboxSources";
import {
  openActiveHostsDialog,
  recordLastActiveWorkspaceHost,
  useLastActiveWorkspaceHostId,
} from "../hooks/useMultiHostWorkspaceUi";
import { type MessageKey, useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import type { InboxSection } from "../lib/inboxSections";
import {
  countMultiHostInbox,
  countMultiHostSections,
  findMultiHostFilterHost,
  MULTI_HOST_INBOX_SECTIONS,
  type MultiHostInboxItem,
  mergeMultiHostInbox,
  multiHostHostStatusKind,
  multiHostSessionPath,
  selectDefaultWorkspaceHost,
} from "../lib/multiHostInbox";
import { relayRouteHostState } from "../lib/relayRouteHost";
import {
  getRelayBasePath,
  MULTI_HOST_INBOX_HOST_PARAM,
} from "../lib/remoteRoutePaths";
import { formatSessionRelativeTime } from "../lib/sessionAge";
import { getSessionDisplayTitle } from "../utils";

const HOST_FILTER_PARAM = MULTI_HOST_INBOX_HOST_PARAM;

interface SectionConfig {
  titleKey: MessageKey;
  className: string | undefined;
  /** Rows come from the server's Active tier and show an activity dot. */
  activity?: boolean;
  hideWhenEmpty?: boolean;
}

const SECTION_CONFIG: Record<InboxSection, SectionConfig> = {
  needsAttention: {
    titleKey: "inboxTierNeedsAttention",
    className: styles.tierAttention,
  },
  active: {
    titleKey: "inboxTierActive",
    className: styles.tierActive,
    activity: true,
  },
  background: {
    titleKey: "inboxTierBackground",
    className: styles.tierMuted,
    activity: true,
    hideWhenEmpty: true,
  },
  recentActivity: {
    titleKey: "inboxTierRecentActivity",
    className: styles.tierRecent,
  },
  unread8h: { titleKey: "inboxTierUnread8h", className: styles.tierUnread },
  unread24h: { titleKey: "inboxTierUnread24h", className: styles.tierMuted },
};

function pendingInputBadgeKey(item: MultiHostInboxItem): MessageKey | null {
  if (item.pendingInputType === "tool-approval") return "inboxBadgeApproval";
  if (item.pendingInputType === "user-question") return "inboxBadgeQuestion";
  return null;
}

function MultiHostInboxRow({
  item,
  config,
}: {
  item: MultiHostInboxItem;
  config: SectionConfig;
}) {
  const { t } = useI18n();
  const title = getSessionDisplayTitle({
    customTitle: item.customTitle,
    title: item.sessionTitle,
  });
  const badgeKey = pendingInputBadgeKey(item);
  const showActivity =
    config.activity &&
    !item.activityInferredFromInboxTier &&
    item.activity === "in-turn";
  return (
    <li>
      <Link
        to={multiHostSessionPath(
          item.relayUsername,
          item.projectId,
          item.sessionId,
        )}
        state={relayRouteHostState(item.hostId)}
        className={styles.row}
        data-multi-host-row={item.key}
        data-host-id={item.hostId}
        data-session-unread={item.hasUnread || undefined}
        onClick={() => recordLastActiveWorkspaceHost(item.hostId)}
      >
        <MultiHostHostMarker
          icon={item.hostIcon}
          displayName={item.hostDisplayName}
        />
        <span className={styles.rowMain}>
          <span className={styles.rowTitle}>{title}</span>
          <span className={styles.rowMeta}>
            <span className={styles.rowProject}>{item.projectName}</span>
            <span aria-hidden="true">·</span>
            <span>{formatSessionRelativeTime(item.updatedAt)}</span>
          </span>
        </span>
        <span className={styles.rowEnd}>
          {item.hasUnread && (
            <span className={styles.visuallyHidden}>
              {t("multiHostInboxUnread")}
            </span>
          )}
          {badgeKey && (
            <Badge tone="info" size="small">
              {t(badgeKey)}
            </Badge>
          )}
          {showActivity && <ThinkingIndicator />}
        </span>
      </Link>
    </li>
  );
}

/** The merged Inbox body, shared by the sidebar and standalone shells. */
function MultiHostInboxContent() {
  const { t } = useI18n();
  const workspace = useMultiHostWorkspace();
  const { snapshot } = workspace;
  const remote = useOptionalRemoteConnection();
  const lastActiveHostId = useLastActiveWorkspaceHostId();
  const { signIn } = useMultiHostHostActions();
  const [searchParams, setSearchParams] = useSearchParams();
  const sources = useMultiHostInboxSources(snapshot.hosts);

  const filterParam = searchParams.get(HOST_FILTER_PARAM);
  const filterHost = findMultiHostFilterHost(snapshot.hosts, filterParam);
  const filterHostId = filterHost?.hostId ?? null;
  const sections = useMemo(
    () => mergeMultiHostInbox(sources, filterHostId),
    [sources, filterHostId],
  );
  const totals = useMemo(() => countMultiHostInbox(sources), [sources]);
  const shownCount = countMultiHostSections(sections);

  const setFilter = useCallback(
    (hostId: string | null) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (hostId) next.set(HOST_FILTER_PARAM, hostId);
          else next.delete(HOST_FILTER_PARAM);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // A filter naming no checked host (unchecked, removed or ambiguous) would
  // silently return if that host came back, and would skew New Session.
  const staleFilter = snapshot.enabled && !!filterParam && !filterHost;
  useEffect(() => {
    if (staleFilter) setFilter(null);
  }, [setFilter, staleFilter]);

  const newSessionHost =
    filterHost ??
    selectDefaultWorkspaceHost(snapshot.hosts, [
      remote?.currentHostId,
      lastActiveHostId,
    ]) ??
    snapshot.hosts[0] ??
    null;

  const offlineHosts = snapshot.hosts.filter(
    (host) => multiHostHostStatusKind(host.status) === "offline",
  );
  const signInHosts = snapshot.hosts.filter(
    (host) => host.status === "sign-in-required",
  );
  const connecting =
    sources.length === 0 &&
    snapshot.hosts.some((host) => host.status === "connecting");

  return (
    <main className={pageStyles.pageScrollContainer} data-page-scroll-container>
      <div className={`${pageStyles.pageContentInner} ${styles.root}`}>
        <div className={styles.toolbar}>
          <fieldset
            className={styles.chips}
            aria-label={t("multiHostInboxHostFilter")}
          >
            <Button
              size="small"
              variant="outline"
              aria-pressed={filterHost === null}
              onClick={() => setFilter(null)}
            >
              {t("multiHostInboxAllHosts")}
              <Badge shape="count" size="small">
                {totals.total}
              </Badge>
            </Button>
            {snapshot.hosts.map((host) => {
              const status = multiHostHostStatusKind(host.status);
              const counts = totals.byHost.get(host.hostId);
              const icon = host.hostIdentity?.icon;
              return (
                <Button
                  key={host.hostId}
                  size="small"
                  variant="outline"
                  aria-pressed={filterHostId === host.hostId}
                  aria-label={t("multiHostInboxHostChipLabel", {
                    host: host.displayName,
                    status: t(MULTI_HOST_STATUS_KEYS[status]),
                  })}
                  data-host-chip={host.hostId}
                  onClick={() => setFilter(host.hostId)}
                >
                  <MultiHostStatusDot status={status} />
                  {icon && <span aria-hidden="true">{icon}</span>}
                  <span className={styles.chipName}>{host.displayName}</span>
                  {counts && counts.needsAttention > 0 ? (
                    <Badge
                      tone="accent"
                      emphasis="solid"
                      shape="count"
                      size="small"
                    >
                      {counts.needsAttention}
                    </Badge>
                  ) : counts && counts.total > 0 ? (
                    <Badge shape="count" size="small">
                      {counts.total}
                    </Badge>
                  ) : null}
                </Button>
              );
            })}
          </fieldset>
          <div className={styles.toolbarActions}>
            <Button
              size="small"
              variant="ghost"
              onClick={openActiveHostsDialog}
            >
              {t("multiHostInboxActiveHosts")}
            </Button>
            {newSessionHost && (
              <Link
                to={`${getRelayBasePath(newSessionHost.relayUsername)}/new-session`}
                state={relayRouteHostState(newSessionHost.hostId)}
                className={buttonClassName({
                  variant: "primary",
                  size: "small",
                })}
                data-multi-host-new-session={newSessionHost.hostId}
                onClick={() =>
                  recordLastActiveWorkspaceHost(newSessionHost.hostId)
                }
              >
                {t("multiHostInboxNewSession")}
              </Link>
            )}
          </div>
        </div>

        {offlineHosts.length > 0 && (
          <Banner
            tone="warning"
            role="none"
            compact
            actions={
              <>
                <Button
                  size="small"
                  onClick={() => {
                    const [only] = offlineHosts;
                    if (offlineHosts.length === 1 && only) {
                      workspace.retryHost(only.hostId);
                    } else {
                      workspace.retryAllOffline();
                    }
                  }}
                >
                  {t(
                    offlineHosts.length > 1
                      ? "multiHostInboxRetryAll"
                      : "multiHostInboxRetry",
                  )}
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={openActiveHostsDialog}
                >
                  {t("multiHostInboxActiveHosts")}
                </Button>
              </>
            }
          >
            {t("multiHostInboxOfflineBanner", {
              hosts: offlineHosts.map((host) => host.displayName).join(", "),
            })}
          </Banner>
        )}
        {signInHosts.length > 0 && (
          <Banner
            tone="warning"
            role="none"
            compact
            actions={signInHosts.slice(0, 3).map((host) => (
              <Button
                key={host.hostId}
                size="small"
                variant="outline"
                onClick={() => signIn(host.hostId)}
              >
                {t("multiHostInboxSignInHost", { host: host.displayName })}
              </Button>
            ))}
          >
            {t("multiHostInboxSignInBanner", {
              hosts: signInHosts.map((host) => host.displayName).join(", "),
            })}
          </Banner>
        )}

        {snapshot.hosts.length === 0 ? (
          <div className={styles.empty} data-multi-host-inbox-empty>
            <h3>{t("multiHostInboxNoHostsTitle")}</h3>
            <p>{t("multiHostInboxNoHostsDescription")}</p>
            <Button variant="primary" onClick={openActiveHostsDialog}>
              {t("multiHostInboxActiveHosts")}
            </Button>
          </div>
        ) : connecting ? (
          <p className={pageStyles.loading}>{t("multiHostInboxConnecting")}</p>
        ) : shownCount === 0 ? (
          <div className={styles.empty} data-multi-host-inbox-empty>
            <h3>{t("inboxEmptyTitle")}</h3>
            <p>
              {filterHost
                ? t("multiHostInboxEmptyHost", { host: filterHost.displayName })
                : t("multiHostInboxEmptyDescription", {
                    count: sources.length,
                  })}
            </p>
          </div>
        ) : (
          <div className={styles.sections}>
            {MULTI_HOST_INBOX_SECTIONS.map((section) => {
              const config = SECTION_CONFIG[section];
              const items = sections[section];
              if (items.length === 0 && config.hideWhenEmpty) return null;
              return (
                <section
                  key={section}
                  className={`${styles.section} ${config.className ?? ""}`}
                  data-multi-host-section={section}
                >
                  <h2 className={styles.sectionHeader}>
                    {t(config.titleKey)}
                    <Badge
                      shape="count"
                      size="small"
                      palette={{ color: "currentColor" }}
                    >
                      {items.length}
                    </Badge>
                  </h2>
                  {items.length === 0 ? (
                    <p className={styles.sectionEmpty}>
                      {t("inboxNoSessions")}
                    </p>
                  ) : (
                    <ul className={styles.list}>
                      {items.map((item) => (
                        <MultiHostInboxRow
                          key={item.key}
                          item={item}
                          config={config}
                        />
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}

/** `/-/inbox` inside the navigation shell, over the default host's sidebar. */
export function MultiHostInboxPage() {
  const { t } = useI18n();
  const { isWideScreen } = useNavigationLayout();
  return (
    <MainContent isWideScreen={isWideScreen}>
      <PageHeader title={t("multiHostInboxTitle")} crossHost />
      <MultiHostInboxContent />
    </MainContent>
  );
}

/**
 * `/-/inbox` before any active host has connected: no host's sidebar can
 * render yet, so host status, retry and sign-in stand alone.
 */
export function MultiHostInboxStandalonePage() {
  const { t } = useI18n();
  return (
    <div className={styles.standalone} data-multi-host-inbox-standalone>
      <header className={styles.standaloneHeader}>
        <YepAnywhereLogo />
        <h1 className={styles.standaloneTitle}>{t("multiHostInboxTitle")}</h1>
      </header>
      <MultiHostInboxContent />
    </div>
  );
}
