import type { SessionProviderPhase } from "@yep-anywhere/shared";
import type { GlobalSessionItem } from "../api/globalSessionItem";
import type { SidebarSessionGroup } from "../hooks/useSidebarSessionOrder";
import type {
  InboxRowDetails,
  SessionCollectionRecord,
} from "../lib/clientSummaryCollections";
import { sessionCollectionRecordToGlobalSessionItem } from "../lib/sessionCollectionRecords";

export interface SidebarNestableSession extends GlobalSessionItem {
  activityInferredFromInboxTier?: boolean;
  providerPhase?: SessionProviderPhase;
}

export interface SidebarSessionSections<T> {
  starred: readonly T[];
  recent: readonly T[];
  older: readonly T[];
  groupSessionLists: Readonly<Record<string, readonly T[]>>;
}

export interface NestedSidebarSessionSections<T> {
  starred: readonly T[];
  recent: readonly T[];
  older: readonly T[];
  groupSessionLists: Readonly<Record<string, readonly T[]>>;
  createdChildrenByParentId: ReadonlyMap<string, readonly T[]>;
  parentIdByChildId: ReadonlyMap<string, string>;
}

/** The group holding the projects' boss sessions. */
export const BOSS_SECTION_KEY = "boss:";
/** Then a boss's id: the group shown inside that boss's row. */
export const BOSS_MEMBERS_PREFIX = "under-boss:";

const EMPTY_CHILDREN_MAP: ReadonlyMap<string, readonly never[]> = new Map();
const EMPTY_PARENT_MAP: ReadonlyMap<string, string> = new Map();

function sessionCollectionRecordsToSidebarSessionItems(
  records: readonly SessionCollectionRecord[],
  inboxRowDetails?: ReadonlyMap<string, InboxRowDetails>,
): SidebarNestableSession[] {
  const sessions: SidebarNestableSession[] = [];
  for (const record of records) {
    const session = sessionCollectionRecordToGlobalSessionItem(record);
    if (!session) continue;
    const providerPhase = inboxRowDetails?.get(record.id)?.providerPhase;
    sessions.push({
      ...session,
      activityInferredFromInboxTier: record.activityInferredFromInboxTier,
      ...(providerPhase ? { providerPhase } : {}),
    });
  }
  return sessions;
}

export interface OrderedSidebarRecords {
  bosses: readonly SessionCollectionRecord[];
  bossMembers: readonly SidebarSessionGroup<SessionCollectionRecord>[];
  starred: readonly SessionCollectionRecord[];
  categories: readonly SidebarSessionGroup<SessionCollectionRecord>[];
  recent: readonly SessionCollectionRecord[];
  apiClients: readonly SidebarSessionGroup<SessionCollectionRecord>[];
  creators: readonly SidebarSessionGroup<SessionCollectionRecord>[];
  older: readonly SessionCollectionRecord[];
}

export function buildSidebarSessionSections(
  ordered: OrderedSidebarRecords,
  inboxRowDetails: ReadonlyMap<string, InboxRowDetails> | undefined,
  prefixes: { category: string; creator: string; apiClient: string },
): SidebarSessionSections<SidebarNestableSession> & {
  projectIds: string[];
} {
  const starred = sessionCollectionRecordsToSidebarSessionItems(
    ordered.starred,
    inboxRowDetails,
  );
  const recent = sessionCollectionRecordsToSidebarSessionItems(
    ordered.recent,
    inboxRowDetails,
  );
  const older = sessionCollectionRecordsToSidebarSessionItems(
    ordered.older,
    inboxRowDetails,
  );
  const groupSessionLists: Record<string, SidebarNestableSession[]> = {};
  if (ordered.bosses.length)
    groupSessionLists[BOSS_SECTION_KEY] =
      sessionCollectionRecordsToSidebarSessionItems(
        ordered.bosses,
        inboxRowDetails,
      );
  for (const { name, rows } of ordered.categories) {
    groupSessionLists[prefixes.category + name] =
      sessionCollectionRecordsToSidebarSessionItems(rows, inboxRowDetails);
  }
  for (const [prefix, groups] of [
    [BOSS_MEMBERS_PREFIX, ordered.bossMembers],
    [prefixes.creator, ordered.creators],
    [prefixes.apiClient, ordered.apiClients],
  ] as const) {
    for (const { name, rows } of groups) {
      groupSessionLists[prefix + name] =
        sessionCollectionRecordsToSidebarSessionItems(rows, inboxRowDetails);
    }
  }
  const projectIds = [
    ...new Set(
      [
        ...starred,
        ...recent,
        ...older,
        ...Object.values(groupSessionLists).flat(),
      ]
        .map((session) => session.projectId)
        .filter(Boolean),
    ),
  ];
  return { starred, recent, older, groupSessionLists, projectIds };
}

