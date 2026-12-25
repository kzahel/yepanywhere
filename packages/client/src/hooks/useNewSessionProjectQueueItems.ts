import { useMemo } from "react";
import { useActiveProjectSessionIds } from "../lib/clientSummaryStore";
import type { NewSessionProjectState } from "../lib/newSessionProjectState";
import { shouldShowProjectQueueAffordance } from "../lib/projectQueueVisibility";
import { useProjectQueues } from "./useProjectQueues";

/** The selected project's queue, and whether New Session offers to join it. */
export function useNewSessionProjectQueueItems({
  currentProjectSelection,
  projectQueueTargetProjectId,
}: Pick<
  NewSessionProjectState,
  "currentProjectSelection" | "projectQueueTargetProjectId"
>) {
  const projectQueueProjectIds = useMemo(
    () => (projectQueueTargetProjectId ? [projectQueueTargetProjectId] : []),
    [projectQueueTargetProjectId],
  );
  const projectQueues = useProjectQueues(projectQueueProjectIds);
  const activeProjectSessionIds = useActiveProjectSessionIds(
    projectQueueTargetProjectId,
  );
  const selectedProjectQueueItems = projectQueueTargetProjectId
    ? (projectQueues.queuesByProject[projectQueueTargetProjectId] ?? [])
    : [];
  const projectQueueItemCount = selectedProjectQueueItems.length;
  const projectQueueBlockingCount =
    currentProjectSelection?.projectQueueBlockingCount ?? null;
  const showProjectQueueAction = shouldShowProjectQueueAffordance({
    projectId: projectQueueTargetProjectId,
    activeProjectSessionIds,
    projectQueueBlockingCount,
    projectQueueItemCount,
  });
  return { projectQueues, selectedProjectQueueItems, showProjectQueueAction };
}
