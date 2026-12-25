import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ISessionReader } from "../sessions/types.js";
import type { SessionSummary } from "../supervisor/types.js";
import {
  toCachedSummary,
  toEmptyCachedSummary,
  toSessionSummary,
} from "./cached-summary-projection.js";
import type {
  CachedSessionSummary,
  SessionIndexState,
} from "./session-index-types.js";
import type { SessionIndexListOptions } from "./types.js";

/** Work one full validation did, counted as it goes. */
export interface FullValidationCounts {
  statCalls: number;
  parseCalls: number;
  totalFiles: number;
  cacheHits: number;
  cacheMissBytes: number;
}

interface ValidatedFile {
  sessionId: string;
  filePath: string;
  sharedFilePath?: boolean;
}

const STAT_BATCH = 100;

/** Whether a freshly read summary falls inside the requested window. */
export function isActive(
  summary: SessionSummary,
  options?: SessionIndexListOptions,
): boolean {
  return (
    options?.activeAfterMs === undefined ||
    Date.parse(summary.updatedAt) >= options.activeAfterMs
  );
}

/** Unlike `isActive`, a cached date that does not parse stays listed. */
export function isCachedInactive(
  cached: CachedSessionSummary,
  options?: SessionIndexListOptions,
): boolean {
  return (
    options?.activeAfterMs !== undefined &&
    Date.parse(cached.updatedAt) < options.activeAfterMs
  );
}

/**
 * Enumerate session files — delegate to reader if it supports custom
 * enumeration (e.g., a shared tree whose session IDs are not file names),
 * otherwise use default JSONL filename-based discovery.
 */
export async function listValidatedFiles(
  sessionDir: string,
  reader: ISessionReader,
  options?: SessionIndexListOptions,
): Promise<ValidatedFile[]> {
  if (reader.listSessionFiles)
    return await reader.listSessionFiles(sessionDir, options);
  const files = await fs.readdir(sessionDir);
  return files
    .filter((f) => f.endsWith(".jsonl") && !f.startsWith("agent-"))
    .map((f) => ({
      sessionId: f.replace(".jsonl", ""),
      filePath: path.join(sessionDir, f),
    }));
}

/** Each file's stats, by position; null for a shared or missing file. */
export async function statSessionFiles(
  sessionFiles: readonly ValidatedFile[],
  counts: FullValidationCounts,
): Promise<(Stats | null)[]> {
  const allStats: (Stats | null)[] = Array.from({
    length: sessionFiles.length,
  });
  for (let b = 0; b < sessionFiles.length; b += STAT_BATCH) {
    const end = Math.min(b + STAT_BATCH, sessionFiles.length);
    const batch = await Promise.all(
      sessionFiles.slice(b, end).map((f) => {
        // A shared container file (e.g. a provider database) is not
        // statted: its mtime/size cannot validate individual sessions.
        if (f.sharedFilePath) return Promise.resolve(null);
        counts.statCalls += 1;
        return fs.stat(f.filePath).catch(() => null);
      }),
    );
    for (let j = 0; j < batch.length; j++) {
      allStats[b + j] = batch[j] ?? null;
    }
  }
  return allStats;
}

/**
 * Validate a session in a shared container through the reader's own cheap
 * change check (e.g. a DB row's updated-time + message count). Stat-based
 * comparison can never hit for these entries — the container's mtime moves on
 * any write while the cached mtime/size are row-derived — which made every
 * full validation re-summarize every DB session.
 *
 * `summary` is the row to list, if any; `changed` says the index was written.
 */
export async function validateSharedSession(
  index: SessionIndexState,
  sessionId: string,
  projectId: UrlProjectId,
  reader: ISessionReader,
  counts: FullValidationCounts,
  options?: SessionIndexListOptions,
): Promise<{ summary?: SessionSummary; changed: boolean }> {
  const cached = index.sessions[sessionId];
  const changed = await reader.getSessionSummaryIfChanged(
    sessionId,
    projectId,
    cached?.fileMtime ?? -1,
    cached?.indexedBytes ?? -1,
  );
  if (changed) {
    counts.parseCalls += 1;
    index.sessions[sessionId] = toCachedSummary(
      changed.summary,
      changed.mtime,
      changed.size,
    );
    return isActive(changed.summary, options)
      ? { summary: changed.summary, changed: true }
      : { changed: true };
  }
  if (cached) {
    counts.cacheHits += 1;
    if (cached.isEmpty || isCachedInactive(cached, options))
      return { changed: false };
    return {
      summary: toSessionSummary(sessionId, cached, projectId),
      changed: false,
    };
  }
  // Unknown session that yields no summary (e.g. still empty): cache
  // the emptiness so later validations stay row-level cheap.
  index.sessions[sessionId] = toEmptyCachedSummary(-1, -1);
  return { changed: true };
}
