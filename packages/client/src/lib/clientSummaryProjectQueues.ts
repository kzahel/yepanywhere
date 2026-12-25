// Project Queue slice of the client summary state: snapshot merges and the
// session-id remapping applied to queued items.
import type {
  ProjectQueueDispatchState,
  ProjectQueueItemSummary,
  ProjectQueueProjectStatus,
  ProjectQueueRecoveredSessionQueueSummary,
  UrlProjectId,
} from "@yep-anywhere/shared";
import {
  type ClientSummaryState,
  type ProjectQueueCollectionRecord,
  type ProjectQueueCollectionSnapshot,
  type ProjectQueueGlobalCollectionSnapshot,
  type ProjectQueueProjectStatusRecord,
  resolveSessionCollectionId,
} from "./clientSummaryCollections";
import {
  normalizedJsonEqual,
  projectQueueDispatchStatesEqual,
  projectQueueItemsEqual,
  projectQueueProjectStatusesEqual,
  recoveredSessionQueuesEqual,
} from "./clientSummaryEquality";
import { NO_OBSERVATION } from "./sessionRecordRemapMerge";

function remapProjectQueueItemSessionIds(
  state: ClientSummaryState,
  item: ProjectQueueItemSummary,
): ProjectQueueItemSummary {
  let target = item.target;
  if (item.target.type === "existing-session") {
    const sessionId = resolveSessionCollectionId(state, item.target.sessionId);
    if (sessionId !== item.target.sessionId) {
      target = { ...item.target, sessionId };
    }
  }
  const createdFromSessionId = item.createdFrom?.sessionId
    ? resolveSessionCollectionId(state, item.createdFrom.sessionId)
    : item.createdFrom?.sessionId;
  const createdFrom =
    item.createdFrom && createdFromSessionId !== item.createdFrom.sessionId
      ? { ...item.createdFrom, sessionId: createdFromSessionId }
      : item.createdFrom;
  return target === item.target && createdFrom === item.createdFrom
    ? item
    : { ...item, target, createdFrom };
}

export function remapProjectQueueItems(
  state: ClientSummaryState,
  items: readonly ProjectQueueItemSummary[],
): readonly ProjectQueueItemSummary[] {
  let changed = false;
  const remapped = items.map((item) => {
    const next = remapProjectQueueItemSessionIds(state, item);
    changed ||= next !== item;
    return next;
  });
  return changed ? remapped : items;
}

export function remapRecoveredSessionQueues(
  state: ClientSummaryState,
  queues: readonly ProjectQueueRecoveredSessionQueueSummary[],
): readonly ProjectQueueRecoveredSessionQueueSummary[] {
  let changed = false;
  const remapped = queues.map((queue) => {
    const sessionId = resolveSessionCollectionId(state, queue.sessionId);
    if (sessionId === queue.sessionId) return queue;
    changed = true;
    return { ...queue, sessionId };
  });
  return changed ? remapped : queues;
}

function mergeProjectQueueItemDisplayMetadata(
  existingItems: readonly ProjectQueueItemSummary[] | undefined,
  snapshotItems: readonly ProjectQueueItemSummary[],
): readonly ProjectQueueItemSummary[] {
  if (!existingItems?.length) return snapshotItems;
  const existingById = new Map(existingItems.map((item) => [item.id, item]));
  let changed = false;
  const merged = snapshotItems.map((item) => {
    if (item.targetTitle !== undefined && item.targetFullTitle !== undefined) {
      return item;
    }
    const existing = existingById.get(item.id);
    if (!existing) return item;
    if (!normalizedJsonEqual(item.target, existing.target)) return item;
    const targetTitle =
      item.targetTitle !== undefined ? item.targetTitle : existing.targetTitle;
    const targetFullTitle =
      item.targetFullTitle !== undefined
        ? item.targetFullTitle
        : existing.targetFullTitle;
    if (
      targetTitle === item.targetTitle &&
      targetFullTitle === item.targetFullTitle
    ) {
      return item;
    }
    changed = true;
    return {
      ...item,
      ...(targetTitle !== undefined ? { targetTitle } : {}),
      ...(targetFullTitle !== undefined ? { targetFullTitle } : {}),
    };
  });
  return changed ? merged : snapshotItems;
}

function sameIdsIgnoringOrder(
  a: readonly ProjectQueueItemSummary[],
  b: readonly ProjectQueueItemSummary[],
): boolean {
  if (a.length !== b.length) return false;
  const ids = new Set(a.map((item) => item.id));
  return b.every((item) => ids.has(item.id));
}

