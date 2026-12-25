import { isSessionUnreadEvent } from "@yep-anywhere/shared";
import type {
  AgentActivity,
  PendingInputType,
  ProviderChildSessionSummary,
  ProviderName,
  ProviderRuntimeStatus,
  ProjectQueueChangedEvent,
  SessionMetadataPayload,
} from "@yep-anywhere/shared";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import type { InboxItem } from "../api/inbox";
import type { Project, SessionStatus } from "../types";
import type {
  ProcessStateEvent,
  ProviderRuntimeStatusChangedEvent,
  SessionCreatedEvent,
  SessionIdRemappedEvent,
  SessionMetadataChangedEvent,
  SessionSeenEvent,
  SessionStatusEvent,
  SessionUpdatedEvent,
} from "./activityBus";
import {
  ALL_PROJECTS_QUERY_KEY,
  applyObservedNativeViewerFields,
  EMPTY_PROJECT_QUEUE_ITEMS,
  pickSessionCollectionContentFields,
  EMPTY_RECOVERED_SESSION_QUEUES,
  RUNNING_PROJECT_QUEUE_DISPATCH_STATE,
  type ClientSummaryState,
  type GlobalSessionsCollectionSnapshot,
  type InboxCollectionSnapshot,
  inboxCollectionSlice,
  inboxRowDetails,
  type InboxSnapshotView,
  acceptInboxRows,
  type ProjectCollectionRecord,
  type ProjectCollectionSnapshot,
  type ProjectQueueCollectionSnapshot,
  type ProjectQueueGlobalCollectionSnapshot,
  type ProjectsCollectionSnapshot,
  type ProviderRuntimeStatusSnapshot,
  type SessionCollectionObservationKind,
  type SessionCollectionObservationSource,
  type SessionCollectionQueryDescriptor,
  type SessionCollectionRecord,
  isNamedSidebarRecord,
  remapInboxCollection,
  resolveSessionCollectionId,
  sessionCollectionEntities,
} from "./clientSummaryCollections";
import {
  inboxTierIdsEqual,
  normalizedJsonEqual,
  providerRuntimeStatusEqual,
  stringSetsEqual,
} from "./clientSummaryEquality";
import {
  createGlobalSessionsQueryKey,
  isActiveActivity,
} from "./clientSummaryQueries";
import {
  canApplyObservedField,
  isFreshObservation,
  observedProviderChildren,
  type SessionCollectionObservation,
  sessionRelationMetadataFields,
  inboxRowNativeTitle,
  wholeRowSessionLabelFields,
  withMetadataFields,
} from "./clientSummaryMetadataMerge";
import {
  putProjectQueueGlobalSnapshot,
  putProjectQueueSnapshot,
  remapProjectQueueItems,
  remapRecoveredSessionQueues,
} from "./clientSummaryProjectQueues";
import { createEmptyInboxTierRecord, INBOX_TIERS } from "./inboxTiers";
import {
  mergeRemappedSessionRecords,
  NO_OBSERVATION,
  resolveSessionRecordReferences,
} from "./sessionRecordRemapMerge";

const CREATED_SESSION_QUERY_MEMBERSHIP_TTL_MS = 60_000;
const MAX_SESSION_ID_ALIASES = 256;

export function createEmptyClientSummaryState(): ClientSummaryState {
  return {
    sessions: {
      entities: new Map(),
      queries: new Map(),
      aliases: new Map(),
    },
    projects: {
      entities: new Map(),
      queries: new Map(),
    },
    projectQueues: {
      byProject: new Map(),
      globalItems: EMPTY_PROJECT_QUEUE_ITEMS,
      dispatchState: RUNNING_PROJECT_QUEUE_DISPATCH_STATE,
      recoveredSessionQueues: EMPTY_RECOVERED_SESSION_QUEUES,
      projectStatusesByProject: new Map(),
    },
    inbox: {
      tiers: createEmptyInboxTierRecord(() => []),
    },
    localDecorations: {
      draftSessionIds: new Set(),
    },
    providerRuntime: {
      bySessionId: new Map(),
    },
  };
}

function getRecord(
  state: ClientSummaryState,
  sessionId: string,
): SessionCollectionRecord {
  const resolvedSessionId = resolveSessionCollectionId(state, sessionId);
  return (
    state.sessions.entities.get(resolvedSessionId) ?? {
      id: resolvedSessionId,
      observedAt: NO_OBSERVATION,
    }
  );
}

function resolveRecordIds(
  state: ClientSummaryState,
  record: SessionCollectionRecord,
): SessionCollectionRecord {
  const id = resolveSessionCollectionId(state, record.id);
  const resolved = resolveSessionRecordReferences(record, (sessionId) =>
    resolveSessionCollectionId(state, sessionId),
  );
  return id === record.id ? resolved : { ...resolved, id };
}

