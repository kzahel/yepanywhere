import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SessionDiscoveryIndex } from "../indexes/SessionDiscoveryIndex.js";
import { getLogger } from "../logging/logger.js";
import {
  codexRolloutRepresentation,
  findCodexRolloutRepresentation,
  isCodexRolloutFileName,
  plainCodexRolloutPath,
  preferPlainCodexRollouts,
} from "../utils/codexRolloutFiles.js";
import { readCodexRolloutsInBatches } from "./codex-discovery.js";
import { withoutCodexPaths } from "./codex-read-metrics.js";
import {
  getCodexRolloutTreeEpoch,
  isCodexRolloutTreeEnumerationTrusted,
} from "./codex-rollout-tree-observation.js";
import {
  type CodexRootFileIndex,
  type CodexRootRead,
  codexRootFileIndex,
} from "./codex-root-file-index.js";
import {
  cloneCodexSessionReaderScanMetrics,
  type CodexSessionReaderScanMetrics,
  createCodexSessionReaderScanMetrics,
} from "./codex-scan-metrics.js";
import {
  type CodexScanOptions,
  type CodexSessionFile,
  CodexSessionMap,
  type CodexSharedScanCacheEntry,
  codexSharedScanCache,
  isNewerCodexSessionFile,
  visibleCodexSessions,
} from "./codex-shared-scan-cache.js";

/** How long an enumeration no live watcher vouches for stands in for a walk. */
export const CODEX_SCAN_CACHE_TTL_MS = 5000;

type FindCodexRolloutFiles = (
  dir: string,
  metrics?: CodexSessionReaderScanMetrics,
) => Promise<string[]>;

type ReadCodexSessionMeta = (
  filePath: string,
  options?: CodexScanOptions,
  metrics?: Pick<CodexSessionReaderScanMetrics, "discovery">,
) => Promise<CodexSessionFile | null>;

export interface CodexSessionEnumerationOptions {
  sessionsDir: string;
  projectPath?: string;
  discoveryIndex?: SessionDiscoveryIndex;
  slowLogThresholdMs: number;
  findRolloutFiles: FindCodexRolloutFiles;
  readSessionMeta: ReadCodexSessionMeta;
}

/**
 * Enumerates one sessions directory through the process-wide scan cache,
 * folding in watcher-reported changes instead of walking the tree again.
 */
export class CodexSessionEnumeration {
  private readonly sessionsDir: string;
  private readonly projectPath?: string;
  private readonly discoveryIndex?: SessionDiscoveryIndex;
  private readonly slowLogThresholdMs: number;
  private readonly findRolloutFiles: FindCodexRolloutFiles;
  private readonly readSessionMeta: ReadCodexSessionMeta;
  private lastScanMetrics: CodexSessionReaderScanMetrics | null = null;

  constructor(options: CodexSessionEnumerationOptions) {
    this.sessionsDir = options.sessionsDir;
    this.projectPath = options.projectPath;
    this.discoveryIndex = options.discoveryIndex;
    this.slowLogThresholdMs = options.slowLogThresholdMs;
    this.findRolloutFiles = options.findRolloutFiles;
    this.readSessionMeta = options.readSessionMeta;
  }

  getLastScanMetrics(): CodexSessionReaderScanMetrics | null {
    return this.lastScanMetrics
      ? cloneCodexSessionReaderScanMetrics(this.lastScanMetrics)
      : null;
  }

  /** The shared unfiltered enumeration as it stands; never reads storage. */
  current(): CodexSharedScanCacheEntry | undefined {
    return codexSharedScanCache
      .get(this.sessionsDir)
      ?.get(this.getSharedScanCacheKey());
  }

  discardCurrent(): void {
    codexSharedScanCache
      .get(this.sessionsDir)
      ?.delete(this.getSharedScanCacheKey());
  }

  /** Give exact point evidence a shared entry before any enumeration ran. */
  ensureCurrent(): void {
    let rootCache = codexSharedScanCache.get(this.sessionsDir);
    if (!rootCache) {
      rootCache = new Map();
      codexSharedScanCache.set(this.sessionsDir, rootCache);
    }
    const unfiltered = this.getSharedScanCacheKey();
    if (!rootCache.has(unfiltered)) {
      // Exact native point evidence is shared without certifying enumeration.
      rootCache.set(unfiltered, {
        sessions: new CodexSessionMap(),
        changedPaths: new Set(),
      });
    }
  }