export function getEffectiveSidebarActivity(
  session: Pick<
    SidebarNestableSession,
    "activity" | "activityInferredFromInboxTier"
  >,
): GlobalSessionItem["activity"] {
  return session.activityInferredFromInboxTier ? undefined : session.activity;
}

export function isNestedCreatedSessionNeedsAttention(
  session: Pick<
    SidebarNestableSession,
    "pendingInputType" | "activity" | "activityInferredFromInboxTier"
  >,
): boolean {
  return (
    Boolean(session.pendingInputType) ||
    getEffectiveSidebarActivity(session) === "waiting-input"
  );
}

export function isNestedCreatedSessionAlive(
  session: Pick<
    SidebarNestableSession,
    | "pendingInputType"
    | "activity"
    | "activityInferredFromInboxTier"
    | "providerPhase"
  >,
): boolean {
  return (
    isNestedCreatedSessionNeedsAttention(session) ||
    getEffectiveSidebarActivity(session) === "in-turn" ||
    session.providerPhase?.phase === "waiting"
  );
}

/**
 * Sort priority for nested v0 child sessions:
 * 0 = needs approval or user question
 * 1 = actively generating or waiting on a command/sleep
 * 2 = idle with unread updates
 * 3 = idle and read
 */
function nestedCreatedSessionTier(
  session: Pick<
    SidebarNestableSession,
    | "pendingInputType"
    | "activity"
    | "activityInferredFromInboxTier"
    | "providerPhase"
    | "hasUnread"
  >,
): number {
  if (isNestedCreatedSessionNeedsAttention(session)) {
    return 0;
  }
  if (
    getEffectiveSidebarActivity(session) === "in-turn" ||
    session.providerPhase?.phase === "waiting"
  ) {
    return 1;
  }
  if (session.hasUnread) {
    return 2;
  }
  return 3;
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareNestedCreatedSessions(
  a: Pick<
    SidebarNestableSession,
    | "id"
    | "pendingInputType"
    | "activity"
    | "activityInferredFromInboxTier"
    | "providerPhase"
    | "hasUnread"
    | "updatedAt"
  >,
  b: Pick<
    SidebarNestableSession,
    | "id"
    | "pendingInputType"
    | "activity"
    | "activityInferredFromInboxTier"
    | "providerPhase"
    | "hasUnread"
    | "updatedAt"
  >,
): number {
  const tierDiff = nestedCreatedSessionTier(a) - nestedCreatedSessionTier(b);
  if (tierDiff !== 0) return tierDiff;
  const updatedDiff =
    parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
  if (updatedDiff !== 0) return updatedDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Extract the parent session id and native child agent id from a
 * `/projects/:projectId/sessions/:sessionId/agents/:agentId` URL pathname.
 */
export function readProviderChildRouteFromPathname(
  pathname: string,
): { sessionId: string; agentId: string } | null {
  const match = pathname.match(
    /(?:^|\/)projects\/[^/]+\/sessions\/([^/]+)\/agents\/([^/]+)(?:\/|$)/,
  );
  if (!match?.[1] || !match[2]) return null;
  try {
    return {
      sessionId: decodeURIComponent(match[1]),
      agentId: decodeURIComponent(match[2]),
    };
  } catch {
    return { sessionId: match[1], agentId: match[2] };
  }
}

/**
 * Nest v0 `created_session` children one level under their visible creator
 * across sidebar sections.
 *
 * Rules (strict 1-level nesting cap, O(N) iterative, cycle-safe):
 * - When `enabled` is false, all section lists are returned untouched.
 * - Starred and boss sessions, and those listed under a boss, always stay in
 *   their own section (never hidden or nested here). All but a boss may still
 *   act as visible parents: what a boss holds is its roster, so a session taken
 *   off it does not return as something the boss created.
 * - A non-starred session whose `createdBySessionId` is absent, reflexive, or
 *   not present in any visible sidebar section stays top-level.
 * - Any cycle in `createdBySessionId` pointers (`A -> B -> A`, etc.) forces
 *   every member of the cycle to stay top-level so no session can vanish.
 * - Deeper acyclic chains (`A -> B -> C`) flatten to the nearest top-level
 *   ancestor (`B` and `C` both nest one level under `A`), capping depth at 1.
 * - Nested children are sorted active-first (approval/question -> in-turn /
 *   waiting -> unread -> idle, then `updatedAt` desc within each tier).
 */
export function nestCreatedSidebarSessions<T extends SidebarNestableSession>(
  sections: SidebarSessionSections<T>,
  enabled: boolean,
): NestedSidebarSessionSections<T> {
  if (!enabled) {
    return {
      ...sections,
      createdChildrenByParentId: EMPTY_CHILDREN_MAP,
      parentIdByChildId: EMPTY_PARENT_MAP,
    };
  }

  const sessionsById = new Map<string, T>();
  const fixedIds = new Set<string>();
  const register = (list: readonly T[], isFixedList = false) => {
    for (const session of list) {
      if (!sessionsById.has(session.id)) {
        sessionsById.set(session.id, session);
      }
      if (isFixedList || session.isStarred) {
        fixedIds.add(session.id);
      }
    }
  };

  register(sections.starred, true);
  for (const [key, list] of Object.entries(sections.groupSessionLists)) {
    register(
      list,
      key === BOSS_SECTION_KEY || key.startsWith(BOSS_MEMBERS_PREFIX),
    );
  }
  register(sections.recent);
  register(sections.older);

  const bossIds = new Set(
    sections.groupSessionLists[BOSS_SECTION_KEY]?.map(({ id }) => id),
  );
  const visibleCreator = (id: string): string | undefined => {
    const creator = sessionsById.get(id)?.createdBySessionId;
    return creator && !bossIds.has(creator) && sessionsById.has(creator)
      ? creator
      : undefined;
  };

  // `null` = confirmed top-level; `string` = top-level ancestor id to nest under.
  const resolvedParent = new Map<string, string | null>();

  // Detect raw creator cycles first (ignoring starred stops) so a starred node
  // in a cycle never lets another member of that cycle nest beneath it.
  const cycleVisitState = new Map<string, "visiting" | "done">();
  for (const startId of sessionsById.keys()) {
    if (cycleVisitState.has(startId)) continue;
    const rawPath: string[] = [];
    const rawIndex = new Map<string, number>();
    let node: string | undefined = startId;
    while (node !== undefined) {
      if (cycleVisitState.get(node) === "done") break;
      const hit = rawIndex.get(node);
      if (hit !== undefined) {
        for (let i = hit; i < rawPath.length; i += 1) {
          const cycleNode = rawPath[i];
          if (cycleNode !== undefined) resolvedParent.set(cycleNode, null);
        }
        break;
      }
      rawIndex.set(node, rawPath.length);
      rawPath.push(node);
      cycleVisitState.set(node, "visiting");
      const next = visibleCreator(node);
      node = next !== node ? next : undefined;
    }
    for (const visited of rawPath) {
      cycleVisitState.set(visited, "done");
    }
  }

  for (const sessionId of sessionsById.keys()) {
    if (resolvedParent.has(sessionId)) continue;

    const path: string[] = [];
    const visitingIndex = new Map<string, number>();
    let current: string | undefined = sessionId;

    while (current !== undefined) {
      if (resolvedParent.has(current)) {
        const existing = resolvedParent.get(current) ?? null;
        const root = existing === null ? current : existing;
        for (const nodeId of path) {
          resolvedParent.set(nodeId, root);
        }
        break;
      }

      const cycleStart = visitingIndex.get(current);
      if (cycleStart !== undefined) {
        for (let i = cycleStart; i < path.length; i += 1) {
          const cycleNode = path[i];
          if (cycleNode !== undefined) {
            resolvedParent.set(cycleNode, null);
          }
        }
        const cycleEntry = path[cycleStart];
        if (cycleEntry !== undefined) {
          for (let i = 0; i < cycleStart; i += 1) {
            const prefixNode = path[i];
            if (prefixNode !== undefined) {
              resolvedParent.set(prefixNode, cycleEntry);
            }
          }
        }
        break;
      }

      const creatorId = visibleCreator(current);
      if (fixedIds.has(current) || !creatorId || creatorId === current) {
        resolvedParent.set(current, null);
        for (const nodeId of path) {
          resolvedParent.set(nodeId, current);
        }
        break;
      }

      visitingIndex.set(current, path.length);
      path.push(current);
      current = creatorId;
    }
  }

  const createdChildrenByParentId = new Map<string, T[]>();
  const parentIdByChildId = new Map<string, string>();

  for (const [sessionId, parentId] of resolvedParent) {
    if (parentId === null) continue;
    const child = sessionsById.get(sessionId);
    if (!child) continue;
    parentIdByChildId.set(sessionId, parentId);
    const siblings = createdChildrenByParentId.get(parentId);
    if (siblings) {
      siblings.push(child);
    } else {
      createdChildrenByParentId.set(parentId, [child]);
    }
  }

  if (parentIdByChildId.size === 0) {
    return {
      ...sections,
      createdChildrenByParentId: EMPTY_CHILDREN_MAP,
      parentIdByChildId: EMPTY_PARENT_MAP,
    };
  }

  for (const siblings of createdChildrenByParentId.values()) {
    siblings.sort(compareNestedCreatedSessions);
  }

  const keepTopLevel = (list: readonly T[]) =>
    list.filter((session) => !parentIdByChildId.has(session.id));

  const nextGroupSessionLists: Record<string, readonly T[]> = {};
  for (const [key, list] of Object.entries(sections.groupSessionLists)) {
    nextGroupSessionLists[key] = keepTopLevel(list);
  }

  return {
    starred: sections.starred,
    recent: keepTopLevel(sections.recent),
    older: keepTopLevel(sections.older),
    groupSessionLists: nextGroupSessionLists,
    createdChildrenByParentId,
    parentIdByChildId,
  };
}