function putRecord(
  state: ClientSummaryState,
  record: SessionCollectionRecord,
): ClientSummaryState {
  const normalizedRecord = resolveRecordIds(state, record);
  const entities = sessionCollectionEntities.copy(state.sessions.entities);
  sessionCollectionEntities.set(entities, normalizedRecord);
  return {
    ...state,
    sessions: {
      ...state.sessions,
      entities,
    },
  };
}

function uniqueResolvedSessionIds(
  state: ClientSummaryState,
  sessionIds: readonly string[],
): string[] {
  const seen = new Set<string>();
  const resolvedIds: string[] = [];
  for (const sessionId of sessionIds) {
    const resolved = resolveSessionCollectionId(state, sessionId);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      resolvedIds.push(resolved);
    }
  }
  return resolvedIds;
}

function projectFieldsEqual(
  record: ProjectCollectionRecord,
  project: Project,
): boolean {
  const {
    observedAt: _observedAt,
    snapshotObservedAt: _snapshotObservedAt,
    ...fields
  } = record;
  return normalizedJsonEqual(fields, project);
}

function putProjectRecord(
  state: ClientSummaryState,
  project: Project,
  observedAt: number,
): ClientSummaryState {
  const existing = state.projects.entities.get(project.id);
  if (existing) {
    if (observedAt < (existing.snapshotObservedAt ?? NO_OBSERVATION)) {
      return state;
    }
    if (projectFieldsEqual(existing, project)) {
      if (observedAt === existing.snapshotObservedAt) {
        return state;
      }
      const entities = new Map(state.projects.entities);
      entities.set(project.id, {
        ...existing,
        observedAt: Math.max(existing.observedAt, observedAt),
        snapshotObservedAt: observedAt,
      });
      return {
        ...state,
        projects: {
          ...state.projects,
          entities,
        },
      };
    }
  }

  const entities = new Map(state.projects.entities);
  entities.set(project.id, {
    ...project,
    observedAt: Math.max(existing?.observedAt ?? NO_OBSERVATION, observedAt),
    snapshotObservedAt: observedAt,
  });

  return {
    ...state,
    projects: {
      ...state.projects,
      entities,
    },
  };
}

function putProjectsQuery(
  state: ClientSummaryState,
  projects: readonly Project[],
  requestStartedAt: number,
  catalog?: ProjectsCollectionSnapshot["catalog"],
): ClientSummaryState {
  const existing = state.projects.queries.get(ALL_PROJECTS_QUERY_KEY);
  if (existing && requestStartedAt < existing.requestStartedAt) {
    return state;
  }

  const ids =
    catalog?.complete === false
      ? [
          ...new Set([
            ...projects.map((project) => project.id),
            ...(existing?.ids ?? []),
          ]),
        ]
      : projects.map((project) => project.id);
  if (
    existing &&
    existing.ids.length === ids.length &&
    existing.ids.every((id, index) => id === ids[index])
  ) {
    if (
      requestStartedAt === existing.requestStartedAt &&
      normalizedJsonEqual(catalog, existing.catalog)
    ) {
      return state;
    }
    const queries = new Map(state.projects.queries);
    queries.set(ALL_PROJECTS_QUERY_KEY, {
      ...existing,
      catalog,
      requestStartedAt,
      fetchedAt: Date.now(),
    });
    return {
      ...state,
      projects: {
        ...state.projects,
        queries,
      },
    };
  }

  const queries = new Map(state.projects.queries);
  queries.set(ALL_PROJECTS_QUERY_KEY, {
    key: ALL_PROJECTS_QUERY_KEY,
    catalog,
    ids,
    requestStartedAt,
    fetchedAt: Date.now(),
  });

  return {
    ...state,
    projects: {
      ...state.projects,
      queries,
    },
  };
}

function putProviderRuntimeStatus(
  state: ClientSummaryState,
  sessionId: string,
  projectId: string | undefined,
  status: ProviderRuntimeStatus,
  observedAt: number,
): ClientSummaryState {
  const resolvedSessionId = resolveSessionCollectionId(state, sessionId);
  const existing = state.providerRuntime.bySessionId.get(resolvedSessionId);
  if (existing && observedAt < existing.observedAt) {
    return state;
  }

  if (status === null) {
    if (!existing) {
      return state;
    }
    const bySessionId = new Map(state.providerRuntime.bySessionId);
    bySessionId.delete(resolvedSessionId);
    return {
      ...state,
      providerRuntime: {
        ...state.providerRuntime,
        bySessionId,
      },
    };
  }

  if (
    existing &&
    observedAt === existing.observedAt &&
    existing.projectId === projectId &&
    providerRuntimeStatusEqual(existing.status, status)
  ) {
    return state;
  }

  const bySessionId = new Map(state.providerRuntime.bySessionId);
  bySessionId.set(resolvedSessionId, {
    sessionId: resolvedSessionId,
    projectId,
    status,
    observedAt,
  });

  return {
    ...state,
    providerRuntime: {
      ...state.providerRuntime,
      bySessionId,
    },
  };
}

