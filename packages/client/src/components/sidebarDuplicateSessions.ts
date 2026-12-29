import type { ListedSessionItem } from "../lib/sessionCollectionRecords";

/**
 * Live sessions must remain visible even when another row shares their title.
 * Activity affects badges and duplicate protection, never sidebar chronology.
 */
function isActiveSession(session: ListedSessionItem): boolean {
  return session.activity === "in-turn" || session.activity === "waiting-input";
}

function duplicateGroupingTitle(session: ListedSessionItem): string {
  return (
    session.customTitle ??
    session.fullTitle ??
    session.title ??
    session.initialPrompt ??
    ""
  );
}

function duplicateGroupingKey(session: ListedSessionItem): string | null {
  const title = duplicateGroupingTitle(session).trim();
  if (!title) return null;
  const normalizedTitle = title.replace(/\s+/g, " ").toLowerCase();
  return `${session.provider || "unknown"}|${session.projectId}|${normalizedTitle}`;
}

function updatedAtMs(session: ListedSessionItem): number {
  return new Date(session.updatedAt).getTime();
}

function duplicateRepresentativeRank(session: ListedSessionItem): number {
  if (session.isArchived) return 0;
  if (session.isStarred) return 3;
  if (session.ownership?.owner === "external") return 2;
  return 1;
}

function compareDuplicateRepresentative(
  a: ListedSessionItem,
  b: ListedSessionItem,
): number {
  const rankDiff =
    duplicateRepresentativeRank(b) - duplicateRepresentativeRank(a);
  if (rankDiff !== 0) return rankDiff;
  const messageCountDiff = (b.messageCount || 0) - (a.messageCount || 0);
  if (messageCountDiff !== 0) return messageCountDiff;
  return updatedAtMs(b) - updatedAtMs(a);
}

/**
 * Client-side duplicate-title hiding is deliberately fail-open. It only
 * hides unrelated exact-title idle rows when a user-facing representative is
 * also visible in this section.
 */
export function groupSidebarDuplicateSessions<T extends ListedSessionItem>(
  sessions: readonly T[],
  currentSessionId: string | undefined,
  projectQueuedSessionIds: ReadonlySet<string>,
  protectedSessionIds?: ReadonlySet<string>,
): { visible: T[]; hidden: T[] } {
  const groups = new Map<string, T[]>();
  for (const s of sessions) {
    const key = duplicateGroupingKey(s);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(s);
  }

  const visibleIds = new Set<string>();
  const hidden: ListedSessionItem[] = [];
  for (const s of sessions) {
    const key = duplicateGroupingKey(s);
    const group = key ? groups.get(key) : undefined;
    if (!group || group.length === 1) {
      visibleIds.add(s.id);
    }
  }

  for (const arr of groups.values()) {
    if (arr.length <= 1) continue;

    const groupSessionIds = new Set(arr.map((session) => session.id));
    const sourceIdsInGroup = new Set(
      arr.flatMap((session) =>
        [session.parentSessionId, session.forkedFromSessionId].filter(
          (id): id is string =>
            typeof id === "string" && groupSessionIds.has(id),
        ),
      ),
    );
    const protectedRows = arr.filter(
      (session) =>
        session.id === currentSessionId ||
        isActiveSession(session) ||
        projectQueuedSessionIds.has(session.id) ||
        protectedSessionIds?.has(session.id) === true ||
        session.ownership?.owner === "self" ||
        Boolean(session.parentSessionId) ||
        Boolean(session.forkedFromSessionId) ||
        sourceIdsInGroup.has(session.id),
    );
    for (const session of protectedRows) {
      visibleIds.add(session.id);
    }

    const hidable = arr.filter((session) => !visibleIds.has(session.id));
    if (hidable.length <= 1) {
      for (const session of hidable) {
        visibleIds.add(session.id);
      }
      continue;
    }

    const sorted = [...hidable].sort(compareDuplicateRepresentative);
    const selected = sorted[0];
    if (!selected) continue;
    visibleIds.add(selected.id);
    hidden.push(...sorted.slice(1));
  }

  const visible = sessions.filter((session) => visibleIds.has(session.id));
  const hiddenIds = new Set(hidden.map((session) => session.id));
  return { visible, hidden: sessions.filter((s) => hiddenIds.has(s.id)) };
}
