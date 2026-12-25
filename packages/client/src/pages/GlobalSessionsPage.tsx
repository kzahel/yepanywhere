import globalStyles from "./GlobalSessionsPage.module.css";
import pageStyles from "../layouts/PageLayout.module.css";
import {
  ALL_PROVIDERS,
  SESSION_CREATION_PROVENANCE_CAPABILITY,
  serverHasCapability,
  providerSupportsBoundedTurnSearch,
  type ProviderName,
} from "@yep-anywhere/shared";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import { createSessionApi } from "../api/sessionClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { BulkActionBar } from "../components/BulkActionBar";
import { FilterDropdown } from "../components/FilterDropdown";
import type { HostScopeDropdownProps } from "../components/HostScopeDropdown";
import { buttonClassName } from "../components/ui/Button";
import { PageHeader } from "../components/PageHeader";
import { SessionListItem } from "../components/SessionListItem";
import {
  SearchHeader,
  SearchFilters,
  SearchSelection,
  SearchHelp,
} from "../components/session-search/SearchControls";
import {
  SearchPreviews,
  SearchZoomPreview,
  SearchDiagnostics,
  type SearchPreviewTarget,
} from "../components/session-search/SearchPreviews";
import {
  durationMs,
  inTimeRange,
  matchesStatus,
  statuses,
  titleMatches,
  toggleStatus,
  type SearchField,
  type SearchStatus,
  type TimeBasis,
} from "../components/session-search/model";
import { useContentSearch } from "../components/session-search/useContentSearch";
import { SearchTitle } from "../components/session-search/SearchTitle";
import { SearchSessionMatches } from "../components/session-search/SearchSessionMatches";
import {
  searchNeedles,
  useSearchIntersection,
} from "../components/session-search/useSearchIntersection";
import styles from "../components/session-search/SessionSearch.module.css";
import { useGlobalSessionsFeed } from "../hooks/useGlobalSessionsFeed";
import { useMediaGalleryEnabled } from "../hooks/useMediaGalleryEnabled";
import { useProjectQueues } from "../hooks/useProjectQueues";
import { useListedProviderChildren } from "../hooks/useListedProviderChildren";
import { useProviders } from "../hooks/useProviders";
import { useCanUseBearerGrants } from "../hooks/useActingPrincipal";
import { usePublicShareStatus } from "../hooks/usePublicShareStatus";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useServerSettings } from "../hooks/useServerSettings";
import { useSessionRightPaneSetting } from "../hooks/useSessionRightPaneSetting";
import { useVersion } from "../hooks/useVersion";
import { Banner } from "../components/ui/Banner";
import { Button } from "../components/ui/Button";
import { Checkbox } from "../components/ui/Checkbox";
import { useModalBackGesture } from "../components/ui/Modal";
import { type TranslationFn, useI18n } from "../i18n";
import { MainContent, useNavigationLayout } from "../layouts";
import { setNewSessionPrefill } from "../lib/newSessionPrefill";
import { keepSearchParams } from "../lib/hostScopeNavigation";
import { preservedRelayRouteState } from "../lib/relayRouteHost";
import { groupProjectsForFilter } from "../lib/projectFilterOptions";

import { sessionCollectionRecordsToGlobalSessionItems } from "../lib/sessionCollectionRecords";
import {
  useClientSummarySourceKey,
  useDraftSessionIds,
  useProjectQueuedSessionIds,
  useSessionCollectionQueryRecords,
} from "../lib/clientSummaryStore";
import { getSessionDisplayTitle } from "../utils";

interface SearchHistoryControls {
  sourceKey: string;
  fields: SearchField[];
  basis: TimeBasis;
  young: string;
  old: string;
  limit: string;
  selected: string[];
  onlySelected?: boolean;
  intersection?: boolean;
}

const HOST_NEUTRAL_SEARCH_PARAMS = [
  "q",
  "provider",
  "created",
  "status",
  "age",
] as const;

/**
 * Search controls kept outside the URL that mean the same on every host,
 * carried in route state when the host selector moves the page. Selection,
 * project and machine filters name one host's records and stay behind.
 */
type HostNeutralSearchControls = Pick<
  SearchHistoryControls,
  "fields" | "basis" | "young" | "old" | "limit" | "intersection"
>;

const SEARCH_CONTROLS_STATE_KEY = "yaSessionSearchControls";

function readCarriedSearchControls(
  state: unknown,
): HostNeutralSearchControls | undefined {
  if (!state || typeof state !== "object") return undefined;
  const carried = (state as Record<string, unknown>)[SEARCH_CONTROLS_STATE_KEY];
  if (!carried || typeof carried !== "object") return undefined;
  const controls = carried as Partial<HostNeutralSearchControls>;
  return Array.isArray(controls.fields) &&
    typeof controls.basis === "string" &&
    typeof controls.young === "string" &&
    typeof controls.old === "string" &&
    typeof controls.limit === "string"
    ? {
        fields: controls.fields,
        basis: controls.basis,
        young: controls.young,
        old: controls.old,
        limit: controls.limit,
        intersection: controls.intersection !== false,
      }
    : undefined;
}