function upsertInboxItemRecord(
  state: ClientSummaryState,
  item: InboxItem,
  observation: SessionCollectionObservation,
): ClientSummaryState {
  let record = getRecord(state, item.sessionId);

  record = withContentFields(
    record,
    {
      title: inboxRowNativeTitle(item),
      asyncQuestions: item.asyncQuestions,
      updatedAt: item.updatedAt,
    },
    observation,
  );

  record = withProjectFields(
    record,
    { projectId: item.projectId, projectName: item.projectName },
    observation,
  );

  record = withMetadataFields(
    record,
    {
      customTitle: item.customTitle,
      creationProvenance: item.creationProvenance,
      createdBySessionId: item.createdBySessionId,
      nonHumanUserTurn: item.nonHumanUserTurn,
      isStarred: item.isStarred,
      ...wholeRowSessionLabelFields(item, observation.source),
    },
    observation,
  );

  const inferredActivity =
    item.activity ?? (item.pendingInputType ? "waiting-input" : null);
  record = withLifecycleFields(
    record,
    {
      activity: inferredActivity,
      activityInferredFromInboxTier: false,
      pendingInputType: item.pendingInputType,
    },
    observation,
  );

  record = withUnreadField(record, item.hasUnread, observation);

  return putRecord(state, record);
}

function putInboxSnapshot(
  state: ClientSummaryState,
  snapshot: InboxCollectionSnapshot,
  requestStartedAt: number,
  view: InboxSnapshotView,
): ClientSummaryState {
  const slice = view === "includeHidden" ? "hiddenInbox" : "inbox";
  const previous = inboxCollectionSlice(state, view);
  if (
    previous.requestStartedAt !== undefined &&
    requestStartedAt < previous.requestStartedAt
  ) {
    return state;
  }

  const observation = createSessionCollectionObservation(
    requestStartedAt,
    "partial-snapshot",
    "inbox",
  );
  let next = state;
  const tiers = createEmptyInboxTierRecord<string[]>(() => []);
  const rowDetails = new Map<string, ReturnType<typeof inboxRowDetails>>();
  const seenSessionIds = new Set<string>();
  for (const tier of INBOX_TIERS) {
    for (const item of snapshot[tier]) {
      const sessionId = resolveSessionCollectionId(next, item.sessionId);
      if (!seenSessionIds.has(sessionId)) {
        seenSessionIds.add(sessionId);
        tiers[tier].push(sessionId);
      }
      rowDetails.set(sessionId, inboxRowDetails(item));
      next = upsertInboxItemRecord(next, item, observation);
    }
  }

  const current = inboxCollectionSlice(next, view);
  const stableTiers = inboxTierIdsEqual(current.tiers, tiers)
    ? current.tiers
    : tiers;

  return {
    ...next,
    [slice]: {
      ...current,
      ...acceptInboxRows(next, current, stableTiers, rowDetails, snapshot),
      catalog: snapshot.catalog,
      requestStartedAt,
      fetchedAt: Date.now(),
    },
  };
}

function normalizeActivity(
  activity: AgentActivity | null | undefined,
): AgentActivity | undefined {
  return activity === "in-turn" || activity === "waiting-input"
    ? activity
    : undefined;
}

function createSessionCollectionObservation(
  observedAt: number,
  kind: SessionCollectionObservationKind,
  source: SessionCollectionObservationSource,
): SessionCollectionObservation {
  return { observedAt, kind, source };
}

