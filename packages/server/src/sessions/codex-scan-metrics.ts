import {
  type CodexRolloutDiscoveryStats,
  createCodexRolloutDiscoveryStats,
} from "./codex-discovery.js";

type CodexSessionReaderScanCacheStatus = "hit" | "in-flight" | "miss";

export interface CodexSessionReaderScanMetrics {
  sessionsDir: string;
  projectPath?: string;
  activeAfterMs?: number;
  cacheKey: string;
  sharedCacheStatus: CodexSessionReaderScanCacheStatus;
  durationMs: number;
  sessionsDirExists: boolean;
  directoriesVisited: number;
  directoryReadErrors: number;
  rolloutFilesFound: number;
  rolloutFilesAfterPrecedence: number;
  plainRolloutFiles: number;
  compressedRolloutFiles: number;
  precedenceSkippedCompressed: number;
  sessionsParsed: number;
  failedFiles: number;
  subagentSessionsSkipped: number;
  sessionsReturned: number;
  discovery: CodexRolloutDiscoveryStats;
}

export function createCodexSessionReaderScanMetrics(options: {
  sessionsDir: string;
  projectPath?: string;
  activeAfterMs?: number;
  cacheKey: string;
  sharedCacheStatus: CodexSessionReaderScanCacheStatus;
}): CodexSessionReaderScanMetrics {
  return {
    sessionsDir: options.sessionsDir,
    ...(options.projectPath ? { projectPath: options.projectPath } : {}),
    ...(options.activeAfterMs !== undefined
      ? { activeAfterMs: options.activeAfterMs }
      : {}),
    cacheKey: options.cacheKey,
    sharedCacheStatus: options.sharedCacheStatus,
    durationMs: 0,
    sessionsDirExists: false,
    directoriesVisited: 0,
    directoryReadErrors: 0,
    rolloutFilesFound: 0,
    rolloutFilesAfterPrecedence: 0,
    plainRolloutFiles: 0,
    compressedRolloutFiles: 0,
    precedenceSkippedCompressed: 0,
    sessionsParsed: 0,
    failedFiles: 0,
    subagentSessionsSkipped: 0,
    sessionsReturned: 0,
    discovery: createCodexRolloutDiscoveryStats(),
  };
}

export function cloneCodexSessionReaderScanMetrics(
  metrics: CodexSessionReaderScanMetrics,
): CodexSessionReaderScanMetrics {
  return {
    ...metrics,
    discovery: { ...metrics.discovery },
  };
}