export function GlobalSessionsPage() {
  const sourceKey = useClientSummarySourceKey();
  return <SessionSearchPage key={sourceKey} />;
}

interface SessionFilters {
  /** Restricts to these sessions; undefined leaves selection out of it. */
  selection: ReadonlySet<string> | undefined;
  project: string;
  providers: ProviderName[];
  executors: string[];
  created: string[];
  statuses: SearchStatus[];
  basis: TimeBasis;
  bounds: { after?: number; before?: number };
}

/** Why the filters leave a session out; empty when they keep it. */
function exclusionReasons(
  session: GlobalSessionItem,
  {
    selection,
    project,
    providers,
    executors,
    created,
    statuses,
    basis,
    bounds,
  }: SessionFilters,
  t: TranslationFn,
): string[] {
  const reasons: string[] = [];
  if (selection && !selection.has(session.id))
    reasons.push(t("sessionSearchOutsideSelection"));
  if (project && session.projectId !== project)
    reasons.push(t("sessionSearchOutsideProject"));
  if (providers.length && !providers.includes(session.provider))
    reasons.push(t("sessionSearchOutsideProvider"));
  if (executors.length && !executors.includes(session.executor ?? "local"))
    reasons.push(t("sessionSearchOutsideExecutor"));
  if (
    created.length &&
    !created.includes(session.creationProvenance?.surface ?? "unspecified")
  )
    reasons.push(t("sessionSearchOutsideCreation"));
  for (const status of statuses) {
    if (!matchesStatus(session, status))
      reasons.push(
        t("sessionSearchOutsideStatus", {
          status: t(`sessionSearchStatus_${status}`),
        }),
      );
  }
  if (
    basis !== "turns" &&
    !inTimeRange(
      basis === "created" ? session.createdAt : session.updatedAt,
      bounds.after,
      bounds.before,
    )
  )
    reasons.push(t("sessionSearchOutsideTime"));
  return reasons;
}

/** Titles are searched in every session, turns only where a scan can reach. */
function searchedSessionCount(
  fields: SearchField[],
  sessions: number,
  scannable: number,
): number {
  if (fields.includes("title")) return sessions;
  return fields.length ? scannable : 0;
}

function applySessionStatus(
  api: ReturnType<typeof createSessionApi>,
  id: string,
  action: SearchStatus,
) {
  switch (action) {
    case "archived":
      return api.updateSessionMetadata(id, { archived: true });
    case "unarchived":
      return api.updateSessionMetadata(id, { archived: false });
    case "starred":
      return api.updateSessionMetadata(id, { starred: true });
    case "unstarred":
      return api.updateSessionMetadata(id, { starred: false });
    case "read":
      return api.markSessionSeen(id);
    case "unread":
      return api.markSessionUnread(id);
    default:
      throw new Error(`Unknown session status: ${action}`);
  }
}

