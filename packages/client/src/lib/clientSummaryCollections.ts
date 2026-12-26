import type { SessionClearloopBadge } from "@yep-anywhere/shared";
import type {
  AgentActivity,
  PendingInputType,
  ProjectQueueDispatchState,
  ProjectQueueItemSummary,
  ProjectQueueListResponse,
  ProjectQueueProjectStatus,
  ProjectQueueRecoveredSessionQueueSummary,
  ProjectQueueResponse,
  ProviderChildSessionSummary,
  ProviderName,
  RetainedSessionCollectionState,
  RetainedProjectCollectionState,
  ProviderRuntimeStatus,
  SessionInboxVisibility,
} from "@yep-anywhere/shared";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import type { InboxItem, InboxResponse } from "../api/inbox";
import type { Project, SessionStatus } from "../types";
import {
  acceptInboxLineage,
  inboxSessionsSettledBy,
  type InboxLineage,
} from "./inboxLineage";
import { INBOX_TIERS, type InboxTier } from "./inboxTiers";

export type SessionCollectionObservationKind =
  | "full-snapshot"
  | "partial-snapshot"
  | "partial-event";

export type SessionCollectionObservationSource =
  | "global-sessions"
  | "inbox"
  | "session-metadata"
  | "session-created"
  | "session-updated"
  | "metadata-changed"
  | "process-state"
  | "session-status"
  | "session-seen";

export interface SessionCollectionRecord {
  nonHumanUserTurn?: GlobalSessionItem["nonHumanUserTurn"];
  id: string;
  nativeSessionId?: string;
  nativeSessionFamily?: string;
  title?: string | null;
  fullTitle?: string | null;
  createdAt?: string;
  updatedAt?: string;
  messageCount?: number;
  provider?: ProviderName;
  model?: string;
  projectId?: string;
  projectName?: string;
  ownership?: SessionStatus;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  activityInferredFromInboxTier?: boolean;
  hasUnread?: boolean;
  /**
   * `null` is an observed clear, kept so an older observation cannot restore
   * the title; absent means never observed.
   */
  customTitle?: string | null;
  isArchived?: boolean;
  isStarred?: boolean;
  sidebarCategory?: string;
  projectBossRole?: "boss" | "member";
  createdByUser?: string;
  apiClient?: string;
  autoResumeDisabled?: boolean;
  activeStartedAt?: number;
  parentSessionId?: string;
  parentSessionKind?: "btw-aside";
  forkedFromSessionId?: string;
  /** Immutable creator relationship; a row omitting it never clears it. */
  createdBySessionId?: string;
  createdByPeer?: InboxItem["createdByPeer"];
  creationProvenance?: GlobalSessionItem["creationProvenance"];
  /**
   * Normalized session labels. `[]` is an observed clear and absent means
   * never observed; rows read them through `presentSessionLabelFields`.
   */
  labels?: string[];
  /** Inbox tier visibility; `"default"` is an observed clear. */
  inboxVisibility?: SessionInboxVisibility;
  /** Iterations a running `/clearloop` still has to do; absent when none runs. */
  clearloop?: SessionClearloopBadge;
  initialPrompt?: string;
  executor?: string;
  lastAgentText?: string;
  /** When someone last wrote into this session; the sidebar orders by it. */
  lastHumanTurnAt?: string;
  asyncQuestions?: GlobalSessionItem["asyncQuestions"];
  providerChildren?: ProviderChildSessionSummary[];
  observedAt: number;
  snapshotObservedAt?: number;
  contentObservedAt?: number;
  /** Apart from content: most content events carry no children. */
  providerChildrenObservedAt?: number;
  metadataObservedAt?: number;
  projectObservedAt?: number;
  lifecycleObservedAt?: number;
  unreadObservedAt?: number;
  eventCreatedAt?: number;
}

/**
 * Whether a session belongs to a named sidebar section (bosses and the
 * sessions put under them, category, API client or limited user), the membership of the server's categorized feed.
 */
