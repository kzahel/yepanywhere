import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ISessionReader } from "../sessions/types.js";
import {
  toCachedSummary,
  toEmptyCachedSummary,
} from "./cached-summary-projection.js";
import type { SessionIndexDirtyState } from "./session-index-dirty-state.js";
import { getScopeKey } from "./session-index-keys.js";
import type { SessionIndexState } from "./session-index-types.js";
import type { SessionIndexWarmup } from "./session-index-warmup.js";

export async function applyIncrementalDirtyUpdates(
  dirtyState: SessionIndexDirtyState,
  warmup: SessionIndexWarmup,
  sessionDir: string,
  projectId: UrlProjectId,
  reader: ISessionReader,
  index: SessionIndexState,
): Promise<{ indexChanged: boolean; statCalls: number; parseCalls: number }> {
  const scopeKey = getScopeKey(sessionDir, reader);
  const dirty = dirtyState.dirtySessionsByDir.get(scopeKey);
  if (!dirty || dirty.size === 0) {
    return { indexChanged: false, statCalls: 0, parseCalls: 0 };
  }
  const observedDirtyRevision = dirtyState.getDirtyRevision(scopeKey);

  let indexChanged = false;
  let statCalls = 0;
  let parseCalls = 0;
  let warmupJobKey: string | null = null;
  let warmupJobCacheMissBytes = 0;
  const incrementalValidationKey = `${scopeKey}::incremental`;

  try {
    for (const sessionId of Array.from(dirty)) {
      const cached = index.sessions[sessionId];

      if (cached) {
        statCalls += 1;
        const changed = await reader.getSessionSummaryIfChanged(
          sessionId,
          projectId,
          cached.fileMtime,
          cached.indexedBytes,
        );
        if (!changed) continue;
        parseCalls += 1;
        index.sessions[sessionId] = toCachedSummary(
          changed.summary,
          changed.mtime,
          changed.size,
        );
        indexChanged = true;
        continue;
      }

      const filePath =
        (await reader.getSessionFilePath?.(sessionId)) ??
        path.join(sessionDir, `${sessionId}.jsonl`);
      let stats: Stats;
      try {
        stats = await fs.stat(filePath);
        statCalls += 1;
      } catch {
        if (index.sessions[sessionId]) {
          delete index.sessions[sessionId];
          indexChanged = true;
        }
        continue;
      }

      parseCalls += 1;
      warmupJobCacheMissBytes += stats.size;
      if (!warmupJobKey) {
        const job = warmup.startWarmupJob({
          scopeKey,
          validationKey: incrementalValidationKey,
          sessionDir,
          projectId,
        });
        warmupJobKey = job.key;
        warmup.updateWarmupJob(job.key, (current) => {
          current.totalFiles = dirty.size;
        });
      }
      warmup.updateWarmupJob(warmupJobKey, (current) => {
        current.cacheMisses += 1;
        current.cacheMissBytes = warmupJobCacheMissBytes;
      });

      const summary = await warmup.enqueueSummaryParse({
        sessionDir,
        projectId,
        reader,
        scopeKey,
        validationKey: warmupJobKey,
        sessionId,
        filePath,
        size: stats.size,
        mtime: stats.mtimeMs,
      });

      if (summary) {
        index.sessions[sessionId] = toCachedSummary(
          summary,
          stats.mtimeMs,
          stats.size,
        );
        indexChanged = true;
        continue;
      }

      index.sessions[sessionId] = toEmptyCachedSummary(
        stats.mtimeMs,
        stats.size,
      );
      indexChanged = true;
    }
  } catch (error) {
    if (warmupJobKey) {
      warmup.failWarmupJob(warmupJobKey, error);
    }
    throw error;
  }

  if (warmupJobKey) {
    warmup.completeWarmupJob(warmupJobKey);
  }
  if (dirtyState.getDirtyRevision(scopeKey) === observedDirtyRevision) {
    dirtyState.dirtySessionsByDir.delete(scopeKey);
  }
  return { indexChanged, statCalls, parseCalls };
}
