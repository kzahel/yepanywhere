import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getLogger } from "../logging/logger.js";

const PROJECT_SCANNER_CACHE_FILE = "project-scanner-cache.json";

/** A top-level `indexes/` name the pre-SQLite JSON writer could have used. */
function isLegacyScopeFileName(name: string): boolean {
  return name.endsWith(".json") && name !== PROJECT_SCANNER_CACHE_FILE;
}

/** `<scope>.json.tmp-<pid>-<time>-<random>` left by an interrupted write. */
function isLegacyScopeTempFileName(name: string): boolean {
  const marker = name.lastIndexOf(".json.tmp-");
  return (
    marker > 0 && isLegacyScopeFileName(name.slice(0, marker + ".json".length))
  );
}

/** `<scope>.json.lock` directory left by a crashed writer. */
function isLegacyScopeLockName(name: string): boolean {
  return (
    name.endsWith(".json.lock") &&
    isLegacyScopeFileName(name.slice(0, -".lock".length))
  );
}

function isLegacySummaryScope(content: Buffer): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.toString("utf-8"));
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return false;
  const scope = parsed as Record<string, unknown>;
  return (
    typeof scope.version === "number" &&
    typeof scope.projectId === "string" &&
    typeof scope.sessions === "object" &&
    scope.sessions !== null &&
    !Array.isArray(scope.sessions)
  );
}

/**
 * Delete the JSON summary scopes and writer leftovers that predate SQLite.
 *
 * No import marker is needed: summaries are a cache rebuildable from
 * provider transcripts, and the database is now required, so this JSON is
 * never read again. The directory also holds live non-summary state (the
 * project scanner cache, `git-untracked/`, `session-discovery/`, the file
 * completion repository), so only top-level entries that are recognizably
 * legacy summary scopes are removed.
 */
export async function removeLegacySummaryFiles(dataDir: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let removedCount = 0;
  let removedBytes = 0;
  for (const entry of entries) {
    const entryPath = path.join(dataDir, entry.name);
    if (entry.isFile() && isLegacyScopeFileName(entry.name)) {
      // One file at a time: some scopes are several megabytes.
      let content: Buffer;
      try {
        content = await fs.readFile(entryPath);
      } catch {
        continue;
      }
      if (!isLegacySummaryScope(content)) continue;
      await fs.rm(entryPath, { force: true });
      removedCount += 1;
      removedBytes += content.byteLength;
    } else if (entry.isFile() && isLegacyScopeTempFileName(entry.name)) {
      const size = await fs
        .stat(entryPath)
        .then((stats) => stats.size)
        .catch(() => 0);
      await fs.rm(entryPath, { force: true });
      removedCount += 1;
      removedBytes += size;
    } else if (entry.isDirectory() && isLegacyScopeLockName(entry.name)) {
      await fs.rm(entryPath, { recursive: true, force: true });
      removedCount += 1;
    }
  }
  if (removedCount > 0) {
    getLogger().info(
      `[SessionIndexService] Removed ${removedCount} legacy JSON summary entries (${removedBytes} bytes) from ${dataDir}`,
    );
  }
}
