import * as fs from "node:fs";
import { join, relative } from "node:path";

export interface FileFingerprint {
  mtimeMs: number;
  size: number;
}

export interface FileTreeScanMetrics {
  directoriesVisited: number;
  filesScanned: number;
  directoryReadErrors: number;
  statFailures: number;
}

interface FileTreeScanScope {
  visitsDirectory(path: string): boolean;
  covers(path: string): boolean;
  markUnreadable(path: string): void;
}

interface FileTreeScanOptions {
  root: string;
  index: Map<string, FileFingerprint>;
  metrics: FileTreeScanMetrics;
  seenDirectories: Set<string>;
  recursive: boolean;
  isCurrent(): boolean;
  includesPath(path: string): boolean;
  scope?: FileTreeScanScope;
}

function isAbsent(error: unknown, target: string): boolean {
  const failure = error as NodeJS.ErrnoException | null;
  return (
    (failure?.code === "ENOENT" || failure?.code === "ENOTDIR") &&
    (!failure.path || relative(target, failure.path) === "")
  );
}

export async function scanFileTree({
  root,
  index,
  metrics,
  seenDirectories,
  recursive,
  isCurrent,
  includesPath,
  scope,
}: FileTreeScanOptions): Promise<boolean> {
  const pendingDirectories =
    !scope || scope.visitsDirectory(root) ? [root] : [];
  const statBatchSize = 64;
  while (pendingDirectories.length > 0) {
    if (!isCurrent()) return false;
    const dir = pendingDirectories.pop();
    if (!dir) break;
    metrics.directoriesVisited += 1;

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      metrics.directoryReadErrors += 1;
      if (scope && !isAbsent(error, dir)) scope.markUnreadable(dir);
      continue;
    }

    const files: string[] = [];
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (!includesPath(fullPath)) continue;
      if (entry.isDirectory()) {
        if (recursive && (!scope || scope.visitsDirectory(fullPath)))
          pendingDirectories.push(fullPath);
        seenDirectories.add(fullPath);
      } else if (!scope || scope.covers(fullPath)) files.push(fullPath);
    }

    for (let offset = 0; offset < files.length; offset += statBatchSize) {
      if (!isCurrent()) return false;
      const batch = files.slice(offset, offset + statBatchSize);
      metrics.filesScanned += batch.length;
      await Promise.all(
        batch.map(async (filePath) => {
          try {
            const stats = await fs.promises.stat(filePath);
            index.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size });
          } catch (error) {
            metrics.statFailures += 1;
            if (scope && !isAbsent(error, filePath))
              scope.markUnreadable(filePath);
          }
        }),
      );
    }
  }
  return true;
}