/** The filters that read their choices from the loaded catalog. */
function CatalogFilters({
  sessions,
  projectGroups,
  executorNames,
  turnSearchProviders,
  project,
  providers,
  executors,
  created,
  onChange,
}: {
  sessions: GlobalSessionItem[];
  projectGroups: ReturnType<typeof groupProjectsForFilter>;
  executorNames: string[];
  turnSearchProviders: ReadonlySet<ProviderName>;
  project: string;
  providers: ProviderName[];
  executors: string[];
  /** Null when the server does not record where sessions were created. */
  created: string[] | null;
  onChange: (param: string, value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <FilterDropdown
        label={t("sessionSearchProjects")}
        className={styles.dropdownContainer}
        placeholder={t("sessionSearchProjects")}
        align="right"
        triggerSize="small"
        options={[
          // An explicit first row, so returning to every project is a
          // visible choice rather than a re-click on the current one.
          {
            value: "",
            label: t("globalSessionsFilterProjectPlaceholder"),
            clearSelection: true,
          },
          ...projectGroups.current.map((p) => ({
            value: p.id,
            label: p.name,
          })),
          ...projectGroups.older.map((p, index) => ({
            value: p.id,
            label: p.name,
            groupLabelBefore:
              index === 0 && projectGroups.current.length > 0
                ? t("globalSessionsFilterProjectOlder")
                : undefined,
          })),
        ]}
        selected={project ? [project] : []}
        onChange={(value) => onChange("project", value[0] ?? "")}
        multiSelect={false}
      />
      <FilterDropdown
        label={t("sessionSearchProviders")}
        className={styles.dropdownContainer}
        placeholder={t("sessionSearchProviders")}
        align="right"
        triggerSize="small"
        options={ALL_PROVIDERS.filter((p) =>
          sessions.some((s) => s.provider === p),
        ).map((p) => ({
          value: p,
          label: p,
          description: t(
            turnSearchProviders.has(p)
              ? "sessionSearchProviderBounded"
              : "sessionSearchProviderTitleOnly",
          ),
        }))}
        selected={providers}
        onChange={(value) => onChange("provider", value.join(","))}
      />
      {executorNames.length > 1 && (
        <FilterDropdown
          label={t("globalSessionsFilterExecutor")}
          placeholder={t("globalSessionsFilterMachinePlaceholder")}
          triggerSize="small"
          options={executorNames.map((value) => ({ value, label: value }))}
          selected={executors}
          onChange={(value) => onChange("executor", value.join(","))}
        />
      )}
      {created && (
        <FilterDropdown
          label={t("sessionSearchCreatedFrom")}
          placeholder={t("sessionSearchCreatedFromPlaceholder")}
          align="right"
          triggerSize="small"
          options={[
            { value: "web", label: t("sessionSearchCreatedWeb") },
            {
              value: "desktop",
              label: t("sessionSearchCreatedDesktop"),
            },
            { value: "api", label: t("sessionSearchCreatedApi") },
            {
              value: "unspecified",
              label: t("sessionSearchCreatedUnspecified"),
            },
          ]}
          selected={created}
          onChange={(value) => onChange("created", value.join(","))}
        />
      )}
    </>
  );
}

/** Starts a session in the filtered project, with the query as its prompt. */
function ProjectSessionCta({
  projectName,
  prompt,
  onStart,
}: {
  projectName: string;
  prompt: string;
  onStart: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className={`${globalStyles.globalSessionsProjectCta} ${styles.projectCta}`}
      data-global-sessions-project-cta
    >
      <div>
        <strong>
          {t("sidebarNewSession")}{" "}
          <code
            className={globalStyles.globalSessionsProjectCtaToken}
            data-global-sessions-project-cta__token
          >
            {projectName}
          </code>
        </strong>
        <span>
          {prompt
            ? t("globalSessionsProjectCtaPromptLabel")
            : t("globalSessionsProjectCtaHint")}{" "}
          <code
            className={globalStyles.globalSessionsProjectCtaToken}
            data-global-sessions-project-cta__token
          >
            {prompt || projectName}
          </code>
        </span>
      </div>
      <Button variant="primary" onClick={onStart}>
        {t("sidebarNewSession")}
      </Button>
    </div>
  );
}

/** What is wrong with the search as entered, failed in it, or came of it. */
function SearchNotices({
  invalidRange,
  invalidLimit,
  missingField,
  feed,
  scanError,
  actionError,
  empty,
}: {
  invalidRange: boolean;
  invalidLimit: boolean;
  missingField: boolean;
  feed: Pick<
    ReturnType<typeof useGlobalSessionsFeed>,
    "error" | "requestError"
  >;
  scanError: string | undefined;
  actionError: string | undefined;
  empty: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
      {invalidRange && (
        <Banner tone="error" role="none" compact>
          {t("sessionSearchInvalidRange")}
        </Banner>
      )}
      {missingField && (
        <p role="status" className={styles.progress}>
          {t("sessionSearchChooseField")}
        </p>
      )}
      {invalidLimit && (
        <Banner tone="error" role="none" compact>
          {t("sessionSearchInvalidLimit")}
        </Banner>
      )}
      {(feed.error || scanError || actionError) && (
        <Banner
          tone={
            feed.requestError || scanError || actionError ? "error" : "warning"
          }
        >
          {feed.error?.message ?? scanError ?? actionError}
        </Banner>
      )}
      {empty && !feed.error && !scanError && (
        <p className={styles.progress}>{t("globalSessionsNoResultsTitle")}</p>
      )}
    </>
  );
}

/** Checkboxes for changing the selection, including sessions not shown. */
function SelectionManager({
  sessions,
  selected,
  onSelect,
  hiddenReason,
}: {
  sessions: GlobalSessionItem[];
  selected: ReadonlySet<string>;
  onSelect: (id: string, checked: boolean) => void;
  /** Why a session is missing from the results; null when it is shown. */
  hiddenReason: (id: string) => string | null;
}) {
  const { t } = useI18n();
  return (
    <section className={styles.manager} aria-label={t("sessionSearchManage")}>
      <strong>{t("sessionSearchManage")}</strong>
      {sessions.map((session) => {
        const reason = hiddenReason(session.id);
        return (
          <Checkbox
            key={session.id}
            className={styles.managerChoice}
            checked={selected.has(session.id)}
            onCheckedChange={(checked) => onSelect(session.id, checked)}
            label={
              <>
                {getSessionDisplayTitle(session)}{" "}
                <small>· {session.provider}</small>{" "}
                {reason !== null && <small>{reason}</small>}
              </>
            }
          />
        );
      })}
    </section>
  );
}

function SessionSearchPage() {
  const { t } = useI18n();
  const runtime = useCurrentSourceRuntime();
  const api = useMemo(
    () => createSessionApi(runtime.transport.fetch.bind(runtime.transport)),
    [runtime],
  );
  const { isWideScreen, setRightPaneExpanded } = useNavigationLayout();
  const { sessionRightPaneEnabled } = useSessionRightPaneSetting();
  const [detailHost, setDetailHost] = useState<HTMLDivElement | null>(null);
  const basePath = useRemoteBasePath();
  const navigate = useNavigate();
  const sourceKey = useClientSummarySourceKey();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [remembered] = useState<Partial<SearchHistoryControls> | undefined>(
    () => {
      const state = window.history.state?.yaSessionSearch as
        | SearchHistoryControls
        | undefined;
      return state?.sourceKey === sourceKey
        ? state
        : readCarriedSearchControls(location.state);
    },
  );
  const { settings } = useServerSettings();
  const { version } = useVersion();
  const mediaGalleryEnabled = useMediaGalleryEnabled();
  const { providers: providerInfo } = useProviders();
  const turnSearchProviders = useMemo(
    () =>
      new Set(
        ALL_PROVIDERS.filter((name) =>
          providerSupportsBoundedTurnSearch(
            name,
            providerInfo.find((provider) => provider.name === name)
              ?.supportsBoundedTurnSearch,
          ),
        ),
      ),
    [providerInfo],
  );
  const creationProvenanceAvailable = serverHasCapability(
    version,
    SESSION_CREATION_PROVENANCE_CAPABILITY,
  );
  const publicShareManagementAvailable = useCanUseBearerGrants();
  const { status: publicShareStatus } = usePublicShareStatus({
    poll: settings?.publicSharesEnabled ?? false,
  });
  const listedChildren = useListedProviderChildren();
  const query = params.get("q") ?? "";
  const [intersection, setIntersection] = useState(
    remembered?.intersection ?? true,
  );
  const needles = useMemo(
    () => searchNeedles(query, intersection),
    [query, intersection],
  );
  const firstNeedle = needles[0] ?? "";
  const project = params.get("project") ?? "";
  const providerParam = params.get("provider") ?? "";
  const executorParam = params.get("executor") ?? "";
  const createdParam = params.get("created") ?? "";
  const statusParam = params.get("status") ?? "unarchived";
  const providers = useMemo(
    () =>
      providerParam
        .split(",")
        .filter((p): p is ProviderName =>
          ALL_PROVIDERS.includes(p as ProviderName),
        ),
    [providerParam],
  );
  const executors = useMemo(
    () => executorParam.split(",").filter(Boolean),
    [executorParam],
  );
  const created = useMemo(
    () =>
      createdParam
        .split(",")
        .filter((value) =>
          ["web", "desktop", "api", "unspecified"].includes(value),
        ),
    [createdParam],
  );
  const filters = useMemo(
    () =>
      statusParam
        .split(",")
        .filter((s): s is SearchStatus =>
          (statuses as readonly string[]).includes(s),
        ),
    [statusParam],
  );
  const [fields, setFields] = useState<SearchField[]>(
    remembered?.fields ?? ["title"],
  );
  const [basis, setBasis] = useState<TimeBasis>(
    remembered?.basis ?? "activity",
  );
  const [young, setYoung] = useState(
    remembered?.young ?? params.get("age") ?? "",
  );
  const [old, setOld] = useState(remembered?.old ?? "");
  const [limit, setLimit] = useState(remembered?.limit ?? "");
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(remembered?.selected),
  );
  const [onlySelected, setOnlySelected] = useState(
    remembered?.onlySelected ?? false,
  );
  // An empty selection cannot restrict anything, so the toggle waits for one.
  const withinSelection = onlySelected && selected.size > 0;
  useLayoutEffect(() => {
    if (window.history.state?.key !== location.key) return;
    const controls: SearchHistoryControls = {
      sourceKey,
      fields,
      basis,
      young,
      old,
      limit,
      selected: [...selected],
      onlySelected,
      intersection,
    };
    window.history.replaceState(
      { ...window.history.state, yaSessionSearch: controls },
      "",
    );
  }, [
    location.key,
    sourceKey,
    fields,
    basis,
    young,
    old,
    limit,
    selected,
    onlySelected,
    intersection,
  ]);
  const [manage, setManage] = useState(false);
  const [zoomed, setZoomed] = useState<SearchPreviewTarget>();
  const [expanded, setExpanded] = useState<SearchPreviewTarget["session"]>();
  const paneOpen = sessionRightPaneEnabled && !!(zoomed || expanded);
  // One history owner survives switching between the match list and a turn.
  useModalBackGesture(() => {
    setZoomed(undefined);
    setExpanded(undefined);
  }, paneOpen);
  useEffect(() => {
    setRightPaneExpanded?.(paneOpen);
    return () => setRightPaneExpanded?.(false);
  }, [paneOpen, setRightPaneExpanded]);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const changeParam = useCallback(
    (key: string, value: string) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (value || key === "status") next.set(key, value);
          else next.delete(key);
          return next;
        },
        // Back and Forward keep the saved host this entry named.
        { replace: true, state: preservedRelayRouteState(location.state) },
      ),
    [location.state, setParams],
  );
  const onQuery = useCallback(
    (value: string) => changeParam("q", value),
    [changeParam],
  );

  // Keep the catalog independent of filters so hidden selections remain actionable.
  const feed = useGlobalSessionsFeed({
    includeArchived: true,
    includeStats: true,
    limit: 500,
  });
  const records = useSessionCollectionQueryRecords(feed.query);
  const sessions = useMemo(
    () => sessionCollectionRecordsToGlobalSessionItems(records),
    [records],
  );
  const projectGroups = useMemo(
    () => groupProjectsForFilter(feed.projects, sessions, Date.now()),
    [feed.projects, sessions],
  );
  useEffect(() => {
    if (feed.hasMore && !feed.loading && !feed.requestError)
      void feed.loadMore();
  }, [feed.hasMore, feed.loading, feed.requestError, feed.loadMore]);
  const min = durationMs(young, 0),
    max = durationMs(old, Infinity);
  const invalidRange = !Number.isFinite(min) || Number.isNaN(max) || min > max;
  const invalidLimit = limit !== "" && !/^[1-9]\d*$/.test(limit);
  const bounds = useMemo(() => {
    const now = Date.now();
    return {
      after: Number.isFinite(max) ? now - max : undefined,
      before: min > 0 ? now - min : undefined,
    };
  }, [min, max]);
  const exclusions = useMemo(
    () =>
      new Map(
        sessions.map((s) => [
          s.id,
          exclusionReasons(
            s,
            {
              selection: withinSelection ? selected : undefined,
              project,
              providers,
              executors,
              created: creationProvenanceAvailable ? created : [],
              statuses: filters,
              basis,
              bounds,
            },
            t,
          ),
        ]),
      ),
    [
      sessions,
      withinSelection,
      selected,
      project,
      providers,
      executors,
      created,
      creationProvenanceAvailable,
      filters,
      basis,
      bounds,
      t,
    ],
  );
  const candidates = useMemo(
    () => sessions.filter((s) => !exclusions.get(s.id)?.length),
    [sessions, exclusions],
  );
  const [viewportRows, setViewportRows] = useState(Infinity);
  const [helpInline, setHelpInline] = useState(false);
  const contentCandidates = useMemo(
    () =>
      candidates
        .filter((session) => turnSearchProviders.has(session.provider))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [candidates, turnSearchProviders],
  );
  const resultList = useRef<HTMLUListElement>(null);
  const acquisition = useContentSearch(
    contentCandidates,
    firstNeedle,
    fields,
    !invalidRange,
    basis === "turns" ? bounds.after : undefined,
    basis === "turns" ? bounds.before : undefined,
    viewportRows,
  );
  const filtered = useSearchIntersection(acquisition.matches, needles);
  const partial = useMemo(() => {
    if (!filtered.incomplete?.size) return acquisition.partial;
    const reasons = new Map(acquisition.partial);
    for (const id of filtered.incomplete)
      reasons.set(id, t("sessionSearchIntersectionIncomplete"));
    return reasons;
  }, [acquisition.partial, filtered.incomplete, t]);
  const scan = {
    ...acquisition,
    partial,
    matches: filtered.matches,
    running: acquisition.running || filtered.filtering,
  };
  const discoveryOrder = useRef(new Map<string, number>());
  const orderedNeedle = useRef(query);
  const results = useMemo(() => {
    // Rank is first sighting under the current needle: rows stay put while a
    // scan streams in, and a new needle starts ranking again from catalog
    // order instead of replaying where each session happened to appear first
    // under some earlier search.
    if (orderedNeedle.current !== query) {
      orderedNeedle.current = query;
      discoveryOrder.current = new Map();
    }
    const found = invalidRange
      ? []
      : candidates.flatMap((session) => {
          const turns = scan.matches.get(session.id) ?? [];
          const titles = fields.includes("title")
            ? titleMatches(
                session,
                firstNeedle,
                basis === "turns" ? bounds.after : undefined,
                basis === "turns" ? bounds.before : undefined,
                needles.slice(1),
              )
            : [];
          const matches = [...titles, ...turns];
          return !query.trim() || matches.length ? [{ session, matches }] : [];
        });
    for (const result of found)
      if (!discoveryOrder.current.has(result.session.id))
        discoveryOrder.current.set(
          result.session.id,
          discoveryOrder.current.size,
        );
    return found.sort(
      (a, b) =>
        discoveryOrder.current.get(a.session.id)! -
        discoveryOrder.current.get(b.session.id)!,
    );
  }, [
    invalidRange,
    candidates,
    scan.matches,
    fields,
    query,
    firstNeedle,
    needles,
    basis,
    bounds,
  ]);
  const shownIds = useMemo(
    () => new Set(results.map(({ session }) => session.id)),
    [results],
  );
  const drafts = useDraftSessionIds();
  const projectIds = useMemo(
    () => [...new Set(results.map(({ session }) => session.projectId))],
    [results],
  );

  useProjectQueues(projectIds);
  const queuedIds = useProjectQueuedSessionIds(projectIds);
  const queues = queuedIds;

  const select = useCallback(
    (id: string, checked: boolean) =>
      setSelected((previous) => {
        const next = new Set(previous);
        if (checked) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const selectedSessions = useMemo(
    () => sessions.filter((session) => selected.has(session.id)),
    [sessions, selected],
  );
  const apply = async (action: SearchStatus) => {
    if (pending || !selected.size) return;
    setPending(true);
    setActionError(undefined);
    try {
      const ids = [...selected];
      for (let offset = 0; offset < ids.length; offset += 8) {
        await Promise.all(
          ids
            .slice(offset, offset + 8)
            .map((id) => applySessionStatus(api, id, action)),
        );
      }
      setSelected(new Set());
      await feed.refetch();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  };
  // Another host keeps the search and generic filters, never this host's
  // project or executor ids or its selected sessions.
  const hostScope: HostScopeDropdownProps = {
    pathFor: (hostBasePath) =>
      `${hostBasePath}/sessions${keepSearchParams(params, HOST_NEUTRAL_SEARCH_PARAMS)}`,
    stateFor: () => ({
      [SEARCH_CONTROLS_STATE_KEY]: {
        fields,
        basis,
        young,
        old,
        limit,
        intersection,
      } satisfies HostNeutralSearchControls,
    }),
  };
  const activeProject = feed.projects.find((p) => p.id === project);
  const startSession = () => {
    if (!project) return;
    if (query.trim()) setNewSessionPrefill(sourceKey, query.trim());
    void navigate(
      `${basePath}/new-session?projectId=${encodeURIComponent(project)}`,
    );
  };
  const progress = scan.running || feed.loading || feed.hasMore;
  const limitNumber = !limit || invalidLimit ? Infinity : Number(limit);
  const layoutKey = query;
  const [compactedSearch, setCompactedSearch] = useState<string>();
  const hasTurnFields = fields.some((field) => field !== "title");
  const updateFields = useCallback(
    (next: SearchField[]) => {
      setFields(next);
      if (!scan.running && scan.scanned > 0) setCompactedSearch(query);
    },
    [scan.running, scan.scanned, query],
  );
  const streamingLayout =
    hasTurnFields && !!query.trim() && compactedSearch !== layoutKey;
  const limitAnchor = useRef<{ element: HTMLElement; top: number } | undefined>(
    undefined,
  );
  const adjustLimit = (delta: number, shown: number, element: HTMLElement) => {
    limitAnchor.current = { element, top: element.getBoundingClientRect().top };
    setLimit(
      String(
        Math.max(
          1,
          (Number.isFinite(limitNumber) ? limitNumber : shown) + delta,
        ),
      ),
    );
    setCompactedSearch(layoutKey);
  };
  useLayoutEffect(() => {
    const anchor = limitAnchor.current;
    limitAnchor.current = undefined;
    const scroller = anchor?.element.closest("[data-page-scroll-container]");
    if (anchor && scroller)
      scroller.scrollTop +=
        anchor.element.getBoundingClientRect().top - anchor.top;
  });
  useEffect(
    () =>
      setCompactedSearch((previous) =>
        previous === layoutKey ? undefined : previous,
      ),
    [layoutKey],
  );
  // Expansion out of the initial streaming shape waits for the scan to finish
  // and for input to go quiet. Completion is re-checked when the quiet period
  // elapses rather than gating entry to this effect: a needle refinement
  // starts a scan, so gating on `scan.running` meant the effect bailed at the
  // moment the needle changed, and the run that would have armed the timer
  // afterwards never arrived. The rows then stayed clamped to one preview per
  // role for good, however long the reader waited (fixed 2026-09-17; the
  // "refines cached turns" browser checks cover it).
  //
  // The quiet period is also measured from completion, not from whenever the
  // timer last happened to be armed. `scan.running` is a dependency again —
  // without the early return that caused the clamp — so a scan finishing
  // rearms a full 500ms. Otherwise a timer armed mid-scan could come due a few
  // milliseconds after the last match arrived and reflow the row in the same
  // breath, which is exactly the "completion alone does not immediately
  // reflow" case the reserved streaming height exists to cover (fixed
  // 2026-09-18; the "reserves arriving matches" browser checks cover it).
  const scanRunning = useRef(scan.running);
  scanRunning.current = scan.running;
  useEffect(() => {
    scanRunning.current = scan.running;
    if (!hasTurnFields || compactedSearch === layoutKey) return;
    let timer: ReturnType<typeof setTimeout>;
    const settle = () => {
      // Still acquiring: wait out another quiet period instead of expanding
      // mid-scan, which is what the streaming shape exists to avoid.
      if (scanRunning.current) {
        idle();
        return;
      }
      startTransition(() => setCompactedSearch(layoutKey));
    };
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(settle, 500);
    };
    idle();
    window.addEventListener("pointermove", idle);
    window.addEventListener("keydown", idle);
    window.addEventListener("wheel", idle);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", idle);
      window.removeEventListener("keydown", idle);
      window.removeEventListener("wheel", idle);
    };
  }, [scan.running, layoutKey, compactedSearch, hasTurnFields]);
  const [renderWindow, setRenderWindow] = useState({ query, count: 40 });
  const renderedCount = renderWindow.query === query ? renderWindow.count : 40;
  const more = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!results.length) return;
    const list = resultList.current;
    const row = list?.firstElementChild;
    const main = list?.closest("main");
    if (!list || !row || !main || !streamingLayout) return;
    const measure = () => {
      const height =
        row.getBoundingClientRect().height +
        Number.parseFloat(getComputedStyle(list).rowGap);
      const space =
        main.getBoundingClientRect().bottom - list.getBoundingClientRect().top;
      if (height > 0) setViewportRows(Math.max(1, Math.ceil(space / height)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(main);
    return () => observer.disconnect();
  }, [streamingLayout, results.length]);
  const showMore = useCallback(
    () =>
      startTransition(() =>
        setRenderWindow((previous) => ({
          query,
          count: (previous.query === query ? previous.count : 40) + 40,
        })),
      ),
    [query],
  );
  useEffect(() => {
    if (results.length <= renderedCount) return;
    const element = more.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) showMore();
      },
      { root: element.closest("main"), rootMargin: "200px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [showMore, renderedCount, results.length]);
  const searchStatus = () => {
    if (scan.running)
      return t("sessionSearchProgress", {
        count: scan.scanned,
        total: contentCandidates.length,
      });
    if (scan.limited) return t("sessionSearchCapped", { count: scan.limited });
    return feed.loading || feed.hasMore
      ? t("sessionSearchLoadingCatalog")
      : t("sessionSearchWatching");
  };
  const hiddenReason = (id: string): string | null => {
    if (shownIds.has(id)) return null;
    const excluded = exclusions.get(id)?.join("; ");
    if (excluded) return excluded;
    if (invalidRange) return t("sessionSearchInvalidRange");
    if (!fields.length) return t("sessionSearchChooseField");
    return (
      scan.partial.get(id) ??
      scan.error ??
      t(scan.running ? "sessionSearchNotFoundYet" : "sessionSearchNoTextMatch")
    );
  };
  return (
    <MainContent
      isWideScreen={isWideScreen}
      innerClassName={paneOpen ? styles.withDetail : undefined}
    >
      <PageHeader
        title={t("globalSessionsTitle")}
        hostScope={hostScope}
        actions={
          project && mediaGalleryEnabled ? (
            <Link
              className={buttonClassName({ size: "small" })}
              to={`${basePath}/projects/${encodeURIComponent(project)}/media`}
            >
              {t("mediaGalleryTitle")}
            </Link>
          ) : undefined
        }
        titleElement={
          <SearchHeader
            query={query}
            onQuery={onQuery}
            intersection={intersection}
            onIntersection={setIntersection}
            fields={fields}
            onFields={updateFields}
            sessionCount={searchedSessionCount(
              fields,
              candidates.length,
              contentCandidates.length,
            )}
            scanning={scan.running}
            acquiring={scan.acquiring || feed.loading || feed.hasMore}
            status={searchStatus()}
          />
        }
      />
      <main
        className={pageStyles.pageScrollContainer}
        data-page-scroll-container
      >
        <div
          className={`${styles.content} ${selected.size ? styles.withBulkBar : ""}`}
        >
          <SearchFilters
            basis={basis}
            onBasis={setBasis}
            young={young}
            old={old}
            onYoung={setYoung}
            onOld={setOld}
            limit={limit}
            onLimit={setLimit}
            showLimit={fields.some((field) => field !== "title")}
          >
            <CatalogFilters
              sessions={sessions}
              projectGroups={projectGroups}
              executorNames={Object.keys(feed.stats.executorCounts)}
              turnSearchProviders={turnSearchProviders}
              project={project}
              providers={providers}
              executors={executors}
              created={creationProvenanceAvailable ? created : null}
              onChange={changeParam}
            />
          </SearchFilters>
          <SearchSelection
            helpInline={helpInline}
            onHelpInline={setHelpInline}
            count={selected.size}
            shown={results.length}
            allShownSelected={results.every(({ session }) =>
              selected.has(session.id),
            )}
            filters={filters}
            onToggle={(status) =>
              changeParam("status", toggleStatus(filters, status).join(","))
            }
            onSelectShown={() =>
              setSelected((previous) => new Set([...previous, ...shownIds]))
            }
            onClear={() => setSelected(new Set())}
            onlySelected={onlySelected}
            onOnlySelected={setOnlySelected}
            onManage={() => setManage((value) => !value)}
            pending={pending}
          />
          {activeProject && (
            <ProjectSessionCta
              projectName={activeProject.name}
              prompt={query.trim()}
              onStart={startSession}
            />
          )}
          <SearchNotices
            invalidRange={invalidRange}
            invalidLimit={invalidLimit}
            missingField={!fields.length && !!query.trim()}
            feed={feed}
            scanError={scan.error}
            actionError={actionError}
            empty={!progress && !results.length}
          />
          <ul ref={resultList} className={styles.results}>
            {results.slice(0, renderedCount).map(({ session, matches }) => (
              <SessionListItem
                key={session.id}
                sessionId={session.id}
                nativeSessionId={session.nativeSessionId}
                nativeSessionFamily={session.nativeSessionFamily}
                projectId={session.projectId}
                title={getSessionDisplayTitle(session)}
                titleContent={
                  <SearchTitle
                    text={
                      matches.find((match) => match.role === "title")
                        ?.fullText ?? getSessionDisplayTitle(session)
                    }
                    query={fields.includes("title") ? firstNeedle : ""}
                  />
                }
                fullTitle={session.fullTitle ?? getSessionDisplayTitle(session)}
                initialPrompt={session.initialPrompt}
                hasCustomTitle={!!session.customTitle}
                lastAgentText={session.lastAgentText}
                updatedAt={session.updatedAt}
                createdAt={session.createdAt}
                hasUnread={session.hasUnread}
                activity={session.activity}
                pendingInputType={session.pendingInputType}
                status={session.ownership}
                provider={session.provider}
                model={session.model}
                parentSessionId={session.parentSessionId}
                parentSessionKind={session.parentSessionKind}
                {...listedChildren(session)}
                executor={session.executor}
                isStarred={session.isStarred}
                isArchived={session.isArchived}
                mode="card"
                showContextUsage={false}
                isSelected={selected.has(session.id)}
                onSelect={select}
                showProjectName={!project}
                projectName={session.projectName}
                basePath={basePath}
                messageCount={session.messageCount}
                hasDraft={drafts.has(session.id)}
                hasProjectQueue={queues.has(session.id)}
                publicShareCreationReady={publicShareStatus?.canCreate ?? false}
                publicShareManagementAvailable={publicShareManagementAvailable}
                openMessageId={matches.find((m) => m.role !== "title")?.id}
                searchPreviews={
                  <SearchPreviews
                    onExpand={() => setExpanded(session)}
                    limit={limitNumber}
                    onAdjustLimit={adjustLimit}
                    session={session}
                    matches={matches}
                    streamingRows={
                      streamingLayout &&
                      turnSearchProviders.has(session.provider)
                        ? Math.min(
                            Number.isFinite(limitNumber) ? limitNumber : 1,
                            fields.filter((field) => field !== "title").length,
                          )
                        : 0
                    }
                    query={firstNeedle}
                    basePath={basePath}
                    onZoom={setZoomed}
                  />
                }
              />
            ))}
          </ul>
          {results.length > renderedCount && (
            <Button ref={more} onClick={showMore}>
              {t("sessionSearchMore")}
            </Button>
          )}
          {!helpInline && <SearchHelp />}
          <div className={styles.footer}>
            {manage && (
              <SelectionManager
                sessions={sessions.filter(
                  (session) =>
                    // A selected session is always listed, whatever its
                    // provider: this list is the only place a selection made
                    // on a title-search row can be removed.
                    selected.has(session.id) ||
                    turnSearchProviders.has(session.provider),
                )}
                selected={selected}
                onSelect={select}
                hiddenReason={hiddenReason}
              />
            )}
            <SearchDiagnostics
              sessions={sessions}
              partial={scan.partial}
              diagnostics={scan.diagnostics}
              basePath={basePath}
            />
          </div>
        </div>
        <BulkActionBar
          selectedCount={selected.size}
          onArchive={() => apply("archived")}
          onUnarchive={() => apply("unarchived")}
          onStar={() => apply("starred")}
          onUnstar={() => apply("unstarred")}
          onMarkRead={() => apply("read")}
          onMarkUnread={() => apply("unread")}
          onClearSelection={() => setSelected(new Set())}
          isPending={pending}
          canArchive={selectedSessions.some((s) => !s.isArchived)}
          canUnarchive={selectedSessions.some((s) => s.isArchived)}
          canStar={selectedSessions.some((s) => !s.isStarred)}
          canUnstar={selectedSessions.some((s) => s.isStarred)}
          canMarkRead={selectedSessions.some((s) => s.hasUnread)}
          canMarkUnread={selectedSessions.some((s) => !s.hasUnread)}
        />
      </main>
      {paneOpen && <div ref={setDetailHost} className={styles.detailHost} />}
      {expanded && !(paneOpen && zoomed) && (!paneOpen || detailHost) && (
        <SearchSessionMatches
          session={
            sessions.find((session) => session.id === expanded.id) ?? expanded
          }
          matches={
            results.find(({ session }) => session.id === expanded.id)
              ?.matches ?? []
          }
          query={firstNeedle}
          running={scan.running}
          limited={scan.limitedSessions.has(expanded.id)}
          partial={scan.partial}
          diagnostics={scan.diagnostics}
          basePath={basePath}
          onZoom={setZoomed}
          paneTarget={paneOpen ? detailHost : undefined}
          onClose={() => setExpanded(undefined)}
        />
      )}
      {zoomed && (!paneOpen || detailHost) && (
        <SearchZoomPreview
          target={zoomed}
          paneTarget={paneOpen ? detailHost : undefined}
          query={firstNeedle}
          basePath={basePath}
          onClose={() => setZoomed(undefined)}
        />
      )}
    </MainContent>
  );
}
