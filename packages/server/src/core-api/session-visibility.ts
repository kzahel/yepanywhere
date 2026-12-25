import type { SessionApiPageQuery } from "../services/session-api-collection.js";
import type { ApiSession, PageQuery } from "./contracts.js";
import { projectVisible, type ApiPrincipal } from "./peer-policy.js";

/** Which catalog rows this caller may see under one request's project filter. */
export function sessionFilter(
  caller: ApiPrincipal,
  query: PageQuery,
): (session: ApiSession) => boolean {
  return (session) =>
    (projectVisible(caller, session.projectId) ||
      (caller.kind === "limited" &&
        session.createdByUser === caller.username)) &&
    (!query.projectId || query.projectId === session.projectId);
}

/** Drops ids listed under more than one project; neither row can be trusted. */
export function unambiguousSessions(sessions: ApiSession[]): ApiSession[] {
  const projectsById = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { id, projectId } of sessions) {
    const previous = projectsById.get(id);
    if (previous !== undefined && previous !== projectId) ambiguous.add(id);
    projectsById.set(id, projectId);
  }
  return sessions.filter((session) => !ambiguous.has(session.id));
}

/** The caller's scope as a paged source applies it. */
export function sessionPageScope(
  caller: ApiPrincipal,
  hidden: ReadonlySet<string> | undefined,
): Partial<SessionApiPageQuery> {
  if (caller.kind === "limited")
    return {
      visibleProjects: [
        ...caller.grants.viewProjects,
        ...caller.grants.joinProjects,
        ...caller.grants.newSessionProjects,
      ],
      pathAllowsProject: caller.grants.pathGrants?.length
        ? (projectId) => projectVisible(caller, projectId)
        : undefined,
      creator: caller.username,
      hiddenProjects: hidden && [...hidden],
    };
  if (caller.kind === "peer" && !caller.allProjects)
    return { visibleProjects: caller.projects };
  return {};
}