function mergeProjectQueueSnapshotIntoGlobalItems(
  globalItems: readonly ProjectQueueItemSummary[],
  projectId: UrlProjectId,
  snapshotItems: readonly ProjectQueueItemSummary[],
): readonly ProjectQueueItemSummary[] {
  if (globalItems.length === 0) return snapshotItems;

  const existingProjectItems = globalItems.filter(
    (item) => item.projectId === projectId,
  );
  if (existingProjectItems.length === 0) {
    return snapshotItems.length > 0
      ? [...globalItems, ...snapshotItems]
      : globalItems;
  }

  if (sameIdsIgnoringOrder(existingProjectItems, snapshotItems)) {
    let snapshotIndex = 0;
    return globalItems.map((item) =>
      item.projectId === projectId ? snapshotItems[snapshotIndex++]! : item,
    );
  }

  const snapshotById = new Map(snapshotItems.map((item) => [item.id, item]));
  const placedIds = new Set<string>();
  const merged: ProjectQueueItemSummary[] = [];
  for (const item of globalItems) {
    if (item.projectId !== projectId) {
      merged.push(item);
      continue;
    }
    const replacement = snapshotById.get(item.id);
    if (!replacement) {
      continue;
    }
    merged.push(replacement);
    placedIds.add(replacement.id);
  }
  for (const item of snapshotItems) {
    if (!placedIds.has(item.id)) {
      merged.push(item);
    }
  }
  return merged;
}

function putProjectQueueDispatchState(
  state: ClientSummaryState,
  dispatchState: ProjectQueueDispatchState | undefined,
  observedAt: number,
): ClientSummaryState {
  if (!dispatchState) return state;
  if (
    observedAt < (state.projectQueues.dispatchStateObservedAt ?? NO_OBSERVATION)
  ) {
    return state;
  }
  if (
    projectQueueDispatchStatesEqual(
      state.projectQueues.dispatchState,
      dispatchState,
    ) &&
    observedAt === state.projectQueues.dispatchStateObservedAt
  ) {
    return state;
  }
  return {
    ...state,
    projectQueues: {
      ...state.projectQueues,
      dispatchState,
      dispatchStateObservedAt: observedAt,
    },
  };
}

function putProjectQueueProjectStatuses(
  state: ClientSummaryState,
  projectStatuses: Record<string, ProjectQueueProjectStatus> | undefined,
  observedAt: number,
  mode: "merge" | "replace",
): ClientSummaryState {
  if (!projectStatuses) return state;

  let byProject: Map<string, ProjectQueueProjectStatusRecord> | null = null;
  const nextProjectIds = new Set(Object.keys(projectStatuses));

  for (const [projectId, status] of Object.entries(projectStatuses)) {
    const existing =
      state.projectQueues.projectStatusesByProject.get(projectId);
    if (existing && existing.observedAt > observedAt) {
      continue;
    }
    if (
      existing &&
      existing.observedAt === observedAt &&
      projectQueueProjectStatusesEqual(existing.status, status)
    ) {
      continue;
    }
    if (!byProject) {
      byProject = new Map(state.projectQueues.projectStatusesByProject);
    }
    byProject.set(projectId, {
      projectId,
      status,
      observedAt,
    });
  }

  if (mode === "replace") {
    for (const [projectId, existing] of state.projectQueues
      .projectStatusesByProject) {
      if (nextProjectIds.has(projectId) || existing.observedAt > observedAt) {
        continue;
      }
      if (!byProject) {
        byProject = new Map(state.projectQueues.projectStatusesByProject);
      }
      byProject.delete(projectId);
    }
  }

  if (!byProject) {
    return state;
  }

  return {
    ...state,
    projectQueues: {
      ...state.projectQueues,
      projectStatusesByProject: byProject,
    },
  };
}

function putRecoveredSessionQueues(
  state: ClientSummaryState,
  recoveredSessionQueues:
    | readonly ProjectQueueRecoveredSessionQueueSummary[]
    | undefined,
  observedAt: number,
): ClientSummaryState {
  if (!recoveredSessionQueues) return state;
  const resolvedQueues = remapRecoveredSessionQueues(
    state,
    recoveredSessionQueues,
  );
  if (
    observedAt <
    (state.projectQueues.recoveredSessionQueuesObservedAt ?? NO_OBSERVATION)
  ) {
    return state;
  }
  if (
    recoveredSessionQueuesEqual(
      state.projectQueues.recoveredSessionQueues,
      resolvedQueues,
    ) &&
    observedAt === state.projectQueues.recoveredSessionQueuesObservedAt
  ) {
    return state;
  }
  return {
    ...state,
    projectQueues: {
      ...state.projectQueues,
      recoveredSessionQueues: resolvedQueues,
      recoveredSessionQueuesObservedAt: observedAt,
    },
  };
}