export function isNamedSidebarRecord(record: {
  projectBossRole?: "boss" | "member";
  sidebarCategory?: string;
  apiClient?: string;
  createdByUser?: string;
}): boolean {
  return Boolean(
    record.projectBossRole ||
      record.sidebarCategory ||
      record.apiClient ||
      record.createdByUser,
  );
}

export interface SessionCollectionQueryDescriptor {
  scope: "global-sessions";
  projectId?: string | null;
  searchQuery?: string;
  limit?: number;
  includeArchived?: boolean;
  starred?: boolean;
  /** Only sessions filed under a sidebar category. */
  categorized?: boolean;
}

export interface SessionCollectionQueryState {
  catalog?: RetainedSessionCollectionState;
  key: string;
  descriptor: SessionCollectionQueryDescriptor;
  ids: string[];
  hasMore: boolean;
  requestStartedAt: number;
  fetchedAt: number;
}

export interface ProjectCollectionRecord extends Project {
  observedAt: number;
  snapshotObservedAt?: number;
}

interface ProjectCollectionQueryState {
  catalog?: RetainedProjectCollectionState;
  key: string;
  ids: string[];
  requestStartedAt: number;
  fetchedAt: number;
}

interface ProjectCollectionState {
  entities: ReadonlyMap<string, ProjectCollectionRecord>;
  queries: ReadonlyMap<string, ProjectCollectionQueryState>;
}

export interface ProjectQueueCollectionRecord {
  projectId: string;
  items: readonly ProjectQueueItemSummary[];
  observedAt: number;
  snapshotObservedAt?: number;
}

export interface ProjectQueueProjectStatusRecord {
  projectId: string;
  status: ProjectQueueProjectStatus;
  observedAt: number;
}

interface ProjectQueueCollectionState {
  byProject: ReadonlyMap<string, ProjectQueueCollectionRecord>;
  globalItems: readonly ProjectQueueItemSummary[];
  globalItemsObservedAt?: number;
  dispatchState: ProjectQueueDispatchState;
  dispatchStateObservedAt?: number;
  recoveredSessionQueues: readonly ProjectQueueRecoveredSessionQueueSummary[];
  recoveredSessionQueuesObservedAt?: number;
  projectStatusesByProject: ReadonlyMap<
    string,
    ProjectQueueProjectStatusRecord
  >;
}

export interface ProjectQueueCountSource {
  id: string;
  projectQueueCount?: number;
  snapshotObservedAt?: number;
}

export type InboxRowDetails = Pick<
  InboxItem,
  "providerPhase" | "modelConfig" | "providerRuntimeStatus"
>;

export function inboxRowDetails(item: InboxItem): InboxRowDetails {
  return {
    providerPhase: item.providerPhase,
    modelConfig: item.modelConfig,
    providerRuntimeStatus: item.providerRuntimeStatus,
  };
}

export interface InboxCollectionState {
  catalog?: RetainedSessionCollectionState;
  tiers: Record<InboxTier, readonly string[]>;
  /**
   * Per-request live state from the latest complete inbox snapshot, kept
   * apart from session records so other collections cannot clear or freeze
   * it.
   */
  rowDetails?: ReadonlyMap<string, InboxRowDetails>;
  /** Creation lineage from accepted snapshots; its ids resolve on read. */
  lineage?: InboxLineage;
  requestStartedAt?: number;
  fetchedAt?: number;
}

/** A record's label fields as rows present them: absent when cleared. */
export function presentSessionLabelFields(
  record: Pick<SessionCollectionRecord, "labels" | "inboxVisibility">,
): Pick<SessionCollectionRecord, "labels" | "inboxVisibility"> {
  return {
    labels: record.labels?.length ? record.labels : undefined,
    inboxVisibility:
      record.inboxVisibility === "default" ? undefined : record.inboxVisibility,
  };
}

