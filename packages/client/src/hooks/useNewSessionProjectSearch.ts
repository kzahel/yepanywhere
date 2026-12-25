import { fromUrlProjectId, isUrlProjectId } from "@yep-anywhere/shared";
import { useMemo, useState } from "react";
import {
  findProjectByInput,
  matchesProjectQuery,
  normalizeProjectInput,
  PROJECT_SUGGESTION_COUNT,
  projectDisplayPath,
  QUICK_PROJECT_COUNT,
  sortProjectsForChooser,
} from "../lib/newSessionProjects";
import { isAbsoluteLikePath } from "../lib/text";
import type { Project } from "../types";

/**
 * The New Session form's project search text and what it matches: the typed
 * query (empty while the text only repeats the committed selection), the
 * exact match and the suggestions.
 */
export function useNewSessionProjectSearch({
  projectId,
  selectedProject,
  projects,
  recentProjectIds,
}: {
  projectId: string | undefined;
  selectedProject: Project | null | undefined;
  projects: Project[];
  recentProjectIds: string[];
}) {
  const requestedProjectPath = useMemo(() => {
    if (!projectId || !isUrlProjectId(projectId)) return "";
    try {
      const path = fromUrlProjectId(projectId);
      return isAbsoluteLikePath(path) ? path : "";
    } catch {
      return "";
    }
  }, [projectId]);
  const [projectInput, setProjectInput] = useState(
    () => selectedProject?.path ?? requestedProjectPath,
  );
  const sortedProjects = useMemo(
    () => sortProjectsForChooser(projects, recentProjectIds),
    [projects, recentProjectIds],
  );
  const quickProjects = useMemo(
    () => sortedProjects.slice(0, QUICK_PROJECT_COUNT),
    [sortedProjects],
  );
  const normalizedProjectInput = normalizeProjectInput(projectInput);
  const normalizedSelectedProjectPath = normalizeProjectInput(
    projectDisplayPath(selectedProject) ?? requestedProjectPath,
  );
  const isProjectInputCommittedSelection =
    Boolean(normalizedProjectInput) &&
    Boolean(normalizedSelectedProjectPath) &&
    normalizedProjectInput === normalizedSelectedProjectPath;
  const activeProjectSearchQuery = isProjectInputCommittedSelection
    ? ""
    : normalizedProjectInput;
  const exactProjectMatch = useMemo(
    () => findProjectByInput(projects, activeProjectSearchQuery),
    [activeProjectSearchQuery, projects],
  );
  const projectMatches = useMemo(() => {
    if (!activeProjectSearchQuery) {
      return sortedProjects;
    }

    return sortedProjects.filter((project) =>
      matchesProjectQuery(project, activeProjectSearchQuery),
    );
  }, [activeProjectSearchQuery, sortedProjects]);
  const projectSuggestions = useMemo(() => {
    const source = activeProjectSearchQuery ? projectMatches : quickProjects;
    return source.slice(0, PROJECT_SUGGESTION_COUNT);
  }, [activeProjectSearchQuery, projectMatches, quickProjects]);
  const hasCustomProjectPath =
    Boolean(activeProjectSearchQuery) && exactProjectMatch === null;
  return {
    requestedProjectPath,
    projectInput,
    setProjectInput,
    normalizedProjectInput,
    activeProjectSearchQuery,
    exactProjectMatch,
    projectSuggestions,
    hasCustomProjectPath,
  };
}

export type NewSessionProjectSearch = ReturnType<
  typeof useNewSessionProjectSearch
>;