  /**
   * Scan the sessions directory and find all session files.
   */
  async scanSessions(
    options?: CodexScanOptions,
  ): Promise<readonly CodexSessionFile[]> {
    const cacheKey = this.getSharedScanCacheKey(options);
    let rootCache = codexSharedScanCache.get(this.sessionsDir);
    if (!rootCache) {
      rootCache = new Map();
      codexSharedScanCache.set(this.sessionsDir, rootCache);
    }
    const fileIndex = codexRootFileIndex(this.sessionsDir);
    const lookupRead = fileIndex.readVersion();
    const cached = rootCache.get(cacheKey);
    const now = Date.now();

    if (
      cached &&
      (cached.inFlight ||
        (cached.timestamp !== undefined &&
          (isCodexRolloutTreeEnumerationTrusted(
            this.sessionsDir,
            cached.epoch,
          ) ||
            now - cached.timestamp < CODEX_SCAN_CACHE_TTL_MS)))
    ) {
      const metrics = createCodexSessionReaderScanMetrics({
        sessionsDir: this.sessionsDir,
        projectPath: this.projectPath,
        activeAfterMs: options?.activeAfterMs,
        cacheKey,
        sharedCacheStatus: cached.inFlight ? "in-flight" : "hit",
      });
      const startedAt = Date.now();
      if (cached.inFlight) {
        await cached.inFlight;
        if (!fileIndex.isCurrent() || rootCache.get(cacheKey) !== cached)
          return this.scanSessions(options);
        fileIndex.observe(cached.sessions, lookupRead);
        const visibleSessions = this.filterVisibleSessionsForScanMetrics(
          cached.sessions,
          metrics,
        );
        metrics.durationMs = Date.now() - startedAt;
        this.recordScanMetrics(metrics);
        return visibleSessions;
      }
      if (
        !(await this.applyObservedRolloutChanges(
          cached,
          metrics,
          fileIndex,
          lookupRead,
        ))
      ) {
        // A reported deletion may have hidden another file for the same
        // session; only a fresh enumeration can say which one remains.
        if (rootCache.get(cacheKey) === cached) rootCache.delete(cacheKey);
        return this.scanSessions(options);
      }
      if (!fileIndex.isCurrent() || rootCache.get(cacheKey) !== cached)
        return this.scanSessions(options);
      fileIndex.observe(cached.sessions, lookupRead);
      const visibleSessions = this.filterVisibleSessionsForScanMetrics(
        cached.sessions,
        metrics,
      );
      metrics.durationMs = Date.now() - startedAt;
      this.recordScanMetrics(metrics);
      return visibleSessions;
    }

    const metrics = createCodexSessionReaderScanMetrics({
      sessionsDir: this.sessionsDir,
      projectPath: this.projectPath,
      activeAfterMs: options?.activeAfterMs,
      cacheKey,
      sharedCacheStatus: "miss",
    });
    const startedAt = Date.now();
    const entry: CodexSharedScanCacheEntry = {
      timestamp: now,
      // Read before walking: the walk proves only what the watcher could
      // have reported from its start.
      epoch: getCodexRolloutTreeEpoch(this.sessionsDir),
      sessions: new CodexSessionMap(),
      activeAfterMs: options?.activeAfterMs,
      changedPaths: new Set(),
      failedPaths: new Set(),
    };
    const inFlight = this.scanSessionsUncached(
      fileIndex,
      lookupRead,
      options,
      metrics,
      entry.failedPaths,
    ).then((sessions) => {
      entry.directoryReadErrors = metrics.directoryReadErrors > 0;
      entry.incomplete =
        metrics.failedFiles > 0 || metrics.directoryReadErrors > 0;
      for (const session of sessions) {
        const current = entry.sessions.get(session.id);
        if (!current || isNewerCodexSessionFile(session, current))
          entry.sessions.set(session.id, session);
      }
      return [...entry.sessions.values()];
    });
    entry.inFlight = inFlight;
    rootCache.set(cacheKey, entry);

    try {
      await inFlight;
      if (!fileIndex.isCurrent() || rootCache.get(cacheKey) !== entry)
        return this.scanSessions(options);
      // Keep the same map: an exact observation arriving during the scan must
      // survive its older result. Observations never extend scan freshness.
      entry.timestamp = Date.now();
      entry.inFlight = undefined;
      if (options?.activeAfterMs !== undefined)
        this.retainLatestCutoff(cacheKey);
      if (options?.activeAfterMs === undefined && !entry.incomplete)
        fileIndex.completeEnumeration(entry.sessions, lookupRead);
      else fileIndex.observe(entry.sessions, lookupRead, true);
      const visibleSessions = this.filterVisibleSessionsForScanMetrics(
        entry.sessions,
        metrics,
      );
      metrics.durationMs = Date.now() - startedAt;
      this.recordScanMetrics(metrics);
      return visibleSessions;
    } catch (error) {
      metrics.durationMs = Date.now() - startedAt;
      this.recordScanMetrics(metrics);
      const entry = rootCache.get(cacheKey);
      if (entry?.inFlight === inFlight) {
        rootCache.delete(cacheKey);
      }
      throw error;
    }
  }