function withContentFields(
  record: SessionCollectionRecord,
  fields: {
    nativeSessionId?: string;
    nativeSessionFamily?: string;
    title?: string | null;
    fullTitle?: string | null;
    createdAt?: string;
    updatedAt?: string;
    messageCount?: number;
    provider?: ProviderName;
    model?: string;
    initialPrompt?: string;
    lastAgentText?: string;
    lastHumanTurnAt?: string;
    asyncQuestions?: GlobalSessionItem["asyncQuestions"];
    providerChildren?: ProviderChildSessionSummary[];
  },
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  if (Object.values(fields).every((value) => value === undefined)) {
    return record;
  }
  const isFresh = isFreshObservation(observation, record.contentObservedAt);

  return {
    ...record,
    ...applyObservedNativeViewerFields(record, fields, (current, next) =>
      canApplyObservedField(current, next, isFresh),
    ),
    ...(canApplyObservedField(record.title, fields.title, isFresh)
      ? { title: fields.title }
      : {}),
    ...(canApplyObservedField(record.fullTitle, fields.fullTitle, isFresh)
      ? { fullTitle: fields.fullTitle }
      : {}),
    ...(canApplyObservedField(record.createdAt, fields.createdAt, isFresh)
      ? { createdAt: fields.createdAt }
      : {}),
    ...(canApplyObservedField(record.updatedAt, fields.updatedAt, isFresh)
      ? { updatedAt: fields.updatedAt }
      : {}),
    ...(canApplyObservedField(record.messageCount, fields.messageCount, isFresh)
      ? { messageCount: fields.messageCount }
      : {}),
    ...(canApplyObservedField(record.provider, fields.provider, isFresh)
      ? { provider: fields.provider }
      : {}),
    ...(canApplyObservedField(record.model, fields.model, isFresh)
      ? { model: fields.model }
      : {}),
    ...(canApplyObservedField(
      record.initialPrompt,
      fields.initialPrompt,
      isFresh,
    )
      ? { initialPrompt: fields.initialPrompt }
      : {}),
    ...(canApplyObservedField(
      record.lastAgentText,
      fields.lastAgentText,
      isFresh,
    )
      ? { lastAgentText: fields.lastAgentText }
      : {}),
    ...(canApplyObservedField(
      record.lastHumanTurnAt,
      fields.lastHumanTurnAt,
      isFresh,
    )
      ? { lastHumanTurnAt: fields.lastHumanTurnAt }
      : {}),
    ...observedProviderChildren(record, fields.providerChildren, observation),
    ...(canApplyObservedField(
      record.asyncQuestions,
      fields.asyncQuestions,
      isFresh,
    )
      ? { asyncQuestions: fields.asyncQuestions }
      : {}),
    ...(isFresh ? { contentObservedAt: observation.observedAt } : {}),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  };
}

function withProjectFields(
  record: SessionCollectionRecord,
  fields: {
    projectId?: string;
    projectName?: string;
  },
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  if (Object.values(fields).every((value) => value === undefined)) {
    return record;
  }
  const isFresh = isFreshObservation(observation, record.projectObservedAt);

  return {
    ...record,
    ...(canApplyObservedField(record.projectId, fields.projectId, isFresh)
      ? { projectId: fields.projectId }
      : {}),
    ...(canApplyObservedField(record.projectName, fields.projectName, isFresh)
      ? { projectName: fields.projectName }
      : {}),
    ...(isFresh ? { projectObservedAt: observation.observedAt } : {}),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  };
}

function withProjectHint(
  record: SessionCollectionRecord,
  fields: {
    projectId?: string;
    projectName?: string;
  },
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  const projectMatches =
    record.projectId === undefined ||
    fields.projectId === undefined ||
    record.projectId === fields.projectId;
  return withProjectFields(
    record,
    {
      projectId: record.projectId === undefined ? fields.projectId : undefined,
      projectName:
        projectMatches && record.projectName === undefined
          ? fields.projectName
          : undefined,
    },
    observation,
  );
}

function withLifecycleFields(
  record: SessionCollectionRecord,
  fields: {
    ownership?: SessionStatus;
    activity?: AgentActivity | null;
    activityInferredFromInboxTier?: boolean;
    pendingInputType?: PendingInputType;
  },
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  if (
    fields.ownership === undefined &&
    fields.activity === undefined &&
    fields.activityInferredFromInboxTier === undefined &&
    fields.pendingInputType === undefined
  ) {
    return record;
  }

  const isFresh = isFreshObservation(observation, record.lifecycleObservedAt);
  const normalizedActivity = normalizeActivity(fields.activity);
  const wasActive = isActiveActivity(record.activity);
  const nextActivity = isFresh ? normalizedActivity : record.activity;
  const isActive = isActiveActivity(nextActivity);
  const nextPendingInputType = (() => {
    if (isFresh) {
      return nextActivity === "waiting-input"
        ? fields.pendingInputType
        : undefined;
    }
    if (
      nextActivity === "waiting-input" &&
      canApplyObservedField(
        record.pendingInputType,
        fields.pendingInputType,
        isFresh,
      )
    ) {
      return fields.pendingInputType;
    }
    return record.pendingInputType;
  })();

  return {
    ...record,
    ...(canApplyObservedField(record.ownership, fields.ownership, isFresh)
      ? { ownership: fields.ownership }
      : {}),
    activity: nextActivity,
    activityInferredFromInboxTier:
      isFresh && nextActivity
        ? fields.activityInferredFromInboxTier === true
        : isFresh
          ? undefined
          : record.activityInferredFromInboxTier,
    activeStartedAt: isFresh
      ? isActive
        ? wasActive
          ? record.activeStartedAt
          : observation.observedAt
        : undefined
      : record.activeStartedAt,
    pendingInputType: nextPendingInputType,
    ...(isFresh ? { lifecycleObservedAt: observation.observedAt } : {}),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  };
}

