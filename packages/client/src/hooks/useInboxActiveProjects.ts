import { useMemo } from "react";
import { useInboxContext } from "../contexts/InboxContext";
import {
  collectInboxProjects,
  type InboxProjectOption,
} from "../lib/inboxFilters";
import type { Project } from "../types";

/** Projects offered at once; the Project dropdown lists the rest. */
const MAX_ACTIVE_PROJECTS = 8;

/**
 * Projects with rows in the loaded Inbox tiers, before any view filter, so
 * choosing one keeps the others on offer. An idle parent alone does not count:
 * it is shown only above its children, so choosing its project would show
 * nothing. Empty without `projects`, where there is no project to choose.
 */
export function useInboxActiveProjects({
  projects,
  projectId,
}: {
  projects: readonly Project[] | undefined;
  projectId: string | undefined;
}): InboxProjectOption[] {
  const { needsAttention, active, recentActivity, unread8h, unread24h } =
    useInboxContext();
  return useMemo(() => {
    if (!projects?.length) return [];
    const selected = projectId
      ? {
          id: projectId,
          name: projects.find(({ id }) => id === projectId)?.name ?? projectId,
        }
      : undefined;
    return collectInboxProjects(
      [
        ...needsAttention,
        ...active,
        ...recentActivity,
        ...unread8h,
        ...unread24h,
      ],
      selected,
      MAX_ACTIVE_PROJECTS,
    );
  }, [
    projects,
    projectId,
    needsAttention,
    active,
    recentActivity,
    unread8h,
    unread24h,
  ]);
}
