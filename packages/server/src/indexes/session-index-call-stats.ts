import { getLogger } from "../logging/logger.js";

const LOG_CACHE_PERF = process.env.SESSION_INDEX_LOG_PERF === "true";

export interface SessionIndexLargestCacheMiss {
  sessionId: string;
  filePath: string;
  size: number;
  mtime: number;
}

interface SessionIndexPerfDetails {
  scopeKey?: string;
  validationKey?: string;
  indexedSessions?: number;
  dirtySessions?: number;
  totalFiles?: number;
  cacheHits?: number;
  cacheMisses?: number;
  cacheMissBytes?: number;
  largestCacheMisses?: SessionIndexLargestCacheMiss[];
  /** Response served from the existing index while a background walk runs. */
  staleWhileRevalidate?: boolean;
  /** Full validation ran in the background, not on a request. */
  background?: boolean;
}

/** Counts how list requests were served and logs the slow ones. */
export class SessionIndexCallStats {
  readonly cacheStats = {
    requests: 0,
    fastHits: 0,
    incrementalRuns: 0,
    fullScans: 0,
    statCalls: 0,
    parseCalls: 0,
    totalDurationMs: 0,
  };

  recordCallStats(
    mode: "fast" | "incremental" | "full",
    durationMs: number,
    statCalls: number,
    parseCalls: number,
    sessionDir: string,
    details: SessionIndexPerfDetails = {},
  ): void {
    this.cacheStats.requests += 1;
    this.cacheStats.statCalls += statCalls;
    this.cacheStats.parseCalls += parseCalls;
    this.cacheStats.totalDurationMs += durationMs;

    if (mode === "fast") this.cacheStats.fastHits += 1;
    if (mode === "incremental") this.cacheStats.incrementalRuns += 1;
    if (mode === "full") this.cacheStats.fullScans += 1;

    if (LOG_CACHE_PERF || durationMs >= 250) {
      getLogger().info(
        {
          event: "session_index_perf",
          mode,
          sessionDir,
          durationMs,
          statCalls,
          parseCalls,
          ...details,
        },
        "SESSION_INDEX: performance",
      );
    }
  }
}