function withUnreadField(
  record: SessionCollectionRecord,
  hasUnread: boolean | undefined,
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  if (hasUnread === undefined) {
    return record;
  }

  const isFresh = isFreshObservation(observation, record.unreadObservedAt);
  if (!isFresh && record.hasUnread !== undefined) {
    return record;
  }

  return {
    ...record,
    hasUnread,
    ...(isFresh ? { unreadObservedAt: observation.observedAt } : {}),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  };
}

function snapshotRecord(
  state: ClientSummaryState,
  row: GlobalSessionItem,
  observation: SessionCollectionObservation,
): SessionCollectionRecord {
  let record = getRecord(state, row.id);

  record = withContentFields(
    record,
    pickSessionCollectionContentFields(row),
    observation,
  );

  record = withMetadataFields(
    record,
    {
      customTitle: row.customTitle,
      nonHumanUserTurn: row.nonHumanUserTurn,
      isArchived: row.isArchived,
      isStarred: row.isStarred,
      // A list row is a whole row: no category here means none.
      sidebarCategory: row.sidebarCategory ?? null,
      createdByUser: row.createdByUser,
      apiClient: row.apiClient,
      clearloop: row.clearloop,
      autoResumeDisabled: row.autoResumeDisabled,
      ...sessionRelationMetadataFields(row),
      creationProvenance: row.creationProvenance,
      executor: row.executor,
      ...wholeRowSessionLabelFields(row, observation.source),
    },
    observation,
  );

  record = withProjectFields(
    record,
    {
      projectId: row.projectId,
      projectName: row.projectName,
    },
    observation,
  );

  record = withLifecycleFields(
    record,
    {
      ownership: row.ownership,
      activity: row.activity,
      pendingInputType: row.pendingInputType,
    },
    observation,
  );

  record = withUnreadField(record, row.hasUnread, observation);

  return resolveRecordIds(state, {
    ...record,
    snapshotObservedAt: Math.max(
      record.snapshotObservedAt ?? NO_OBSERVATION,
      observation.observedAt,
    ),
    observedAt: Math.max(record.observedAt, observation.observedAt),
  });
}

function upsertQuery(
  state: ClientSummaryState,
  snapshot: GlobalSessionsCollectionSnapshot,
  requestStartedAt: number,
): ClientSummaryState {
  const key = createGlobalSessionsQueryKey(snapshot.query);
  const existing = state.sessions.queries.get(key);
  if (existing && requestStartedAt < existing.requestStartedAt) {
    return state;
  }

  const incomingIds = uniqueResolvedSessionIds(
    state,
    snapshot.sessions.map((session) => session.id),
  );
  let ids = incomingIds;
  if (
    (snapshot.mode === "append" || snapshot.catalog?.complete === false) &&
    existing
  ) {
    const existingIdSet = new Set(existing.ids);
    ids = [
      ...existing.ids,
      ...incomingIds.filter((id) => !existingIdSet.has(id)),
    ];
  } else if (snapshot.mode === "prepend" && existing) {
    const incomingIdSet = new Set(incomingIds);
    ids = [
      ...incomingIds,
      ...existing.ids.filter((id) => !incomingIdSet.has(id)),
    ];
  } else if (existing) {
    ids = preserveRecentEventCreatedQueryIds(
      state,
      snapshot.query,
      existing.ids,
      incomingIds,
      requestStartedAt,
    );
  }

  const queries = new Map(state.sessions.queries);
  queries.set(key, {
    key,
    descriptor: snapshot.query,
    catalog: snapshot.catalog,
    ids,
    hasMore: snapshot.hasMore,
    requestStartedAt,
    fetchedAt: Date.now(),
  });

  return {
    ...state,
    sessions: {
      ...state.sessions,
      queries,
    },
  };
}

function preserveRecentEventCreatedQueryIds(
  state: ClientSummaryState,
  query: SessionCollectionQueryDescriptor,
  existingIds: readonly string[],
  incomingIds: readonly string[],
  observedAt: number,
): string[] {
  const incomingIdSet = new Set(incomingIds);
  const preservedIds = existingIds.filter((id) => {
    if (incomingIdSet.has(id)) {
      return false;
    }
    const record = state.sessions.entities.get(id);
    return (
      !!record &&
      isRecentlyEventCreatedRecord(record, observedAt) &&
      recordMatchesQuery(record, query)
    );
  });

  return preservedIds.length > 0
    ? [...preservedIds, ...incomingIds]
    : [...incomingIds];
}

function isRecentlyEventCreatedRecord(
  record: SessionCollectionRecord,
  observedAt: number,
): boolean {
  if (record.eventCreatedAt === undefined) {
    return false;
  }
  const ageMs = observedAt - record.eventCreatedAt;
  return ageMs >= 0 && ageMs <= CREATED_SESSION_QUERY_MEMBERSHIP_TTL_MS;
}