/** Which Inbox membership a snapshot reports or a view reads. */
export type InboxSnapshotView = "default" | "includeHidden";

const EMPTY_INBOX_COLLECTION: InboxCollectionState = {
  tiers: {
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  },
};

/** The membership a snapshot for `view` replaces. */
export function inboxCollectionSlice(
  state: ClientSummaryState,
  view: InboxSnapshotView,
): InboxCollectionState {
  return view === "includeHidden"
    ? (state.hiddenInbox ?? EMPTY_INBOX_COLLECTION)
    : state.inbox;
}

/**
 * The membership a view shows. Until its first hidden snapshot lands, Show
 * hidden shows the default rows it is a superset of.
 */
export function inboxCollectionForView(
  state: ClientSummaryState,
  view: InboxSnapshotView,
): InboxCollectionState {
  return view === "includeHidden"
    ? (state.hiddenInbox ?? state.inbox)
    : state.inbox;
}

/** `inbox` with remapped tier ids resolved; a session keeps its first tier. */
export function remapInboxCollection(
  state: ClientSummaryState,
  inbox: InboxCollectionState,
): InboxCollectionState {
  const seen = new Set<string>();
  const remapped = {} as Record<InboxTier, string[]>;
  for (const tier of INBOX_TIERS) {
    remapped[tier] = [];
    for (const sessionId of inbox.tiers[tier]) {
      const resolved = resolveSessionCollectionId(state, sessionId);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      remapped[tier].push(resolved);
    }
  }
  return { ...inbox, tiers: remapped };
}

export interface InboxCounts {
  needsAttention: number;
  active: number;
  total: number;
}

/** Accept proved rows from an incomplete read without treating omissions as deletion. */
export function acceptInboxRows(
  state: ClientSummaryState,
  previous: InboxCollectionState,
  incomingTiers: InboxCollectionState["tiers"],
  incomingDetails: InboxCollectionState["rowDetails"],
  snapshot: InboxCollectionSnapshot,
): Pick<InboxCollectionState, "tiers" | "rowDetails" | "lineage"> {
  const incoming = { tiers: incomingTiers, rowDetails: incomingDetails };
  const resolveId = (id: string) => resolveSessionCollectionId(state, id);
  const lineageBeside = (tiers: InboxCollectionState["tiers"]) =>
    acceptInboxLineage(previous.lineage, snapshot, {
      tiers,
      resolveId,
      creatorOf: (id) => state.sessions.entities.get(id)?.createdBySessionId,
    });
  if (snapshot.catalog?.complete !== false)
    return {
      ...incoming,
      lineage: lineageBeside(incomingTiers),
    };
  const settled = inboxSessionsSettledBy(snapshot, resolveId);
  const tiers = { ...incoming.tiers };
  for (const tier of INBOX_TIERS)
    tiers[tier] = [
      ...incoming.tiers[tier],
      ...previous.tiers[tier].filter((id) => !settled.has(resolveId(id))),
    ].slice(0, 20); // Match the server's bounded tier window; fresh rows win.
  const rowDetails = new Map<string, InboxRowDetails>();
  for (const id of INBOX_TIERS.flatMap((tier) => tiers[tier])) {
    const details = incoming.rowDetails?.get(id);
    const old = previous.rowDetails?.get(id);
    rowDetails.set(id, {
      providerPhase: details?.providerPhase ?? old?.providerPhase,
      modelConfig: details?.modelConfig ?? old?.modelConfig,
      // Absence on an observed row means the status cleared.
      providerRuntimeStatus: details
        ? details.providerRuntimeStatus
        : old?.providerRuntimeStatus,
    });
  }
  return {
    tiers,
    rowDetails,
    lineage: lineageBeside(tiers),
  };
}

interface SessionCollectionState {
  entities: ReadonlyMap<string, SessionCollectionRecord>;
  queries: ReadonlyMap<string, SessionCollectionQueryState>;
  /** Bounded old-ID aliases retained to absorb late activity events. */
  aliases: ReadonlyMap<string, string>;
}

