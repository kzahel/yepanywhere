import styles from "./MultiHostInboxPage.module.css";
import pageStyles from "../layouts/PageLayout.module.css";
import {
  SESSION_CREATION_PROVENANCE_CAPABILITY,
  SESSION_LABELS_CAPABILITY,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo } from "react";
import { createSessionApi } from "../api/sessionClient";
import { Link, useSearchParams } from "react-router-dom";
import { MULTI_HOST_STATUS_KEYS } from "../components/ActiveHostsDialog";
import { BulkActionBar } from "../components/BulkActionBar";
import { FilterDropdown } from "../components/FilterDropdown";
import { InboxLabelFilterDropdown } from "../components/InboxLabelFilterDropdown";
import {
  MultiHostHostMarker,
  MultiHostStatusDot,
} from "../components/MultiHostHostMarker";
import {
  type InboxLabelEditor,
  InboxSessionRow,
  InboxTierSection,
  InboxTierSelectButton,
  InboxTiers,
  TIER_CONFIGS,
  type TierConfig,
} from "../components/InboxTierSection";
import { PageHeader } from "../components/PageHeader";
import { YepAnywhereLogo } from "../components/YepAnywhereLogo";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button, buttonClassName } from "../components/ui/Button";
import { useMultiHostWorkspace } from "../contexts/MultiHostWorkspaceContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import {
  type InboxCreationFilter,
  useInboxCreationFilterForScope,
} from "../hooks/useInboxCreationFilter";
import { useInboxIncludeHiddenForScope } from "../hooks/useInboxIncludeHidden";
import { useInboxLabelFilterForScope } from "../hooks/useInboxLabelFilter";
import {
  type SelectableInboxRow,
  useInboxSelection,
} from "../hooks/useInboxSelection";
import {
  multiHostCapabilityHosts,
  useMultiHostVersions,
} from "../hooks/useMultiHostCapabilities";
import { useMultiHostHiddenInbox } from "../hooks/useMultiHostHiddenInbox";
import { useMultiHostHostActions } from "../hooks/useMultiHostHostActions";
import {
  useMultiHostInboxSources,
  useRetainedMultiHostDraftDecorations,
} from "../hooks/useMultiHostInboxSources";
import {
  openActiveHostsDialog,
  recordLastActiveWorkspaceHost,
  useLastActiveWorkspaceHostId,
} from "../hooks/useMultiHostWorkspaceUi";
import { useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import { acknowledgeDeliveredTurn } from "../lib/deliveredTurnAcknowledgement";
import {
  collectInboxLabels,
  inboxViewFilterActive,
  type InboxViewFilters,
} from "../lib/inboxFilters";
import {
  countMultiHostInbox,
  countMultiHostSections,
  filterMultiHostInboxSections,
  findMultiHostFilterHost,
  type MultiHostInboxItem,
  mergeMultiHostInbox,
  multiHostHostStatusKind,
  multiHostInboxRowSource,
  selectDefaultWorkspaceHost,
  setMultiHostSessionUnread,
  sharedMultiHostRelayUsernames,
  updateMultiHostSessionMetadata,
} from "../lib/multiHostInbox";
import { relayRouteHostState } from "../lib/relayRouteHost";
import {
  getRelayBasePath,
  MULTI_HOST_INBOX_HOST_PARAM,
} from "../lib/remoteRoutePaths";
import type { YaSourceRuntime } from "../lib/sourceRuntimeTypes";

const HOST_FILTER_PARAM = MULTI_HOST_INBOX_HOST_PARAM;
/** Merged-Inbox view filters are remembered apart from any one host's. */
const MULTI_HOST_FILTER_SCOPE = "multi-host-inbox";
const NO_LABELS: readonly string[] = [];

/**
 * One merged row: the single-host Inbox card with its host marker. Every
 * per-session read and write goes to the row's own host, never the shell's
 * current source, whose sessions may share this row's id.
 */
function MultiHostInboxSessionRow({
  item,
  config,
  runtime,
  sharedRelayUsername,
  isSelected,
  isSelectionMode,
  onSelect,
  onStartSelect,
  sessionLabelsAvailable,
  knownLabels,
}: {
  item: MultiHostInboxItem;
  config: TierConfig;
  runtime: YaSourceRuntime | null;
  /** This row's own host advertises `session-labels`. */
  sessionLabelsAvailable: boolean;
  knownLabels: readonly string[];
  /** Another saved host has this row's relay username. */
  sharedRelayUsername: boolean;
  isSelected: boolean;
  isSelectionMode: boolean;
  onSelect: (key: string, selected: boolean, shiftKey?: boolean) => void;
  onStartSelect: (key: string) => void;
}) {
  const { hostId, sessionId, key } = item;
  const linkState = useMemo(() => relayRouteHostState(hostId), [hostId]);
  const source = useMemo(() => multiHostInboxRowSource(item), [item]);
  const onSetUnread = useMemo(
    () =>
      runtime
        ? (unread: boolean) =>
            setMultiHostSessionUnread(runtime, sessionId, unread)
        : undefined,
    [runtime, sessionId],
  );
  const onAcknowledgeTurn = useMemo(() => {
    if (!runtime) return undefined;
    const { markSessionSeen } = createSessionApi((path, init) =>
      runtime.transport.fetch(path, init),
    );
    return (messageId: string) =>
      acknowledgeDeliveredTurn(sessionId, messageId, markSessionSeen);
  }, [runtime, sessionId]);
  const onUpdateMetadata = useMemo(
    () =>
      runtime
        ? (updates: {
            title?: string;
            archived?: boolean;
            starred?: boolean;
          }) => updateMultiHostSessionMetadata(runtime, sessionId, updates)
        : undefined,
    [runtime, sessionId],
  );
  const labelEditor = useMemo(
    (): InboxLabelEditor | undefined =>
      runtime && sessionLabelsAvailable
        ? {
            knownLabels,
            save: (id, update) =>
              updateMultiHostSessionMetadata(runtime, id, update),
          }
        : undefined,
    [runtime, sessionLabelsAvailable, knownLabels],
  );
  const handleSelect = useCallback(
    (_sessionId: string, selected: boolean, shiftKey?: boolean) =>
      onSelect(key, selected, shiftKey),
    [key, onSelect],
  );
  const handleStartSelect = useCallback(
    () => onStartSelect(key),
    [key, onStartSelect],
  );
  const onNavigate = useCallback(
    () => recordLastActiveWorkspaceHost(hostId),
    [hostId],
  );
  return (
    <InboxSessionRow
      item={item}
      config={config}
      showProjectName
      basePath={getRelayBasePath(item.relayUsername)}
      hasDraft={item.hasDraft === true}
      cardLeading={
        <MultiHostHostMarker
          icon={item.hostIcon}
          displayName={item.hostDisplayName}
        />
      }
      linkState={linkState}
      hostInLinks={sharedRelayUsername}
      source={source}
      onSetUnread={onSetUnread}
      onAcknowledgeTurn={onAcknowledgeTurn}
      onUpdateMetadata={onUpdateMetadata}
      isSelected={isSelected}
      isSelectionMode={isSelectionMode}
      onSelect={runtime ? handleSelect : undefined}
      onStartSelect={runtime ? handleStartSelect : undefined}
      onNavigate={onNavigate}
      labelEditor={labelEditor}
      rowAttributes={{
        "data-multi-host-row": item.key,
        "data-host-id": hostId,
      }}
    />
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
  const hostVersions = useMultiHostVersions(snapshot.hosts);
  const provenanceHosts = useMemo(
    () =>
      multiHostCapabilityHosts(
        hostVersions,
        SESSION_CREATION_PROVENANCE_CAPABILITY,
      ),
    [hostVersions],
  );
  const labelHosts = useMemo(
    () => multiHostCapabilityHosts(hostVersions, SESSION_LABELS_CAPABILITY),
    [hostVersions],
  );
  const [savedCreatedVia, setCreatedVia] = useInboxCreationFilterForScope(
    MULTI_HOST_FILTER_SCOPE,
  );
  const [savedLabels, setSelectedLabels] = useInboxLabelFilterForScope(
    MULTI_HOST_FILTER_SCOPE,
  );
  const [savedIncludeHidden, setIncludeHidden] = useInboxIncludeHiddenForScope(
    MULTI_HOST_FILTER_SCOPE,
  );
  // Each filter applies while any host can supply its field; rows from older
  // hosts have no provenance and no labels.
  const creationFilterAvailable = provenanceHosts.size > 0;
  const labelFilterAvailable = labelHosts.size > 0;
  const createdVia = creationFilterAvailable ? savedCreatedVia : "all";
  const selectedLabels = labelFilterAvailable ? savedLabels : NO_LABELS;
  const includeHidden = labelFilterAvailable && savedIncludeHidden;
  // Hidden rows come from each capable host's own `includeHidden` Inbox,
  // the current host's included; every default Inbox stays live for the
  // sidebar and single-host readers. Older hosts keep their default rows.
  const hiddenHostIds = useMultiHostHiddenInbox(
    snapshot.hosts,
    hostVersions,
    includeHidden,
  );
  const sources = useMultiHostInboxSources(snapshot.hosts, { hiddenHostIds });
  useRetainedMultiHostDraftDecorations(snapshot.hosts);
  const sharedRelayUsernames = useMemo(
    () => sharedMultiHostRelayUsernames(snapshot.availableHosts),
    [snapshot.availableHosts],
  );
  const runtimeByHostId = useMemo(
    () => new Map(sources.map(({ host }) => [host.hostId, host.runtime])),
    [sources],
  );
  const viewFilters = useMemo(
    (): InboxViewFilters => ({ createdVia, labels: selectedLabels }),
    [createdVia, selectedLabels],
  );
  const viewFiltered = inboxViewFilterActive(viewFilters);

  const filterParam = searchParams.get(HOST_FILTER_PARAM);
  const filterHost = findMultiHostFilterHost(snapshot.hosts, filterParam);
  const filterHostId = filterHost?.hostId ?? null;
  const mergedSections = useMemo(
    () => mergeMultiHostInbox(sources, filterHostId),
    [sources, filterHostId],
  );
  const sections = useMemo(
    () => filterMultiHostInboxSections(mergedSections, viewFilters),
    [mergedSections, viewFilters],
  );
  const knownLabels = useMemo(
    () =>
      labelFilterAvailable
        ? collectInboxLabels(
            sources.flatMap(({ inbox }) => [
              ...inbox.needsAttention,
              ...inbox.active,
              ...inbox.recentActivity,
              ...inbox.unread8h,
              ...inbox.unread24h,
            ]),
          )
        : NO_LABELS,
    [labelFilterAvailable, sources],
  );
  const totals = useMemo(() => countMultiHostInbox(sources), [sources]);
  const shownCount = countMultiHostSections(sections);

  const selectableRows = useMemo((): Array<
    SelectableInboxRow & { item: MultiHostInboxItem; runtime: YaSourceRuntime }
  > => {
    const rows: Array<
      SelectableInboxRow & {
        item: MultiHostInboxItem;
        runtime: YaSourceRuntime;
      }
    > = [];
    for (const config of TIER_CONFIGS) {
      const isActive =
        config.key === "needsAttention" ||
        config.key === "active" ||
        config.key === "background";
      for (const item of sections[config.key]) {
        const runtime = runtimeByHostId.get(item.hostId);
        if (!runtime) continue;
        rows.push({
          key: item.key,
          item,
          runtime,
          hasUnread: item.hasUnread,
          isStarred: item.isStarred,
          isActive,
        });
      }
    }
    return rows;
  }, [runtimeByHostId, sections]);

  const setMultiHostUnread = useCallback(
    async (
      row: SelectableInboxRow & {
        item: MultiHostInboxItem;
        runtime: YaSourceRuntime;
      },
      unread: boolean,
    ) => {
      await setMultiHostSessionUnread(row.runtime, row.item.sessionId, unread);
    },
    [],
  );

  const updateMultiHostMetadata = useCallback(
    async (
      row: SelectableInboxRow & {
        item: MultiHostInboxItem;
        runtime: YaSourceRuntime;
      },
      updates: { starred?: boolean; archived?: boolean },
    ) => {
      await updateMultiHostSessionMetadata(
        row.runtime,
        row.item.sessionId,
        updates,
      );
    },
    [],
  );

  const selection = useInboxSelection({
    orderedItems: selectableRows,
    setUnread: setMultiHostUnread,
    updateMetadata: updateMultiHostMetadata,
  });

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
      <div
        className={`${pageStyles.pageContentInner} ${styles.root} ${
          selection.selectedItems.length > 0 ? styles.withBulkBar : ""
        }`}
      >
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
            {creationFilterAvailable && (
              <FilterDropdown<InboxCreationFilter>
                label={t("inboxStartedVia")}
                placeholder={t("inboxAllSessions")}
                triggerSize="small"
                options={[
                  {
                    value: "all",
                    label: t("inboxAllSessions"),
                    clearSelection: true,
                  },
                  { value: "ui", label: t("inboxStartedViaUi") },
                  { value: "api", label: t("inboxStartedViaApi") },
                  {
                    value: "unspecified",
                    label: t("inboxStartedViaUnspecified"),
                  },
                ]}
                selected={createdVia === "all" ? [] : [createdVia]}
                onChange={(selected) => setCreatedVia(selected[0] ?? "all")}
                multiSelect={false}
              />
            )}
            {labelFilterAvailable && (
              <InboxLabelFilterDropdown
                labels={knownLabels}
                selected={selectedLabels}
                onChange={setSelectedLabels}
              />
            )}
            {labelFilterAvailable && (
              <Button
                size="small"
                variant="outline"
                aria-pressed={includeHidden}
                title={t("inboxShowHiddenTooltip")}
                onClick={() => setIncludeHidden(!includeHidden)}
              >
                {t("inboxShowHidden")}
              </Button>
            )}
            <Button
              size="small"
              variant={selection.selectionMode ? "primary" : "secondary"}
              aria-pressed={selection.selectionMode}
              disabled={
                selection.pending ||
                (!selection.selectionMode && selectableRows.length === 0)
              }
              onClick={() => {
                if (selection.selectionMode) {
                  selection.exitSelectionMode();
                } else {
                  selection.enterSelectionMode();
                }
              }}
            >
              {selection.selectionMode
                ? t("inboxSelectDone")
                : t("inboxSelect")}
            </Button>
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

        {selection.actionError && (
          <Banner
            tone="error"
            compact
            className={styles.actionBanner}
            onDismiss={selection.dismissError}
            dismissLabel={t("inboxUndoDismiss")}
          >
            {selection.actionError}
          </Banner>
        )}

        {selection.undoState && (
          <Banner
            tone="info"
            compact
            className={styles.actionBanner}
            actions={
              <Button
                size="small"
                variant="secondary"
                disabled={selection.pending}
                onClick={() => void selection.runUndo()}
              >
                {t("inboxUndo")}
              </Button>
            }
            onDismiss={selection.dismissUndo}
            dismissLabel={t("inboxUndoDismiss")}
          >
            {selection.undoState.message}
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
            <h3>
              {t(viewFiltered ? "inboxFilteredEmptyTitle" : "inboxEmptyTitle")}
            </h3>
            <p>
              {viewFiltered
                ? t(
                    selectedLabels.length > 0
                      ? "inboxFilteredEmptyDescriptionLabels"
                      : "inboxFilteredEmptyDescription",
                  )
                : filterHost
                  ? t("multiHostInboxEmptyHost", {
                      host: filterHost.displayName,
                    })
                  : t("multiHostInboxEmptyDescription", {
                      count: sources.length,
                    })}
            </p>
          </div>
        ) : (
          <InboxTiers>
            {TIER_CONFIGS.map((config) => {
              const items = sections[config.key];
              const tierKeys = items
                .filter((item) => runtimeByHostId.has(item.hostId))
                .map((item) => item.key);
              return (
                <InboxTierSection
                  key={config.key}
                  config={config}
                  count={items.length}
                  sectionAttributes={{ "data-multi-host-section": config.key }}
                  headerAction={
                    selection.selectionMode && tierKeys.length > 0 ? (
                      <InboxTierSelectButton
                        tierKeys={tierKeys}
                        selectedKeys={selection.selectedKeys}
                        onToggleTier={selection.toggleTier}
                        disabled={selection.pending}
                      />
                    ) : undefined
                  }
                >
                  {items.map((item) => (
                    <MultiHostInboxSessionRow
                      key={item.key}
                      item={item}
                      config={config}
                      runtime={runtimeByHostId.get(item.hostId) ?? null}
                      sharedRelayUsername={sharedRelayUsernames.has(
                        item.relayUsername,
                      )}
                      isSelected={selection.selectedKeys.has(item.key)}
                      isSelectionMode={selection.selectionMode}
                      onSelect={selection.toggleItem}
                      onStartSelect={selection.enterSelectionWith}
                      sessionLabelsAvailable={labelHosts.has(item.hostId)}
                      knownLabels={knownLabels}
                    />
                  ))}
                </InboxTierSection>
              );
            })}
          </InboxTiers>
        )}
      </div>
      <BulkActionBar
        prioritizeMarkRead
        selectedCount={selection.selectedItems.length}
        onArchive={() => selection.applyAction("archive")}
        onUnarchive={async () => {}}
        onStar={() => selection.applyAction("star")}
        onUnstar={() => selection.applyAction("unstar")}
        onMarkRead={() => selection.applyAction("read")}
        onMarkUnread={() => selection.applyAction("unread")}
        onClearSelection={selection.exitSelectionMode}
        isPending={selection.pending}
        canArchive={selection.selectedItems.length > 0}
        canUnarchive={false}
        canStar={selection.selectedItems.some((item) => !item.isStarred)}
        canUnstar={selection.selectedItems.some((item) => item.isStarred)}
        canMarkRead={selection.selectedItems.some((item) => item.hasUnread)}
        canMarkUnread={selection.selectedItems.some((item) => !item.hasUnread)}
      />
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