function recordMatchesQuery(
  record: SessionCollectionRecord,
  query: SessionCollectionQueryDescriptor,
): boolean {
  if (query.searchQuery?.trim()) {
    return false;
  }
  if (query.projectId && record.projectId !== query.projectId) {
    return false;
  }
  if (query.includeArchived !== true && record.isArchived === true) {
    return false;
  }
  if (query.starred === true && record.isStarred !== true) {
    return false;
  }
  if (query.categorized === true && !isNamedSidebarRecord(record)) {
    return false;
  }
  return true;
}

export function applySessionCollectionTitleSnapshot(
  state: ClientSummaryState,
  session: SessionMetadataPayload,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-snapshot",
    "session-metadata",
  );
  let record = getRecord(state, session.id);
  record = withContentFields(
    record,
    {
      nativeSessionId: session.nativeSessionId,
      nativeSessionFamily: session.nativeSessionFamily,
      title: session.title,
      fullTitle: session.fullTitle,
    },
    observation,
  );
  record = withMetadataFields(
    record,
    {
      customTitle: session.customTitle,
      creationProvenance: session.creationProvenance,
      nonHumanUserTurn: session.nonHumanUserTurn,
      createdBySessionId: session.createdBySessionId,
    },
    observation,
  );
  record = withProjectFields(
    record,
    { projectId: session.projectId },
    observation,
  );
  return putRecord(state, record);
}

export function applyGlobalSessionsCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: GlobalSessionsCollectionSnapshot,
  requestStartedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    requestStartedAt,
    snapshot.catalog ? "partial-snapshot" : "full-snapshot",
    // Only a live creation is prepended; its row is not one the server listed.
    snapshot.mode === "prepend" ? "session-created" : "global-sessions",
  );
  if (!snapshot.sessions.length)
    return upsertQuery(state, snapshot, requestStartedAt);
  // One entity-map copy per snapshot: copying per row made a catalog-sized
  // snapshot quadratic, a main-thread stall that delayed typed input. Rows
  // still read the working map, so a repeated id merges as it did row by row.
  const entities = sessionCollectionEntities.copy(state.sessions.entities);
  const next = { ...state, sessions: { ...state.sessions, entities } };
  for (const row of snapshot.sessions) {
    const record = snapshotRecord(next, row, observation);
    sessionCollectionEntities.set(entities, record);
  }
  return upsertQuery(next, snapshot, requestStartedAt);
}

export function applyProjectsCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectsCollectionSnapshot,
  requestStartedAt = Date.now(),
): ClientSummaryState {
  let next = state;
  for (const project of snapshot.projects) {
    next = putProjectRecord(next, project, requestStartedAt);
  }
  return putProjectsQuery(
    next,
    snapshot.projects,
    requestStartedAt,
    snapshot.catalog,
  );
}

export function applyProjectCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectCollectionSnapshot,
  requestStartedAt = Date.now(),
): ClientSummaryState {
  return putProjectRecord(state, snapshot.project, requestStartedAt);
}

export function applyProjectQueueCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectQueueCollectionSnapshot,
  requestStartedAt = Date.now(),
): ClientSummaryState {
  return putProjectQueueSnapshot(state, snapshot, requestStartedAt);
}

export function applyProjectQueueGlobalCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectQueueGlobalCollectionSnapshot,
  requestStartedAt = Date.now(),
): ClientSummaryState {
  return putProjectQueueGlobalSnapshot(state, snapshot, requestStartedAt);
}

export function applyProjectQueueCollectionChanged(
  state: ClientSummaryState,
  event: ProjectQueueChangedEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  return putProjectQueueSnapshot(
    state,
    {
      projectId: event.projectId,
      items: event.items,
      dispatchState: event.dispatchState,
    },
    observedAt,
  );
}

export function applyInboxCollectionSnapshot(
  state: ClientSummaryState,
  snapshot: InboxCollectionSnapshot,
  requestStartedAt = Date.now(),
  view: InboxSnapshotView = "default",
): ClientSummaryState {
  return putInboxSnapshot(state, snapshot, requestStartedAt, view);
}