export function putProjectQueueSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectQueueCollectionSnapshot,
  observedAt: number,
): ClientSummaryState {
  let next = putProjectQueueDispatchState(
    state,
    snapshot.dispatchState,
    observedAt,
  );
  next = putProjectQueueProjectStatuses(
    next,
    snapshot.projectStatuses,
    observedAt,
    "merge",
  );
  const existing = next.projectQueues.byProject.get(snapshot.projectId);
  const resolvedItems = remapProjectQueueItems(next, snapshot.items);
  const snapshotItems = mergeProjectQueueItemDisplayMetadata(
    existing?.items,
    resolvedItems,
  );
  if (existing) {
    if (observedAt < (existing.snapshotObservedAt ?? NO_OBSERVATION)) {
      return next;
    }

    if (projectQueueItemsEqual(existing.items, snapshotItems)) {
      const byProject = new Map(next.projectQueues.byProject);
      byProject.set(snapshot.projectId, {
        ...existing,
        observedAt: Math.max(existing.observedAt, observedAt),
        snapshotObservedAt: observedAt,
      });
      next = {
        ...next,
        projectQueues: {
          ...next.projectQueues,
          byProject,
        },
      };
      if (
        next.projectQueues.globalItemsObservedAt !== undefined &&
        observedAt >= next.projectQueues.globalItemsObservedAt
      ) {
        return putProjectQueueGlobalItemsForProject(
          next,
          snapshot.projectId,
          snapshotItems,
          observedAt,
        );
      }
      return next;
    }
  }

  const byProject = new Map(next.projectQueues.byProject);
  byProject.set(snapshot.projectId, {
    projectId: snapshot.projectId,
    items: snapshotItems,
    observedAt: Math.max(existing?.observedAt ?? NO_OBSERVATION, observedAt),
    snapshotObservedAt: observedAt,
  });

  next = {
    ...next,
    projectQueues: {
      ...next.projectQueues,
      byProject,
    },
  };
  if (
    next.projectQueues.globalItemsObservedAt !== undefined &&
    observedAt >= next.projectQueues.globalItemsObservedAt
  ) {
    return putProjectQueueGlobalItemsForProject(
      next,
      snapshot.projectId,
      snapshotItems,
      observedAt,
    );
  }
  return next;
}

function putProjectQueueGlobalItemsForProject(
  state: ClientSummaryState,
  projectId: UrlProjectId,
  snapshotItems: readonly ProjectQueueItemSummary[],
  observedAt: number,
): ClientSummaryState {
  const globalItems = mergeProjectQueueSnapshotIntoGlobalItems(
    state.projectQueues.globalItems,
    projectId,
    snapshotItems,
  );
  if (
    projectQueueItemsEqual(state.projectQueues.globalItems, globalItems) &&
    observedAt === state.projectQueues.globalItemsObservedAt
  ) {
    return state;
  }
  return {
    ...state,
    projectQueues: {
      ...state.projectQueues,
      globalItems,
      globalItemsObservedAt: observedAt,
    },
  };
}

export function putProjectQueueGlobalSnapshot(
  state: ClientSummaryState,
  snapshot: ProjectQueueGlobalCollectionSnapshot,
  observedAt: number,
): ClientSummaryState {
  if (
    observedAt < (state.projectQueues.globalItemsObservedAt ?? NO_OBSERVATION)
  ) {
    return state;
  }
  const bySnapshotProject = new Map<UrlProjectId, ProjectQueueItemSummary[]>();
  const snapshotItems = mergeProjectQueueItemDisplayMetadata(
    state.projectQueues.globalItems,
    remapProjectQueueItems(state, snapshot.items),
  );
  for (const item of snapshotItems) {
    const items = bySnapshotProject.get(item.projectId);
    if (items) {
      items.push(item);
    } else {
      bySnapshotProject.set(item.projectId, [item]);
    }
  }

  let next = state;
  for (const [projectId, items] of bySnapshotProject) {
    next = putProjectQueueSnapshot(next, { projectId, items }, observedAt);
  }

  let byProject: Map<string, ProjectQueueCollectionRecord> | null = null;
  for (const [projectId, existing] of next.projectQueues.byProject) {
    if (bySnapshotProject.has(projectId as UrlProjectId)) {
      continue;
    }
    if ((existing.snapshotObservedAt ?? NO_OBSERVATION) > observedAt) {
      continue;
    }
    if (!byProject) {
      byProject = new Map(next.projectQueues.byProject);
    }
    byProject.delete(projectId);
  }

  if (byProject) {
    next = {
      ...next,
      projectQueues: {
        ...next.projectQueues,
        byProject,
      },
    };
  }

  if (
    !projectQueueItemsEqual(next.projectQueues.globalItems, snapshotItems) ||
    observedAt !== next.projectQueues.globalItemsObservedAt
  ) {
    next = {
      ...next,
      projectQueues: {
        ...next.projectQueues,
        globalItems: snapshotItems,
        globalItemsObservedAt: observedAt,
      },
    };
  }

  next = putProjectQueueDispatchState(next, snapshot.dispatchState, observedAt);
  next = putProjectQueueProjectStatuses(
    next,
    snapshot.projectStatuses,
    observedAt,
    "replace",
  );
  return putRecoveredSessionQueues(
    next,
    snapshot.recoveredSessionQueues,
    observedAt,
  );
}
