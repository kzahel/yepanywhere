import { readdir, stat } from "node:fs/promises";
import type { ProviderName } from "@yep-anywhere/shared";
import type { Project } from "../supervisor/types.js";

export function addProviderSessionCount(
  project: Project,
  provider: ProviderName,
  count: number,
): void {
  project.sessionCount += count;
  project.sessionCountsByProvider = {
    ...project.sessionCountsByProvider,
    [provider]: (project.sessionCountsByProvider?.[provider] ?? 0) + count,
  };
}

export function latestActivity(
  current: string | null,
  next: string | null,
): string | null {
  if (!next) return current;
  if (!current) return next;
  return next > current ? next : current;
}

export function withProviderSessionCounts(project: Project): Project {
  return {
    ...project,
    sessionCountsByProvider: {
      ...project.sessionCountsByProvider,
      [project.provider]:
        project.sessionCountsByProvider?.[project.provider] ??
        project.sessionCount,
    },
  };
}

/** The transcripts directly in a Claude session directory, or null if gone. */
export async function sessionDirectoryFacts(
  dir: string,
): Promise<{ sessionCount: number; lastActivity: string } | null> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const dirStat = await stat(dir);
    return {
      sessionCount: entries.filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".jsonl") &&
          !entry.name.startsWith("agent-"),
      ).length,
      lastActivity: new Date(dirStat.mtimeMs).toISOString(),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