interface LocalDecorationState {
  draftSessionIds: ReadonlySet<string>;
  draftObservedAt?: number;
}

interface ProviderRuntimeStatusRecord {
  sessionId: string;
  projectId?: string;
  status: Exclude<ProviderRuntimeStatus, null>;
  observedAt: number;
}

interface ProviderRuntimeState {
  bySessionId: ReadonlyMap<string, ProviderRuntimeStatusRecord>;
}

export interface ClientSummaryState {
  sessions: SessionCollectionState;
  projects: ProjectCollectionState;
  projectQueues: ProjectQueueCollectionState;
  /** Default Inbox membership, which every other Inbox reader shares. */
  inbox: InboxCollectionState;
  /**
   * Membership from `includeHidden=1` reads, owned apart from `inbox` so a
   * single-host Show hidden view never leaks hidden rows into Multi-Host
   * Inbox or the sidebar counts. Session records stay shared.
   */
  hiddenInbox?: InboxCollectionState;
  localDecorations: LocalDecorationState;
  providerRuntime: ProviderRuntimeState;
}

export interface CatalogLoadState {
  /** The catalog is still filling and has produced no rows yet. */
  awaitingFirstRows: boolean;
  /** The last catalog refresh failed, shaped for a consumer's error slot. */
  refreshError: Error | null;
}

/**
 * What a retained catalog says about a collection a consumer is showing:
 * whether an empty list is a cold catalog still filling rather than an
 * answered-and-empty one, and whether its last refresh failed.
 */
export function catalogLoadState(
  catalog: RetainedProjectCollectionState | undefined,
  rowCount: number,
): CatalogLoadState {
  return {
    awaitingFirstRows:
      rowCount === 0 && catalog?.complete === false && catalog.refreshing,
    refreshError: catalog?.refreshError
      ? new Error(catalog.refreshError)
      : null,
  };
}

export function resolveSessionCollectionId(
  state: Pick<ClientSummaryState, "sessions">,
  sessionId: string,
): string {
  const aliases = state.sessions.aliases;
  if (!aliases.size) return sessionId;

  let resolved = sessionId;
  const visited = new Set<string>();
  while (!visited.has(resolved)) {
    visited.add(resolved);
    const next = aliases.get(resolved);
    if (!next) break;
    resolved = next;
  }
  return resolved;
}

export interface GlobalSessionsCollectionSnapshot {
  catalog?: RetainedSessionCollectionState;
  query: SessionCollectionQueryDescriptor;
  sessions: readonly GlobalSessionItem[];
  hasMore: boolean;
  mode?: "replace" | "append" | "prepend";
}

export interface ProjectsCollectionSnapshot {
  projects: readonly Project[];
  catalog?: RetainedProjectCollectionState;
}

export interface ProjectCollectionSnapshot {
  project: Project;
}

export interface ProjectQueueCollectionSnapshot extends ProjectQueueResponse {}

export interface ProjectQueueGlobalCollectionSnapshot
  extends ProjectQueueListResponse {}

export interface InboxCollectionSnapshot extends InboxResponse {}

export interface ProviderRuntimeStatusSnapshot {
  sessionId: string;
  projectId?: string;
  providerRuntimeStatus?: ProviderRuntimeStatus;
}

export const ALL_PROJECTS_QUERY_KEY = "all-projects";
export const EMPTY_PROJECT_QUEUE_ITEMS: readonly ProjectQueueItemSummary[] = [];
export const EMPTY_RECOVERED_SESSION_QUEUES: readonly ProjectQueueRecoveredSessionQueueSummary[] =
  [];
export const RUNNING_PROJECT_QUEUE_DISPATCH_STATE: ProjectQueueDispatchState = {
  status: "running",
};

