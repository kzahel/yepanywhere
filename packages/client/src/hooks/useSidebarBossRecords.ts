import { useMemo } from "react";
import { useSessionRecordsById } from "../lib/clientSummaryStore";
import { useProjectBosses } from "./useProjectBosses";

/** Each boss and each session under one, to that boss, with their rows. */
export function useSidebarBossRecords() {
  const { bosses, members: bossMembers } = useProjectBosses();
  const bossOf = useMemo(() => {
    const bossByProject = new Map(
      bosses.map(({ projectId, sessionId }) => [projectId, sessionId]),
    );
    const result = new Map(
      bosses.map(({ sessionId }) => [sessionId, sessionId]),
    );
    for (const { projectId, sessionId } of bossMembers) {
      const boss = bossByProject.get(projectId);
      if (boss) result.set(sessionId, boss);
    }
    return result;
  }, [bosses, bossMembers]);

  const bossRecords = useSessionRecordsById(bossOf);

  return { bossOf, bossRecords };
}
