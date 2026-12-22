import { useMemo } from "react";
import type { InboxItem } from "../api/inbox";
import { useInboxContext } from "../contexts/InboxContext";
import {
  collectInboxProjects,
  type InboxProjectOption,
} from "../lib/inboxFilters";
import { groupInboxSections } from "../lib/inboxHierarchy";
import { splitInboxSections } from "../lib/inboxSections";
import type { Project } from "../types";

/** Projects offered at once; the Project dropdown lists the rest. */
const MAX_ACTIVE_PROJECTS = 8;

/**
 * Projects with sessions in the loaded Inbox, before any view filter, so
 * choosing one keeps the others on offer. Grouped also counts the idle parents
 * it shows. Empty without `projects`, where there is no project to choose.
 */
export function useInboxActiveProjects({
  projects,
  projectId,
  grouped,
}: {
  projects: readonly Project[] | undefined;
  projectId: string | undefined;
  grouped: boolean;
}): InboxProjectOption[] {
  const {
    needsAttention,
    active,
    recentActivity,
    unread8h,
    unread24h,
    parents,
    hiddenChildCounts,
  } = useInboxContext();
  return useMemo(() => {
    if (!projects?.length) return [];
    const tiers = {
      needsAttention,
      active,
      recentActivity,
      unread8h,
      unread24h,
    };
    const rows: InboxItem[] = Object.values(tiers).flat();
    if (grouped) {
      const trees = groupInboxSections({
        sections: splitInboxSections(tiers),
        parents,
        hiddenChildCounts,
      });
      for (const tree of Object.values(trees).flat()) {
        if (tree.rootPromotedFromIdle) rows.push(tree.root);
      }
    }
    const selected = projectId
      ? {
          id: projectId,
          name: projects.find(({ id }) => id === projectId)?.name ?? projectId,
        }
      : undefined;
    return collectInboxProjects(rows, selected, MAX_ACTIVE_PROJECTS);
  }, [
    projects,
    projectId,
    grouped,
    needsAttention,
    active,
    recentActivity,
    unread8h,
    unread24h,
    parents,
    hiddenChildCounts,
  ]);
}