  /**
   * The active-after cutoff advances over time, and each cutoff would
   * otherwise keep its own copy of the directory's session list forever.
   * Keep only `cacheKey` among this directory's settled cutoff scans.
   */
  private retainLatestCutoff(cacheKey: string): void {
    const unfiltered = this.getSharedScanCacheKey();
    const rootCache = codexSharedScanCache.get(this.sessionsDir);
    for (const [key, entry] of rootCache ?? []) {
      if (key !== cacheKey && key !== unfiltered && !entry.inFlight) {
        rootCache?.delete(key);
      }
    }
  }

  /**
   * Fold watcher-reported rollout changes into a settled enumeration by
   * re-reading only those files. False when a reported deletion removed a
   * session, which leaves the enumeration unable to stand in for a walk.
   */
  private async applyObservedRolloutChanges(
    entry: CodexSharedScanCacheEntry,
    metrics: CodexSessionReaderScanMetrics,
    fileIndex: CodexRootFileIndex,
    lookupRead: CodexRootRead,
  ): Promise<boolean> {
    while (entry.changedPaths.size > 0 || entry.applyingChanges !== undefined) {
      if (entry.applyingChanges !== undefined) {
        await entry.applyingChanges;
        continue;
      }
      const changed = [...entry.changedPaths];
      entry.changedPaths.clear();
      const apply = (async () => {
        for (const plainPath of changed) {
          let removed = false;
          for (const [id, session] of entry.sessions) {
            if (plainCodexRolloutPath(session.filePath) !== plainPath) continue;
            entry.sessions.delete(id);
            removed = true;
          }
          const filePath = await findCodexRolloutRepresentation(plainPath);
          if (!filePath) {
            entry.failedPaths?.delete(plainPath);
            entry.incomplete =
              !!entry.failedPaths?.size || !!entry.directoryReadErrors;
            if (removed) entry.needsEnumeration = true;
            continue;
          }
          metrics.rolloutFilesFound += 1;
          fileIndex.rememberPaths([filePath], lookupRead);
          const session = await this.readSessionMeta(
            filePath,
            entry.activeAfterMs === undefined
              ? undefined
              : { activeAfterMs: entry.activeAfterMs },
            metrics,
          );
          if (!session) {
            metrics.failedFiles++;
            entry.failedPaths ??= new Set();
            entry.failedPaths.add(plainPath);
            entry.incomplete = true;
            continue;
          }
          entry.failedPaths?.delete(plainPath);
          fileIndex.observePoints([session], lookupRead);
          entry.incomplete =
            !!entry.failedPaths?.size || !!entry.directoryReadErrors;
          const current = entry.sessions.get(session.id);
          if (!current || isNewerCodexSessionFile(session, current))
            entry.sessions.set(session.id, session);
        }
        await this.discoveryIndex?.flush();
      })();
      entry.applyingChanges = apply;
      try {
        await apply;
      } catch (error) {
        for (const plainPath of changed) entry.changedPaths.add(plainPath);
        throw error;
      } finally {
        if (entry.applyingChanges === apply) entry.applyingChanges = undefined;
      }
    }
    return !entry.needsEnumeration;
  }

