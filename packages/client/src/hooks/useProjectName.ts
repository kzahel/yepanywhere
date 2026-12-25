import { projectDisplayName } from "@yep-anywhere/shared";
import { useProjectCollectionRecords } from "../lib/clientSummaryStore";

/** Display names of the projects this client has already listed. */
export function useProjectName(): (projectId: string) => string {
  const projects = useProjectCollectionRecords();
  return (projectId) => {
    const project = projects.find(({ id }) => id === projectId);
    return project ? projectDisplayName(project) : "";
  };
}