/** Apply observed native viewer fields onto a session collection record. */
export function applyObservedNativeViewerFields(
  record: Pick<
    SessionCollectionRecord,
    "nativeSessionId" | "nativeSessionFamily"
  >,
  fields: Pick<
    SessionCollectionRecord,
    "nativeSessionId" | "nativeSessionFamily"
  >,
  canApply: <T>(current: T | undefined, next: T | undefined) => boolean,
): Pick<SessionCollectionRecord, "nativeSessionId" | "nativeSessionFamily"> {
  return {
    ...(canApply(record.nativeSessionId, fields.nativeSessionId)
      ? { nativeSessionId: fields.nativeSessionId }
      : {}),
    ...(canApply(record.nativeSessionFamily, fields.nativeSessionFamily)
      ? { nativeSessionFamily: fields.nativeSessionFamily }
      : {}),
  };
}

/** Extract the content-group fields shared by global rows and creation events. */
export function pickSessionCollectionContentFields(
  source: Pick<
    SessionCollectionRecord,
    | "nativeSessionId"
    | "nativeSessionFamily"
    | "title"
    | "fullTitle"
    | "createdAt"
    | "updatedAt"
    | "messageCount"
    | "provider"
    | "model"
    | "initialPrompt"
    | "lastAgentText"
    | "lastHumanTurnAt"
    | "asyncQuestions"
    | "providerChildren"
  >,
) {
  return {
    nativeSessionId: source.nativeSessionId,
    nativeSessionFamily: source.nativeSessionFamily,
    title: source.title,
    fullTitle: source.fullTitle,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
    messageCount: source.messageCount,
    provider: source.provider,
    model: source.model,
    initialPrompt: source.initialPrompt,
    lastAgentText: source.lastAgentText,
    lastHumanTurnAt: source.lastHumanTurnAt,
    asyncQuestions: source.asyncQuestions,
    providerChildren: source.providerChildren,
  };
}

type SessionEntities = Map<string, SessionCollectionRecord>;
type CreatorIndex = Map<string, Set<string>>;

const sessionCreators = new WeakMap<
  ReadonlyMap<string, SessionCollectionRecord>,
  { index: CreatorIndex; edited?: Set<string> }
>();

function updateCreatorIndex(
  entities: SessionEntities,
  id: string,
  before: string | undefined,
  after?: string,
) {
  if (before === after) return;
  const previous = sessionCreators.get(entities);
  const index = previous?.edited ? previous.index : new Map(previous?.index);
  const edited = previous?.edited ?? new Set<string>();
  const update = (creator: string, add: boolean) => {
    const current = index.get(creator);
    const ids = edited.has(creator) && current ? current : new Set(current);
    edited.add(creator);
    if (add) ids.add(id);
    else ids.delete(id);
    if (ids.size) index.set(creator, ids);
    else index.delete(creator);
  };
  if (before) update(before, false);
  if (after) update(after, true);
  sessionCreators.set(entities, { index, edited });
}

/**
 * Session entity copies share the creator index until a relationship changes.
 * Reducers only write to a fresh map; reads never scan the session catalog.
 */
export const sessionCollectionEntities = {
  copy(
    entities: ReadonlyMap<string, SessionCollectionRecord>,
  ): SessionEntities {
    const next = new Map(entities);
    const previous = sessionCreators.get(entities);
    if (previous?.index.size)
      sessionCreators.set(next, { index: previous.index });
    return next;
  },
  set(entities: SessionEntities, record: SessionCollectionRecord) {
    updateCreatorIndex(
      entities,
      record.id,
      entities.get(record.id)?.createdBySessionId,
      record.createdBySessionId,
    );
    entities.set(record.id, record);
  },
  delete(entities: SessionEntities, id: string) {
    updateCreatorIndex(entities, id, entities.get(id)?.createdBySessionId);
    entities.delete(id);
  },
  createdBy(
    entities: ReadonlyMap<string, SessionCollectionRecord>,
    creatorId: string,
  ): ReadonlySet<string> | undefined {
    return sessionCreators.get(entities)?.index.get(creatorId);
  },
};