export function applySessionCollectionIdRemapped(
  state: ClientSummaryState,
  event: SessionIdRemappedEvent,
): ClientSummaryState {
  const oldSessionId = resolveSessionCollectionId(state, event.oldSessionId);
  const newSessionId = resolveSessionCollectionId(state, event.newSessionId);
  if (oldSessionId === newSessionId) {
    return state;
  }

  const aliases = new Map(state.sessions.aliases);
  aliases.delete(newSessionId);
  for (const [alias, target] of aliases) {
    if (resolveSessionCollectionId(state, target) === oldSessionId) {
      aliases.set(alias, newSessionId);
    }
  }
  aliases.delete(event.oldSessionId);
  aliases.set(event.oldSessionId, newSessionId);
  if (oldSessionId !== event.oldSessionId) {
    aliases.delete(oldSessionId);
    aliases.set(oldSessionId, newSessionId);
  }
  while (aliases.size > MAX_SESSION_ID_ALIASES) {
    const oldestAlias = aliases.keys().next().value;
    if (oldestAlias === undefined) break;
    aliases.delete(oldestAlias);
  }

  let next: ClientSummaryState = {
    ...state,
    sessions: {
      ...state.sessions,
      aliases,
    },
  };

  const entities = sessionCollectionEntities.copy(next.sessions.entities);
  let provisionalRecord: SessionCollectionRecord | undefined;
  for (const [sessionId, record] of entities) {
    if (
      sessionId !== newSessionId &&
      resolveSessionCollectionId(next, sessionId) === newSessionId
    ) {
      provisionalRecord = mergeRemappedSessionRecords(
        provisionalRecord,
        record,
        newSessionId,
      );
      sessionCollectionEntities.delete(entities, sessionId);
    }
  }
  const mergedRecord = mergeRemappedSessionRecords(
    provisionalRecord,
    entities.get(newSessionId),
    newSessionId,
  );
  if (mergedRecord) {
    sessionCollectionEntities.set(entities, mergedRecord);
  }
  for (const record of entities.values()) {
    const resolved = resolveSessionRecordReferences(record, (referenceId) =>
      resolveSessionCollectionId(next, referenceId),
    );
    if (resolved !== record) sessionCollectionEntities.set(entities, resolved);
  }

  const queries = new Map(next.sessions.queries);
  for (const [key, query] of queries) {
    const ids = uniqueResolvedSessionIds(next, query.ids);
    if (
      ids.length !== query.ids.length ||
      ids.some((id, index) => id !== query.ids[index])
    ) {
      queries.set(key, { ...query, ids });
    }
  }
  next = {
    ...next,
    sessions: {
      ...next.sessions,
      entities,
      queries,
    },
  };

  const byProject = new Map(next.projectQueues.byProject);
  for (const [projectId, record] of byProject) {
    const items = remapProjectQueueItems(next, record.items);
    if (items !== record.items) {
      byProject.set(projectId, { ...record, items });
    }
  }
  const globalItems = remapProjectQueueItems(
    next,
    next.projectQueues.globalItems,
  );
  const recoveredSessionQueues = remapRecoveredSessionQueues(
    next,
    next.projectQueues.recoveredSessionQueues,
  );

  const bySessionId = new Map(next.providerRuntime.bySessionId);
  let remappedRuntime = bySessionId.get(newSessionId);
  for (const [sessionId, runtime] of bySessionId) {
    if (
      sessionId === newSessionId ||
      resolveSessionCollectionId(next, sessionId) !== newSessionId
    ) {
      continue;
    }
    if (!remappedRuntime || runtime.observedAt > remappedRuntime.observedAt) {
      remappedRuntime = {
        ...runtime,
        sessionId: newSessionId,
      };
    }
    bySessionId.delete(sessionId);
  }
  if (remappedRuntime) {
    bySessionId.set(newSessionId, {
      ...remappedRuntime,
      sessionId: newSessionId,
    });
  }

  return {
    ...next,
    projectQueues: {
      ...next.projectQueues,
      byProject,
      globalItems,
      recoveredSessionQueues,
    },
    inbox: remapInboxCollection(next, next.inbox),
    ...(next.hiddenInbox
      ? { hiddenInbox: remapInboxCollection(next, next.hiddenInbox) }
      : {}),
    localDecorations: {
      ...next.localDecorations,
      draftSessionIds: new Set(
        uniqueResolvedSessionIds(next, [
          ...next.localDecorations.draftSessionIds,
        ]),
      ),
    },
    providerRuntime: {
      ...next.providerRuntime,
      bySessionId,
    },
  };
}

export function applyDraftSessionIdsSnapshot(
  state: ClientSummaryState,
  draftSessionIds: ReadonlySet<string>,
  observedAt = Date.now(),
): ClientSummaryState {
  const resolvedDraftSessionIds = new Set(
    [...draftSessionIds].map((sessionId) =>
      resolveSessionCollectionId(state, sessionId),
    ),
  );
  if (
    stringSetsEqual(
      state.localDecorations.draftSessionIds,
      resolvedDraftSessionIds,
    )
  ) {
    return state;
  }

  return {
    ...state,
    localDecorations: {
      ...state.localDecorations,
      draftSessionIds: resolvedDraftSessionIds,
      draftObservedAt: observedAt,
    },
  };
}

