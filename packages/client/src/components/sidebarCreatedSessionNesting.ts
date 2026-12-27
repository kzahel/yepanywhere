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

/** Every listed session by id, and the ids that never leave their section. */
function indexSidebarSessions<T extends SidebarNestableSession>(
  sections: SidebarSessionSections<T>,
): { sessionsById: Map<string, T>; fixedIds: Set<string> } {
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
  return { sessionsById, fixedIds };
}

type VisibleCreator = (id: string) => string | undefined;
/** `null` = confirmed top-level; `string` = top-level ancestor to nest under. */
type ResolvedParents = Map<string, string | null>;

/**
 * Pin every member of a creator cycle to the top level. Starred stops are
 * ignored, so a starred node in a cycle never lets another member of that
 * cycle nest beneath it.
 */
function pinCreatorCycles(
  ids: Iterable<string>,
  visibleCreator: VisibleCreator,
  resolvedParent: ResolvedParents,
): void {
  const done = new Set<string>();
  for (const startId of ids) {
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let node: string | undefined = startId;
    while (node !== undefined && !done.has(node)) {
      const cycleStart = pathIndex.get(node);
      if (cycleStart !== undefined) {
        for (const member of path.slice(cycleStart)) {
          resolvedParent.set(member, null);
        }
        break;
      }
      pathIndex.set(node, path.length);
      path.push(node);
      const next = visibleCreator(node);
      node = next !== node ? next : undefined;
    }
    for (const visited of path) done.add(visited);
  }
}

/**
 * Flatten one session's creator chain onto its nearest top-level ancestor.
 * The chain ends because `pinCreatorCycles` already resolved every cycle.
 */
function resolveCreatorChain(
  startId: string,
  fixedIds: ReadonlySet<string>,
  visibleCreator: VisibleCreator,
  resolvedParent: ResolvedParents,
): void {
  const path: string[] = [];
  let current = startId;
  while (!resolvedParent.has(current)) {
    const creatorId = visibleCreator(current);
    if (fixedIds.has(current) || !creatorId || creatorId === current) {
      resolvedParent.set(current, null);
      break;
    }
    path.push(current);
    current = creatorId;
  }
  const root = resolvedParent.get(current) ?? current;
  for (const id of path) resolvedParent.set(id, root);
}

/** The resolved children under each parent, active-first. */
function groupCreatedChildren<T extends SidebarNestableSession>(
  resolvedParent: ResolvedParents,
  sessionsById: ReadonlyMap<string, T>,
): {
  createdChildrenByParentId: Map<string, T[]>;
  parentIdByChildId: Map<string, string>;
} {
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
  for (const siblings of createdChildrenByParentId.values()) {
    siblings.sort(compareNestedCreatedSessions);
  }
  return { createdChildrenByParentId, parentIdByChildId };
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

  const { sessionsById, fixedIds } = indexSidebarSessions(sections);
  const bossIds = new Set(
    sections.groupSessionLists[BOSS_SECTION_KEY]?.map(({ id }) => id),
  );
  // With nesting on, a boss files in an ordinary section: its members name it.
  for (const key of Object.keys(sections.groupSessionLists))
    if (key.startsWith(BOSS_MEMBERS_PREFIX)) {
      const id = key.slice(BOSS_MEMBERS_PREFIX.length);
      bossIds.add(id);
      fixedIds.add(id);
    }
  const visibleCreator: VisibleCreator = (id) => {
    const creator = sessionsById.get(id)?.createdBySessionId;
    return creator && !bossIds.has(creator) && sessionsById.has(creator)
      ? creator
      : undefined;
  };

  const resolvedParent: ResolvedParents = new Map();
  pinCreatorCycles(sessionsById.keys(), visibleCreator, resolvedParent);
  for (const sessionId of sessionsById.keys()) {
    resolveCreatorChain(sessionId, fixedIds, visibleCreator, resolvedParent);
  }
  const { createdChildrenByParentId, parentIdByChildId } = groupCreatedChildren(
    resolvedParent,
    sessionsById,
  );

  if (parentIdByChildId.size === 0) {
    return {
      ...sections,
      createdChildrenByParentId: EMPTY_CHILDREN_MAP,
      parentIdByChildId: EMPTY_PARENT_MAP,
    };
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
