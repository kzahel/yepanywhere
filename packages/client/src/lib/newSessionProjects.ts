import type { Project } from "../types";
import { normalizePathSeparators, shortenPath } from "./text";

export const QUICK_PROJECT_COUNT = 50;
export const PROJECT_SUGGESTION_COUNT = 50;

function getProjectSortValue(project: Project): number {
  return project.lastActivity ? new Date(project.lastActivity).getTime() : 0;
}

export function sortProjectsForChooser(
  projects: readonly Project[],
  recentProjectIds: readonly string[] = [],
): Project[] {
  const recentRanks = new Map(
    recentProjectIds.map((projectId, index) => [projectId, index]),
  );

  return [...projects].sort((a, b) => {
    const recentRankA = recentRanks.get(a.id) ?? Number.POSITIVE_INFINITY;
    const recentRankB = recentRanks.get(b.id) ?? Number.POSITIVE_INFINITY;
    if (recentRankA !== recentRankB) return recentRankA - recentRankB;

    const activityDiff = getProjectSortValue(b) - getProjectSortValue(a);
    if (activityDiff !== 0) return activityDiff;
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) return nameDiff;
    return a.path.localeCompare(b.path);
  });
}

export function normalizeProjectInput(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > 1 && /[/\\]$/.test(trimmed)) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

export function projectDisplayPath(
  project: Pick<Project, "path" | "displayPath">,
): string;
export function projectDisplayPath(
  project: Pick<Project, "path" | "displayPath"> | null | undefined,
): string | undefined;
export function projectDisplayPath(
  project: Pick<Project, "path" | "displayPath"> | null | undefined,
): string | undefined {
  return project ? (project.displayPath ?? project.path) : undefined;
}

function projectSearchPaths(
  project: Pick<Project, "path" | "displayPath" | "resolvedPath">,
): string[] {
  const paths = [project.path];
  if (project.displayPath && project.displayPath !== project.path) {
    paths.push(project.displayPath);
  }
  if (
    project.resolvedPath &&
    project.resolvedPath !== project.path &&
    project.resolvedPath !== project.displayPath
  ) {
    paths.push(project.resolvedPath);
  }
  return paths;
}

export function matchesProjectQuery(project: Project, query: string): boolean {
  const normalizedQuery = normalizePathSeparators(query).toLowerCase();
  if (project.name.toLowerCase().includes(normalizedQuery)) return true;
  return projectSearchPaths(project).some(
    (candidatePath) =>
      normalizePathSeparators(candidatePath)
        .toLowerCase()
        .includes(normalizedQuery) ||
      shortenPath(candidatePath).toLowerCase().includes(normalizedQuery),
  );
}

export function findProjectByInput(
  projects: readonly Project[],
  candidate: string,
): Project | null {
  const normalizedCandidate = normalizeProjectInput(candidate);
  if (!normalizedCandidate) return null;

  const exactPathMatch = projects.find(
    (project) => project.path === normalizedCandidate,
  );
  if (exactPathMatch) return exactPathMatch;

  const aliasMatches = projects.filter(
    (project) =>
      project.displayPath === normalizedCandidate ||
      project.resolvedPath === normalizedCandidate,
  );
  if (aliasMatches.length === 1) {
    return aliasMatches[0] ?? null;
  }

  if (normalizedCandidate === "~" || /^~[/\\]/.test(normalizedCandidate)) {
    const tildeCandidate = normalizePathSeparators(normalizedCandidate);
    const shortenedMatches = projects.filter((project) =>
      projectSearchPaths(project).some(
        (candidatePath) => shortenPath(candidatePath) === tildeCandidate,
      ),
    );
    if (shortenedMatches.length === 1) {
      return shortenedMatches[0] ?? null;
    }
  }

  const exactNameMatches = projects.filter(
    (project) =>
      project.name.toLowerCase() === normalizedCandidate.toLowerCase(),
  );
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0] ?? null;
  }

  return null;
}