export function applyProviderRuntimeStatusChanged(
  state: ClientSummaryState,
  event: ProviderRuntimeStatusChangedEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  return putProviderRuntimeStatus(
    state,
    event.sessionId,
    event.projectId,
    event.providerRuntimeStatus,
    observedAt,
  );
}

export function applyProviderRuntimeStatusFromSessionSnapshot(
  state: ClientSummaryState,
  snapshot: ProviderRuntimeStatusSnapshot,
  observedAt = Date.now(),
): ClientSummaryState {
  if (snapshot.providerRuntimeStatus === undefined) {
    return state;
  }
  return putProviderRuntimeStatus(
    state,
    snapshot.sessionId,
    snapshot.projectId,
    snapshot.providerRuntimeStatus,
    observedAt,
  );
}

export function applySessionCollectionCreated(
  state: ClientSummaryState,
  event: SessionCreatedEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "session-created",
  );
  const session = event.session;
  let record = getRecord(state, session.id);

  record = withContentFields(
    record,
    pickSessionCollectionContentFields(session),
    observation,
  );

  record = withMetadataFields(
    record,
    {
      customTitle: session.customTitle,
      nonHumanUserTurn: session.nonHumanUserTurn,
      isArchived: session.isArchived,
      isStarred: session.isStarred,
      clearloop: session.clearloop,
      ...sessionRelationMetadataFields(session),
      creationProvenance: session.creationProvenance,
      ...wholeRowSessionLabelFields(session, observation.source),
    },
    observation,
  );

  record = withProjectHint(
    record,
    {
      projectId: session.projectId,
      projectName: session.projectName ?? record.projectName,
    },
    observation,
  );

  record = withLifecycleFields(
    record,
    {
      ownership: session.ownership,
      activity: session.activity,
      pendingInputType: session.pendingInputType,
    },
    observation,
  );

  record = withUnreadField(record, session.hasUnread, observation);

  return putRecord(state, {
    ...record,
    eventCreatedAt: observedAt,
    observedAt: Math.max(record.observedAt, observedAt),
  });
}

export function applySessionCollectionUpdated(
  state: ClientSummaryState,
  event: SessionUpdatedEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "session-updated",
  );
  const record = withContentFields(
    getRecord(state, event.sessionId),
    {
      title: event.title,
      updatedAt: event.updatedAt,
      messageCount: event.messageCount,
      model: event.model,
      lastAgentText: event.lastAgentText,
      asyncQuestions: event.asyncQuestions,
    },
    observation,
  );
  return putRecord(state, record);
}

export function applySessionCollectionMetadataChanged(
  state: ClientSummaryState,
  event: SessionMetadataChangedEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "metadata-changed",
  );
  const record = withMetadataFields(
    getRecord(state, event.sessionId),
    {
      customTitle: event.title,
      nonHumanUserTurn: event.nonHumanUserTurn,
      isArchived: event.archived,
      isStarred: event.starred,
      sidebarCategory: event.sidebarCategory,
      ...sessionRelationMetadataFields(event),
      creationProvenance: event.creationProvenance,
      clearloop: event.clearloop,
      labels: event.labels,
      inboxVisibility: event.inboxVisibility,
    },
    observation,
  );
  const projectRecord =
    event.projectId !== undefined &&
    record.projectId !== undefined &&
    event.projectId !== record.projectId
      ? { ...record, projectName: undefined }
      : record;
  const withProject = withProjectFields(
    projectRecord,
    { projectId: event.projectId },
    observation,
  );
  return putRecord(state, withProject);
}

export function applySessionCollectionStatusChanged(
  state: ClientSummaryState,
  event: SessionStatusEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "session-status",
  );
  let record = getRecord(state, event.sessionId);
  record = withProjectHint(record, { projectId: event.projectId }, observation);
  record = withLifecycleFields(
    record,
    {
      ownership: event.ownership,
      activity: event.ownership.owner === "none" ? "idle" : record.activity,
      pendingInputType: record.pendingInputType,
    },
    observation,
  );
  return putRecord(state, record);
}

export function applySessionCollectionProcessStateChanged(
  state: ClientSummaryState,
  event: ProcessStateEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "process-state",
  );
  let record = getRecord(state, event.sessionId);
  record = withProjectHint(record, { projectId: event.projectId }, observation);
  record = withLifecycleFields(
    record,
    {
      activity: event.activity,
      pendingInputType: event.pendingInputType,
    },
    observation,
  );
  return putRecord(state, record);
}

export function applySessionCollectionSeen(
  state: ClientSummaryState,
  event: SessionSeenEvent,
  observedAt = Date.now(),
): ClientSummaryState {
  const observation = createSessionCollectionObservation(
    observedAt,
    "partial-event",
    "session-seen",
  );
  const record = withUnreadField(
    getRecord(state, event.sessionId),
    isSessionUnreadEvent(event),
    observation,
  );
  return putRecord(state, record);
}