  private getSharedScanCacheKey(options?: CodexScanOptions): string {
    return `${this.sessionsDir}::activeAfter=${options?.activeAfterMs ?? "all"}`;
  }

  private filterVisibleSessionsForScanMetrics(
    sessions: readonly CodexSessionFile[] | CodexSessionMap,
    metrics: CodexSessionReaderScanMetrics,
  ): readonly CodexSessionFile[] {
    const visible = visibleCodexSessions(sessions);
    metrics.subagentSessionsSkipped += visible.subagents;
    metrics.sessionsReturned = visible.sessions.length;
    return visible.sessions;
  }

  private recordScanMetrics(metrics: CodexSessionReaderScanMetrics): void {
    this.lastScanMetrics = cloneCodexSessionReaderScanMetrics(metrics);
    const payload = {
      event: "codex_reader_scan",
      ...metrics,
    };
    if (metrics.durationMs >= this.slowLogThresholdMs) {
      getLogger().warn(withoutCodexPaths(payload), "CODEX_READER: slow scan");
    } else if (metrics.sharedCacheStatus === "miss") {
      getLogger().debug(payload, "CODEX_READER: scan complete");
    }
  }

  private async scanSessionsUncached(
    fileIndex: CodexRootFileIndex,
    lookupRead: CodexRootRead,
    options?: CodexScanOptions,
    metrics?: CodexSessionReaderScanMetrics,
    failedPaths?: Set<string>,
  ): Promise<CodexSessionFile[]> {
    const sessionsById = new Map<string, CodexSessionFile>();
    try {
      await stat(this.sessionsDir);
      if (metrics) metrics.sessionsDirExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      if (metrics) metrics.directoryReadErrors += 1;
      throw error;
    }

    const files = await this.findRolloutFiles(this.sessionsDir, metrics);
    fileIndex.rememberPaths(files, lookupRead);

    const read = await readCodexRolloutsInBatches(
      files,
      (path, discovery) => this.readSessionMeta(path, options, { discovery }),
      metrics?.discovery,
    );
    for (const { filePath, session, skippedByWindow } of read) {
      if (session) {
        const current = sessionsById.get(session.id);
        if (!current || isNewerCodexSessionFile(session, current))
          sessionsById.set(session.id, session);
      } else if (metrics && !skippedByWindow) {
        metrics.failedFiles += 1;
        failedPaths?.add(plainCodexRolloutPath(filePath));
      }
    }
    await this.discoveryIndex?.flush();
    if (metrics) {
      metrics.sessionsParsed = sessionsById.size;
    }

    return [...sessionsById.values()];
  }
}

/**
 * Recursively find all Codex rollout files in a directory.
 */
export async function findCodexRolloutFiles(
  dir: string,
  metrics?: CodexSessionReaderScanMetrics,
): Promise<string[]> {
  const files: string[] = [];
  await collectCodexRolloutFiles(dir, files, metrics);
  const preferredFiles = preferPlainCodexRollouts(files);
  if (metrics) {
    metrics.rolloutFilesAfterPrecedence = preferredFiles.length;
    metrics.precedenceSkippedCompressed = files.length - preferredFiles.length;
  }
  return preferredFiles;
}

async function collectCodexRolloutFiles(
  dir: string,
  files: string[],
  metrics?: CodexSessionReaderScanMetrics,
): Promise<void> {
  try {
    if (metrics) metrics.directoriesVisited += 1;
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectCodexRolloutFiles(fullPath, files, metrics);
      } else if (entry.isFile() && isCodexRolloutFileName(entry.name)) {
        files.push(fullPath);
        if (metrics) {
          metrics.rolloutFilesFound += 1;
          if (codexRolloutRepresentation(fullPath) === "zstd") {
            metrics.compressedRolloutFiles += 1;
          } else {
            metrics.plainRolloutFiles += 1;
          }
        }
      }
    }
  } catch {
    if (metrics) metrics.directoryReadErrors += 1;
    // Ignore errors (permission denied, etc.)
  }
}
