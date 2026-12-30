/** A session page's router path under a (possibly remote) base path. */
export function sessionPagePath(
  basePath: string,
  projectId: string,
  sessionId: string,
): string {
  return `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}
