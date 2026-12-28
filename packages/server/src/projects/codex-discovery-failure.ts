import { SqliteStatementCeilingError } from "../storage/sqlite.js";
import type { Project } from "../supervisor/types.js";

/**
 * Codex's contribution to a project scan. An unreadable Codex store must not
 * hide the projects other providers found, so its own last known projects
 * stand in for it and the caller hears of the failure.
 */
export function settledCodexProjects(
  result: PromiseSettledResult<Project[]>,
  sessionsDir: string,
  lastKnown: () => readonly Project[],
  onFailure?: (error: Error) => void,
): Project[] {
  if (result.status === "fulfilled") return result.value;
  const { reason } = result;
  if (reason instanceof SqliteStatementCeilingError) throw reason;
  onFailure?.(reason instanceof Error ? reason : new Error(String(reason)));
  return lastKnown().flatMap((project) => {
    const sessionCount = project.sessionCountsByProvider?.codex ?? 0;
    if (!sessionCount) return [];
    return [
      {
        id: project.id,
        path: project.path,
        name: project.name,
        sessionCount,
        sessionCountsByProvider: { codex: sessionCount },
        sessionDir: sessionsDir,
        activeOwnedCount: 0,
        activeExternalCount: 0,
        lastActivity: project.lastActivity,
        provider: "codex" as const,
      },
    ];
  });
}
