import { useCallback, useMemo, useState } from "react";
import type {
  NestedSidebarSessionSections,
  SidebarNestableSession,
} from "../components/sidebarCreatedSessionNesting";
import { groupSidebarDuplicateSessions } from "../components/sidebarDuplicateSessions";

/**
 * Splits the recent and older rows into those shown and the duplicate titles
 * folded behind a toggle, and owns whether each fold is open.
 */
export function useSidebarDisplayedSessions({
  nestedSections,
  bossIds,
  currentSessionId,
  projectQueuedSessionIds,
  sidebarDuplicateHidingEnabled,
}: {
  nestedSections: NestedSidebarSessionSections<SidebarNestableSession>;
  /** Bosses hold other sessions' rows, so no duplicate title folds one away. */
  bossIds: ReadonlySet<string>;
  currentSessionId: string | undefined;
  projectQueuedSessionIds: ReadonlySet<string>;
  sidebarDuplicateHidingEnabled: boolean;
}) {
  // Duplicate-title hiding is fail-open (see sidebarDuplicateSessions.ts).
  const [showHiddenRecent, setShowHiddenRecent] = useState(false);
  const [showHiddenOlder, setShowHiddenOlder] = useState(false);
  const effectiveCurrentSessionId =
    (currentSessionId
      ? nestedSections.parentIdByChildId.get(currentSessionId)
      : undefined) ?? currentSessionId;
  const parentsWithProtectedChildren = useMemo(() => {
    const ids = new Set(bossIds);
    for (const [
      parentId,
      children,
    ] of nestedSections.createdChildrenByParentId) {
      if (
        children.some(
          (child) =>
            Boolean(child.pendingInputType) ||
            child.activity === "in-turn" ||
            child.activity === "waiting-input" ||
            child.ownership?.owner === "self" ||
            projectQueuedSessionIds.has(child.id),
        )
      ) {
        ids.add(parentId);
      }
    }
    return ids;
  }, [
    bossIds,
    nestedSections.createdChildrenByParentId,
    projectQueuedSessionIds,
  ]);
  const groupDuplicateSessions = useCallback(
    (sessions: readonly SidebarNestableSession[]) =>
      groupSidebarDuplicateSessions(
        sessions,
        effectiveCurrentSessionId,
        projectQueuedSessionIds,
        parentsWithProtectedChildren,
      ),
    [
      effectiveCurrentSessionId,
      parentsWithProtectedChildren,
      projectQueuedSessionIds,
    ],
  );

  const { visibleRecent, hiddenRecent } = useMemo(() => {
    if (!sidebarDuplicateHidingEnabled) {
      return { visibleRecent: nestedSections.recent, hiddenRecent: [] };
    }
    const { visible, hidden } = groupDuplicateSessions(nestedSections.recent);
    return { visibleRecent: visible, hiddenRecent: hidden };
  }, [
    groupDuplicateSessions,
    nestedSections.recent,
    sidebarDuplicateHidingEnabled,
  ]);

  const { visibleOlder, hiddenOlder } = useMemo(() => {
    if (!sidebarDuplicateHidingEnabled) {
      return { visibleOlder: nestedSections.older, hiddenOlder: [] };
    }
    const { visible, hidden } = groupDuplicateSessions(nestedSections.older);
    return { visibleOlder: visible, hiddenOlder: hidden };
  }, [
    groupDuplicateSessions,
    nestedSections.older,
    sidebarDuplicateHidingEnabled,
  ]);

  const displayed = {
    ...nestedSections.groupSessionLists,
    starred: nestedSections.starred,
    recent: visibleRecent,
    hiddenRecent,
    older: visibleOlder,
    hiddenOlder,
  };

  return {
    effectiveCurrentSessionId,
    displayed,
    showHiddenRecent,
    setShowHiddenRecent,
    showHiddenOlder,
    setShowHiddenOlder,
  };
}
