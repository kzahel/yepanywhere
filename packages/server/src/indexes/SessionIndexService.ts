/**
 * SessionIndexService caches session summaries to avoid re-parsing session files.
 * Uses mtime/size for cache invalidation - only re-parses when files change.
 *
 * Summaries live in SQLite. Legacy `indexes/*.json` scopes are deleted, not
 * imported: they are rebuildable from provider transcripts.
 *
 * Supports any provider whose reader implements ISessionReader. For providers
 * where session IDs can't be derived from filenames (e.g., Codex), the reader
 * must implement the optional `listSessionFiles()` method.
 */

import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { createLruMap, refreshLruMap } from "../lib/lruCollections.js";
import { getLogger } from "../logging/logger.js";
import type { ISessionReader } from "../sessions/types.js";
import type { SessionSummary } from "../supervisor/types.js";
import type { EventBus, FileChangeEvent } from "../watcher/index.js";
import { SessionDiscoveryIndexRegistry } from "./SessionDiscoveryIndex.js";
import type { ISessionIndexService, SessionIndexListOptions } from "./types.js";
import type { SqliteDatabase } from "../storage/sqlite.js";
import { SqliteSessionSummaryIndex } from "./SqliteSessionSummaryIndex.js";
import { BackgroundValidationQueue } from "./background-validation-queue.js";
import { emitBackgroundIndexChanges } from "./background-index-events.js";
import {
  buildSummariesFromIndex,
  toCachedSummary,
  toEmptyCachedSummary,
  toSessionSummary,
} from "./cached-summary-projection.js";
import { handleCodexFileChange } from "./codex-file-change-scope.js";
import { applyIncrementalDirtyUpdates } from "./incremental-index-validation.js";
import { removeLegacySummaryFiles } from "./legacy-summary-files.js";
import {
  CURRENT_VERSION,
  migrateCachedForkLineage,
  needsClaudeSummaryRefresh,
  STRUCTURALLY_COMPATIBLE_VERSIONS,
} from "./persisted-summary-format.js";
import {
  SessionIndexCallStats,
  type SessionIndexLargestCacheMiss,
} from "./session-index-call-stats.js";
import { SessionIndexDirtyState } from "./session-index-dirty-state.js";
import {
  getScopedLoadKey,
  getScopeKey,
  getScopeKeyFromKnownKey,
  getTitleLoadKey,
  getValidationKey,
} from "./session-index-keys.js";
import type { SessionIndexState } from "./session-index-types.js";
import {
  SessionIndexWarmup,
  type SessionIndexWarmupStatusSnapshot,
} from "./session-index-warmup.js";

const DEFAULT_SUMMARY_PARSE_CONCURRENCY = 1;
const MAX_CONCURRENT_BACKGROUND_VALIDATION_SCOPES = 4;
const DEFAULT_WARMUP_PROGRESS_LOG_INTERVAL_MS = 5000;

export interface SessionIndexServiceOptions {
  /** Shared server database that holds the summary index. */
  database: SqliteDatabase;
  /**
   * Index state directory (defaults to ~/.yep-anywhere/indexes). Holds the
   * discovery shards; legacy JSON summary scopes found here are deleted.
   */
  dataDir?: string;
  /** Claude projects directory (defaults to ~/.claude/projects) */
  projectsDir?: string;
  /** Max number of project scopes to keep in memory (default: 10,000) */
  maxCacheSize?: number;
  /**
   * Interval in ms between full directory validations.
   * 0 disables fast-path and validates every request.
   */
  fullValidationIntervalMs?: number;
  /** Optional event bus for watcher-driven invalidation. */
  eventBus?: EventBus;
  /** Max concurrent summary parses across all session-index scopes. */
  summaryParseConcurrency?: number;
  /** Interval for active cold-index progress logs. */
  warmupProgressLogIntervalMs?: number;
  /** Shared process owner for provider discovery shards. */
  sessionDiscoveryIndexRegistry?: SessionDiscoveryIndexRegistry;
}

/** Provider summary validation, durable selected-row reads, and bounded hot scopes. */
export class SessionIndexService implements ISessionIndexService {
  private readonly summaryStore: SqliteSessionSummaryIndex;
  private dataDir: string;
  private projectsDir: string;
  /** Least recently used first; bounded by `maxCacheSize` scopes. */
  private indexCache = createLruMap<string, SessionIndexState>();
  private indexLoadPromises: Map<string, Promise<SessionIndexState>> =
    new Map();
  private savePromises: Map<string, Promise<void>> = new Map();
  private pendingSaves: Set<string> = new Set();
  private maxCacheSize: number;
  private fullValidationIntervalMs: number;
  private readonly warmup: SessionIndexWarmup;
  private readonly callStats = new SessionIndexCallStats();
  private readonly dirtyState = new SessionIndexDirtyState();
  private lastFullValidationAt: Map<string, number> = new Map();
  /** Scopes with a persisted SQL index (loaded or written this run). */
  private persistedIndexScopes: Set<string> = new Set();
  private readonly backgroundValidations = new BackgroundValidationQueue(
    MAX_CONCURRENT_BACKGROUND_VALIDATION_SCOPES,
  );
  private inFlightSessionLoads: Map<string, Promise<SessionSummary[]>> =
    new Map();
  private inFlightSessionSummaryLoads: Map<
    string,
    Promise<SessionSummary | null>
  > = new Map();
  private inFlightTitleLoads: Map<string, Promise<string | null>> = new Map();
  private sessionDiscoveryIndexRegistry: SessionDiscoveryIndexRegistry;
  private unsubscribeEventBus: (() => void) | null = null;
  private eventBus: EventBus | null = null;
  /** One-time removal of legacy JSON summary scopes, started by initialize(). */
  private legacyCleanup: Promise<void> | null = null;

  constructor(options: SessionIndexServiceOptions) {
    this.summaryStore = new SqliteSessionSummaryIndex(options.database);
    const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
    this.dataDir =
      options.dataDir ?? path.join(home, ".yep-anywhere", "indexes");
    this.projectsDir =
      options.projectsDir ?? path.join(home, ".claude", "projects");
    this.maxCacheSize = options.maxCacheSize ?? 10000;
    this.fullValidationIntervalMs = Math.max(
      0,
      options.fullValidationIntervalMs ?? 0,
    );
    const summaryParseConcurrency = Math.max(
      1,
      Math.floor(
        options.summaryParseConcurrency ?? DEFAULT_SUMMARY_PARSE_CONCURRENCY,
      ),
    );
    const warmupProgressLogIntervalMs = Math.max(
      1000,
      options.warmupProgressLogIntervalMs ??
        DEFAULT_WARMUP_PROGRESS_LOG_INTERVAL_MS,
    );
    this.warmup = new SessionIndexWarmup(
      summaryParseConcurrency,
      warmupProgressLogIntervalMs,
    );
    this.sessionDiscoveryIndexRegistry =
      options.sessionDiscoveryIndexRegistry ??
      new SessionDiscoveryIndexRegistry();

    if (options.eventBus) {
      this.eventBus = options.eventBus;
      this.unsubscribeEventBus = options.eventBus.subscribe((event) => {
        if (event.type !== "file-change") return;
        this.handleFileChange(event);
      });
    }
  }

  /** Return a cached index and mark it most recently used. */
  private getCachedIndex(scopeKey: string): SessionIndexState | undefined {
    const cached = this.indexCache.get(scopeKey);
    if (cached) refreshLruMap(this.indexCache, scopeKey, cached);
    return cached;
  }

  /**
   * Evict least recently used entries if cache exceeds max size, with the
   * scope's per-scope bookkeeping. Dirty state is kept: it is semantic and
   * is cleared by the next validation.
   */
  private evictIfNeeded(): void {
    while (this.indexCache.size > this.maxCacheSize) {
      const firstKey = this.indexCache.keys().next().value;
      if (firstKey) {
        this.indexCache.delete(firstKey);
        this.persistedIndexScopes.delete(firstKey);
        for (const key of this.lastFullValidationAt.keys()) {
          if (getScopeKeyFromKnownKey(key) === firstKey)
            this.lastFullValidationAt.delete(key);
        }
        if (
          !this.dirtyState.dirtyDirs.has(firstKey) &&
          !this.dirtyState.dirtySessionsByDir.has(firstKey)
        ) {
          this.dirtyState.dirtyRevisions.delete(firstKey);
        }
        getLogger().debug(
          `[SessionIndexService] Evicted cache entry for ${firstKey} (cache size: ${this.indexCache.size})`,
        );
      } else {
        break;
      }
    }
  }

  /**
   * Initialize the service by ensuring the data directory exists. Legacy
   * JSON summary cleanup runs in the background and never blocks startup.
   */
  async initialize(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    this.legacyCleanup ??= removeLegacySummaryFiles(this.dataDir).catch(
      (error) => {
        getLogger().warn(
          { err: error },
          "[SessionIndexService] Failed to remove legacy JSON summary files",
        );
      },
    );
  }

  /**
   * Load index from disk or create a new one.
   */
  private async loadIndex(
    sessionDir: string,
    projectId: UrlProjectId,
    reader?: ISessionReader,
  ): Promise<SessionIndexState> {
    const scopeKey = getScopeKey(sessionDir, reader);
    const cached = this.getCachedIndex(scopeKey);
    if (cached) return cached;

    const existing = this.indexLoadPromises.get(scopeKey);
    if (existing !== undefined) return existing;

    const loadPromise = this.loadPersistedIndex(sessionDir, projectId, reader);
    const trackedPromise = loadPromise.finally(() => {
      if (this.indexLoadPromises.get(scopeKey) === trackedPromise) {
        this.indexLoadPromises.delete(scopeKey);
      }
    });
    this.indexLoadPromises.set(scopeKey, trackedPromise);
    return trackedPromise;
  }

  /**
   * Read a scope, storing it again only when it was repaired, upgraded or
   * started fresh: rewriting an unchanged scope rereads and reserializes
   * every row (gap item 4).
   */
  private async loadPersistedIndex(
    sessionDir: string,
    projectId: UrlProjectId,
    reader?: ISessionReader,
  ): Promise<SessionIndexState> {
    const scopeKey = getScopeKey(sessionDir, reader);
    const cached = this.indexCache.get(scopeKey);
    if (cached) return cached;

    let loaded: { index: SessionIndexState; stored: boolean } | undefined;
    try {
      const parsed = this.summaryStore.read(scopeKey);

      // A missing scope starts fresh: it is rebuilt from provider files.
      if (
        parsed &&
        STRUCTURALLY_COMPATIBLE_VERSIONS.has(parsed.version) &&
        parsed.projectId === projectId
      ) {
        const index: SessionIndexState = {
          ...parsed,
          version: CURRENT_VERSION,
        };
        loaded = { index, stored: parsed.version === CURRENT_VERSION };
        // Repair only the provider summaries known to violate the current
        // summary contract instead of rebuilding every provider's shared index.
        for (const [sessionId, summary] of Object.entries(index.sessions)) {
          if (migrateCachedForkLineage(summary)) loaded.stored = false;
          if (needsClaudeSummaryRefresh(summary, parsed.version)) {
            delete index.sessions[sessionId];
            this.dirtyState.markSessionDirtyByScopeKey(scopeKey, sessionId);
            loaded.stored = false;
          }
        }
      }
    } catch (error) {
      loaded = undefined;
      getLogger().warn(
        { err: error },
        `[SessionIndexService] Failed to load index for ${scopeKey}, starting fresh`,
      );
    }
    if (loaded) {
      this.indexCache.set(scopeKey, loaded.index);
      this.persistedIndexScopes.add(scopeKey);
      this.evictIfNeeded();
      if (!loaded.stored) this.summaryStore.save(scopeKey, loaded.index);
      return loaded.index;
    }

    // Missing, invalid, version mismatch or different project - start fresh
    const fresh: SessionIndexState = {
      version: CURRENT_VERSION,
      projectId,
      sessions: {},
    };
    this.indexCache.set(scopeKey, fresh);
    this.evictIfNeeded();
    this.summaryStore.save(scopeKey, fresh);
    return fresh;
  }

  /**
   * Save index to disk with debouncing to prevent excessive writes.
   */
  private async saveIndex(
    sessionDir: string,
    reader?: ISessionReader,
    sessionId?: string,
  ): Promise<void> {
    const cacheKey = getScopeKey(sessionDir, reader);

    // If a save is in progress, mark that we need another save
    if (this.savePromises.has(cacheKey)) {
      this.pendingSaves.add(cacheKey);
      return;
    }

    const promise = this.doSaveIndex(sessionDir, reader, sessionId);
    this.savePromises.set(cacheKey, promise);

    try {
      await promise;
    } finally {
      this.savePromises.delete(cacheKey);
    }

    // If another save was requested while we were saving, do it now
    if (this.pendingSaves.has(cacheKey)) {
      this.pendingSaves.delete(cacheKey);
      await this.saveIndex(sessionDir, reader);
    }
  }

  private async doSaveIndex(
    sessionDir: string,
    reader?: ISessionReader,
    sessionId?: string,
  ): Promise<void> {
    const scopeKey = getScopeKey(sessionDir, reader);
    const index = this.indexCache.get(scopeKey);
    if (!index) return;

    try {
      if (sessionId !== undefined)
        this.summaryStore.saveSummary(scopeKey, index, sessionId);
      else this.summaryStore.save(scopeKey, index);
      this.persistedIndexScopes.add(scopeKey);
    } catch (error) {
      getLogger().error(
        { err: error },
        `[SessionIndexService] Failed to save SQL index for ${scopeKey}`,
      );
      throw error;
    }
  }

  /**
   * Handle watcher events so requests can avoid unnecessary full rescans while
   * still invalidating provider-specific indexes correctly.
   */
  private handleFileChange(event: FileChangeEvent): void {
    if (event.fileType !== "session") {
      return;
    }

    if (event.provider === "claude") {
      const fileName = path.basename(event.relativePath);
      if (!fileName.endsWith(".jsonl")) return;
      const sessionId = fileName.slice(0, -6);
      const relativeDir = path.dirname(event.relativePath);
      const sessionDir =
        relativeDir === "."
          ? this.projectsDir
          : path.join(this.projectsDir, relativeDir);

      this.dirtyState.markSessionDirty(sessionDir, sessionId);

      // Directory creates/deletes require full readdir reconciliation.
      if (event.changeType === "create" || event.changeType === "delete") {
        this.dirtyState.markDirDirty(sessionDir);
      }
      return;
    }

    if (event.provider === "codex") {
      handleCodexFileChange(event, {
        dirtyState: this.dirtyState,
        indexCache: this.indexCache,
        lastFullValidationAt: this.lastFullValidationAt,
        dataDir: this.dataDir,
        sessionDiscoveryIndexRegistry: this.sessionDiscoveryIndexRegistry,
      });
    }
  }

  private async runFullValidation(
    sessionDir: string,
    projectId: UrlProjectId,
    reader: ISessionReader,
    index: SessionIndexState,
    options?: SessionIndexListOptions,
  ): Promise<{
    summaries: SessionSummary[];
    statCalls: number;
    parseCalls: number;
    totalFiles: number;
    cacheHits: number;
    cacheMisses: number;
    cacheMissBytes: number;
    largestCacheMisses: SessionIndexLargestCacheMiss[];
  }> {
    const observedDirtyRevision = this.dirtyState.getDirtyRevision(
      getScopeKey(sessionDir, reader),
    );
    const summaries: SessionSummary[] = [];
    const seenSessionIds = new Set<string>();
    let indexChanged = false;
    let statCalls = 0;
    let parseCalls = 0;
    let totalFiles = 0;
    let cacheHits = 0;
    let cacheMissBytes = 0;
    let largestCacheMisses: SessionIndexLargestCacheMiss[] = [];
    let warmupJobKey: string | null = null;

    try {
      // Enumerate session files — delegate to reader if it supports custom
      // enumeration (e.g., a shared tree whose session IDs are not file names),
      // otherwise use default JSONL filename-based discovery.
      let sessionFiles: {
        sessionId: string;
        filePath: string;
        sharedFilePath?: boolean;
      }[];
      if (reader.listSessionFiles) {
        sessionFiles = await reader.listSessionFiles(sessionDir, options);
      } else {
        const files = await fs.readdir(sessionDir);
        sessionFiles = files
          .filter((f) => f.endsWith(".jsonl") && !f.startsWith("agent-"))
          .map((f) => ({
            sessionId: f.replace(".jsonl", ""),
            filePath: path.join(sessionDir, f),
          }));
      }
      totalFiles = sessionFiles.length;

      const STAT_BATCH = 100;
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
            statCalls += 1;
            return fs.stat(f.filePath).catch(() => null);
          }),
        );
        for (let j = 0; j < batch.length; j++) {
          allStats[b + j] = batch[j] ?? null;
        }
      }

      const cacheMisses: {
        sessionId: string;
        filePath: string;
        mtime: number;
        size: number;
      }[] = [];

      for (let i = 0; i < sessionFiles.length; i++) {
        const entry = sessionFiles[i];
        if (!entry) continue;
        const sessionId = entry.sessionId;
        seenSessionIds.add(sessionId);

        if (entry.sharedFilePath) {
          // Validate through the reader's own cheap change check (e.g. a DB
          // row's updated-time + message count). Stat-based comparison can
          // never hit for these entries — the container's mtime moves on any
          // write while the cached mtime/size are row-derived — which made
          // every full validation re-summarize every DB session.
          const cachedShared = index.sessions[sessionId];
          const changed = await reader.getSessionSummaryIfChanged(
            sessionId,
            projectId,
            cachedShared?.fileMtime ?? -1,
            cachedShared?.indexedBytes ?? -1,
          );
          if (changed) {
            parseCalls += 1;
            index.sessions[sessionId] = toCachedSummary(
              changed.summary,
              changed.mtime,
              changed.size,
            );
            indexChanged = true;
            if (
              options?.activeAfterMs === undefined ||
              Date.parse(changed.summary.updatedAt) >= options.activeAfterMs
            ) {
              summaries.push(changed.summary);
            }
            continue;
          }
          if (cachedShared) {
            cacheHits += 1;
            if (cachedShared.isEmpty) continue;
            if (
              options?.activeAfterMs !== undefined &&
              Date.parse(cachedShared.updatedAt) < options.activeAfterMs
            ) {
              continue;
            }
            summaries.push(
              toSessionSummary(sessionId, cachedShared, projectId),
            );
            continue;
          }
          // Unknown session that yields no summary (e.g. still empty): cache
          // the emptiness so later validations stay row-level cheap.
          index.sessions[sessionId] = toEmptyCachedSummary(-1, -1);
          indexChanged = true;
          continue;
        }

        const stats = allStats[i];
        if (!stats) continue;

        const cached = index.sessions[sessionId];
        const mtime = stats.mtimeMs;
        const size = stats.size;

        if (
          cached &&
          cached.fileMtime === mtime &&
          cached.indexedBytes === size
        ) {
          cacheHits += 1;
          if (cached.isEmpty) continue;
          if (
            options?.activeAfterMs !== undefined &&
            Date.parse(cached.updatedAt) < options.activeAfterMs
          ) {
            continue;
          }
          summaries.push(toSessionSummary(sessionId, cached, projectId));
        } else {
          cacheMissBytes += size;
          cacheMisses.push({
            sessionId,
            filePath: entry.filePath,
            mtime,
            size,
          });
        }
      }

      largestCacheMisses = cacheMisses
        .slice()
        .sort((a, b) => b.size - a.size)
        .slice(0, 5)
        .map(({ sessionId, filePath, mtime, size }) => ({
          sessionId,
          filePath,
          mtime,
          size,
        }));

      if (cacheMisses.length > 0) {
        const scopeKey = getScopeKey(sessionDir, reader);
        const validationKey = getValidationKey(sessionDir, reader, options);
        const job = this.warmup.startWarmupJob({
          scopeKey,
          validationKey,
          sessionDir,
          projectId,
        });
        warmupJobKey = job.key;
        this.warmup.updateWarmupJob(job.key, (current) => {
          current.totalFiles = totalFiles;
          current.completedFiles = cacheHits;
          current.cacheHits = cacheHits;
          current.cacheMisses = cacheMisses.length;
          current.cacheMissBytes = cacheMissBytes;
        });
      }

      for (const { sessionId, filePath, mtime, size } of cacheMisses) {
        parseCalls += 1;
        const summary = await this.warmup.enqueueSummaryParse({
          sessionDir,
          projectId,
          reader,
          scopeKey: getScopeKey(sessionDir, reader),
          validationKey:
            warmupJobKey ?? getValidationKey(sessionDir, reader, options),
          sessionId,
          filePath,
          size,
          mtime,
        });
        if (summary) {
          if (
            options?.activeAfterMs === undefined ||
            Date.parse(summary.updatedAt) >= options.activeAfterMs
          ) {
            summaries.push(summary);
          }
          index.sessions[sessionId] = toCachedSummary(summary, mtime, size);
          indexChanged = true;
        } else {
          index.sessions[sessionId] = toEmptyCachedSummary(mtime, size);
          indexChanged = true;
        }
      }
      if (warmupJobKey) {
        this.warmup.completeWarmupJob(warmupJobKey);
      }

      for (const sessionId of Object.keys(index.sessions)) {
        if (!options?.activeAfterMs && !seenSessionIds.has(sessionId)) {
          delete index.sessions[sessionId];
          indexChanged = true;
        }
      }

      // Persist even a no-change (possibly empty) index: a scope with no
      // index file would otherwise block a request in-line again on the
      // first list after every server restart.
      if (
        indexChanged ||
        !this.persistedIndexScopes.has(getScopeKey(sessionDir, reader))
      ) {
        await this.saveIndex(sessionDir, reader);
      }

      summaries.sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
      this.lastFullValidationAt.set(
        getValidationKey(sessionDir, reader, options),
        Date.now(),
      );
      this.dirtyState.clearDirDirtyState(
        sessionDir,
        reader,
        observedDirtyRevision,
      );

      return {
        summaries,
        statCalls,
        parseCalls,
        totalFiles,
        cacheHits,
        cacheMisses: cacheMisses.length,
        cacheMissBytes,
        largestCacheMisses,
      };
    } catch (error) {
      if (warmupJobKey) {
        this.warmup.failWarmupJob(warmupJobKey, error);
      }
      return {
        summaries: [],
        statCalls,
        parseCalls,
        totalFiles,
        cacheHits,
        cacheMisses: parseCalls,
        cacheMissBytes,
        largestCacheMisses,
      };
    }
  }

  getDebugStats(): {
    requests: number;
    fastHits: number;
    incrementalRuns: number;
    fullScans: number;
    statCalls: number;
    parseCalls: number;
    avgDurationMs: number;
    dirtyDirCount: number;
    dirtySessionCount: number;
  } {
    const dirtySessionCount = Array.from(
      this.dirtyState.dirtySessionsByDir.values(),
    ).reduce((sum, set) => sum + set.size, 0);

    return {
      ...this.callStats.cacheStats,
      avgDurationMs:
        this.callStats.cacheStats.requests > 0
          ? this.callStats.cacheStats.totalDurationMs /
            this.callStats.cacheStats.requests
          : 0,
      dirtyDirCount: this.dirtyState.dirtyDirs.size,
      dirtySessionCount,
    };
  }

  getWarmupStatus(): SessionIndexWarmupStatusSnapshot {
    return this.warmup.getWarmupStatus();
  }

  /**
   * Get sessions using the cache, only re-parsing files that have changed.
   * This is the main entry point for listing sessions with caching.
   */
  async getSessionsWithCache(
    sessionDir: string,
    projectId: UrlProjectId,
    reader: ISessionReader,
    options?: SessionIndexListOptions,
  ): Promise<SessionSummary[]> {
    const loadKey = getScopedLoadKey(sessionDir, projectId, reader, options);
    const inFlight = this.inFlightSessionLoads.get(loadKey);
    if (inFlight !== undefined) {
      return inFlight;
    }

    const promise = this.getSessionsWithCacheInternal(
      sessionDir,
      projectId,
      reader,
      options,
    );
    this.inFlightSessionLoads.set(loadKey, promise);

    try {
      return await promise;
    } finally {
      if (this.inFlightSessionLoads.get(loadKey) === promise) {
        this.inFlightSessionLoads.delete(loadKey);
      }
    }
  }

  private async getSessionsWithCacheInternal(
    sessionDir: string,
    projectId: UrlProjectId,
    reader: ISessionReader,
    options?: SessionIndexListOptions,
  ): Promise<SessionSummary[]> {
    const start = Date.now();
    const scopeKey = getScopeKey(sessionDir, reader);
    const validationKey = getValidationKey(sessionDir, reader, options);
    const index = await this.loadIndex(sessionDir, projectId, reader);
    const now = Date.now();
    const lastFullValidation =
      this.lastFullValidationAt.get(validationKey) ?? 0;
    const hasDirDirty = this.dirtyState.dirtyDirs.has(scopeKey);
    const dirtySessions = this.dirtyState.dirtySessionsByDir.get(scopeKey);
    const hasDirtySessions = Boolean(dirtySessions && dirtySessions.size > 0);

    const fullValidationDue =
      this.fullValidationIntervalMs <= 0 ||
      lastFullValidation === 0 ||
      now - lastFullValidation >= this.fullValidationIntervalMs;

    // Fast path: no dirty signals and recent full validation.
    if (!fullValidationDue && !hasDirDirty && !hasDirtySessions) {
      const summaries = buildSummariesFromIndex(index, projectId, options);
      this.callStats.recordCallStats(
        "fast",
        Date.now() - start,
        0,
        0,
        sessionDir,
        {
          scopeKey,
          validationKey,
          indexedSessions: Object.keys(index.sessions).length,
        },
      );
      return summaries;
    }

    // Incremental path: only specific sessions are dirty.
    if (!fullValidationDue && !hasDirDirty && hasDirtySessions) {
      const incremental = await applyIncrementalDirtyUpdates(
        this.dirtyState,
        this.warmup,
        sessionDir,
        projectId,
        reader,
        index,
      );
      if (incremental.indexChanged) {
        await this.saveIndex(sessionDir, reader);
      }
      const summaries = buildSummariesFromIndex(index, projectId, options);
      this.callStats.recordCallStats(
        "incremental",
        Date.now() - start,
        incremental.statCalls,
        incremental.parseCalls,
        sessionDir,
        {
          scopeKey,
          validationKey,
          dirtySessions: dirtySessions?.size ?? 0,
          indexedSessions: Object.keys(index.sessions).length,
        },
      );
      return summaries;
    }

    // Full validation is due only because the TTL lapsed (no directory-level
    // dirty signal). The TTL walk is a consistency backstop for missed
    // watcher events, so a scope that already has a previously validated
    // (this run) or persisted index serves it immediately and revalidates in
    // the background — a fresh browser window after server idle must not pay
    // the walk in-line. Background-discovered changes reach clients as
    // session-updated/session-created bus events. Directory-dirty scopes
    // (watcher saw a create/delete) still validate in-line, and interval <= 0
    // keeps its validate-every-request contract. First-ever scans (no usable
    // index) also still block: there is nothing to serve.
    const canServeStaleWhileRevalidating =
      this.fullValidationIntervalMs > 0 &&
      !hasDirDirty &&
      (lastFullValidation > 0 || this.persistedIndexScopes.has(scopeKey));
    if (canServeStaleWhileRevalidating) {
      let statCalls = 0;
      let parseCalls = 0;
      if (hasDirtySessions) {
        const incremental = await applyIncrementalDirtyUpdates(
          this.dirtyState,
          this.warmup,
          sessionDir,
          projectId,
          reader,
          index,
        );
        statCalls = incremental.statCalls;
        parseCalls = incremental.parseCalls;
        if (incremental.indexChanged) {
          await this.saveIndex(sessionDir, reader);
        }
      }
      this.scheduleBackgroundValidation(sessionDir, projectId, reader, options);
      const summaries = buildSummariesFromIndex(index, projectId, options);
      this.callStats.recordCallStats(
        "fast",
        Date.now() - start,
        statCalls,
        parseCalls,
        sessionDir,
        {
          scopeKey,
          validationKey,
          staleWhileRevalidate: true,
          indexedSessions: Object.keys(index.sessions).length,
        },
      );
      return summaries;
    }

    const full = await this.runFullValidation(
      sessionDir,
      projectId,
      reader,
      index,
      options,
    );
    this.callStats.recordCallStats(
      "full",
      Date.now() - start,
      full.statCalls,
      full.parseCalls,
      sessionDir,
      {
        scopeKey,
        validationKey,
        indexedSessions: Object.keys(index.sessions).length,
        totalFiles: full.totalFiles,
        cacheHits: full.cacheHits,
        cacheMisses: full.cacheMisses,
        cacheMissBytes: full.cacheMissBytes,
        largestCacheMisses: full.largestCacheMisses,
      },
    );
    return full.summaries;
  }

  /** Queue a background full validation, unless this variant already has one. */
  private scheduleBackgroundValidation(
    sessionDir: string,
    projectId: UrlProjectId,
    reader: ISessionReader,
    options?: SessionIndexListOptions,
  ): void {
    const key = getValidationKey(sessionDir, reader, options);
    this.backgroundValidations.enqueue({
      key,
      scope: getScopeKey(sessionDir, reader),
      run: () =>
        this.runBackgroundValidation(sessionDir, projectId, reader, options),
      onError: (error) => {
        getLogger().warn(
          { err: error },
          `[SessionIndexService] Background validation failed for ${key}`,
        );
      },
    });
  }

  private async runBackgroundValidation(
    sessionDir: string,
    projectId: UrlProjectId,
    reader: ISessionReader,
    options?: SessionIndexListOptions,
  ): Promise<void> {
    const validationKey = getValidationKey(sessionDir, reader, options);
    // A queued validation may have been satisfied while it waited.
    const lastFullValidation =
      this.lastFullValidationAt.get(validationKey) ?? 0;
    if (
      lastFullValidation > 0 &&
      Date.now() - lastFullValidation < this.fullValidationIntervalMs
    ) {
      return;
    }

    const start = Date.now();
    const scopeKey = getScopeKey(sessionDir, reader);
    const index = await this.loadIndex(sessionDir, projectId, reader);
    const before = new Map(Object.entries(index.sessions));
    const full = await this.runFullValidation(
      sessionDir,
      projectId,
      reader,
      index,
      options,
    );
    this.callStats.recordCallStats(
      "full",
      Date.now() - start,
      full.statCalls,
      full.parseCalls,
      sessionDir,
      {
        scopeKey,
        validationKey,
        background: true,
        indexedSessions: Object.keys(index.sessions).length,
        totalFiles: full.totalFiles,
        cacheHits: full.cacheHits,
        cacheMisses: full.cacheMisses,
        cacheMissBytes: full.cacheMissBytes,
        largestCacheMisses: full.largestCacheMisses,
      },
    );
    emitBackgroundIndexChanges(this.eventBus, index, before, projectId);
  }

  /**
   * Invalidate the cache for a specific session.
   * Call this when you know a session file has been modified.
   */
  invalidateSession(sessionDir: string, sessionId: string): void {
    this.dirtyState.markSessionDirty(sessionDir, sessionId);
    const index = this.indexCache.get(sessionDir);
    if (index) {
      delete index.sessions[sessionId];
    }
  }

  /**
   * Clear all cached data for a session directory.
   */
  clearCache(sessionDir: string): void {
    this.indexCache.delete(sessionDir);
    this.persistedIndexScopes.delete(sessionDir);
    this.dirtyState.clearDirDirtyState(sessionDir);
    this.dirtyState.dirtyRevisions.delete(sessionDir);
    this.lastFullValidationAt.delete(sessionDir);
  }

  /**
   * Get the data directory for testing purposes.
   */
  getDataDir(): string {
    return this.dataDir;
  }

  /**
   * Get one session summary, using cached metadata when the indexed file stats
   * still match. This is the cache-first single-session companion to
   * getSessionsWithCache.
   */
  async getSessionSummaryWithCache(
    sessionDir: string,
    projectId: UrlProjectId,
    sessionId: string,
    reader: ISessionReader,
  ): Promise<SessionSummary | null> {
    const loadKey = getTitleLoadKey(sessionDir, projectId, sessionId, reader);
    const inFlight = this.inFlightSessionSummaryLoads.get(loadKey);
    if (inFlight !== undefined) return inFlight;

    const promise = this.getSessionSummaryWithCacheInternal(
      sessionDir,
      projectId,
      sessionId,
      reader,
    );
    this.inFlightSessionSummaryLoads.set(loadKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightSessionSummaryLoads.get(loadKey) === promise) {
        this.inFlightSessionSummaryLoads.delete(loadKey);
      }
    }
  }

  private async getSessionSummaryWithCacheInternal(
    sessionDir: string,
    projectId: UrlProjectId,
    sessionId: string,
    reader: ISessionReader,
  ): Promise<SessionSummary | null> {
    // A native SQLite WAL can change while its main file's stat is unchanged.
    // Read its bounded metadata through the same source-scoped in-flight owner,
    // rather than certifying a shared row from one file's mtime/size.
    const shared = await reader.getSharedStoreSummary?.(sessionId, projectId);
    if (shared !== undefined) return shared;
    const scopeKey = getScopeKey(sessionDir, reader);
    const observedDirtyRevision = this.dirtyState.getDirtyRevision(scopeKey);
    const index = await this.loadIndex(sessionDir, projectId, reader);
    const cached = index.sessions[sessionId];
    const dirtySessions = this.dirtyState.dirtySessionsByDir.get(scopeKey);
    const isDirty = dirtySessions?.has(sessionId) ?? false;
    const filePath =
      (await reader.getSessionFilePath?.(sessionId)) ??
      path.join(sessionDir, `${sessionId}.jsonl`);

    let stats: Stats;
    try {
      stats = await fs.stat(filePath);
    } catch {
      // Some readers can resolve a session across fallback locations even when
      // they do not expose a concrete file path for the index. Preserve that
      // behavior, but skip caching because we have no reliable mtime/size key.
      try {
        const summary = await reader.getSessionSummary(sessionId, projectId);
        if (summary) {
          this.dirtyState.clearSessionDirty(
            sessionDir,
            sessionId,
            reader,
            observedDirtyRevision,
          );
          return summary;
        }
      } catch {
        // Fall through to clear any stale indexed entry below.
      }

      if (cached) {
        delete index.sessions[sessionId];
        await this.saveIndex(sessionDir, reader, sessionId).catch(() => {
          // Save failures are already logged by saveIndex.
        });
      }
      this.dirtyState.clearSessionDirty(
        sessionDir,
        sessionId,
        reader,
        observedDirtyRevision,
      );
      return null;
    }

    const mtime = stats.mtimeMs;
    const size = stats.size;

    if (
      cached &&
      !isDirty &&
      cached.fileMtime === mtime &&
      cached.indexedBytes === size
    ) {
      return cached.isEmpty
        ? null
        : toSessionSummary(sessionId, cached, projectId);
    }

    const validationKey = `${scopeKey}::single:${sessionId}`;

    try {
      const summary = await this.warmup.enqueueSummaryParse({
        sessionDir,
        projectId,
        reader,
        scopeKey,
        validationKey,
        sessionId,
        filePath,
        size,
        mtime,
      });
      if (summary) {
        index.sessions[sessionId] = toCachedSummary(summary, mtime, size);
        this.dirtyState.clearSessionDirty(
          sessionDir,
          sessionId,
          reader,
          observedDirtyRevision,
        );
        await this.saveIndex(sessionDir, reader, sessionId);
        return summary;
      }

      index.sessions[sessionId] = toEmptyCachedSummary(mtime, size);
      this.dirtyState.clearSessionDirty(
        sessionDir,
        sessionId,
        reader,
        observedDirtyRevision,
      );
      await this.saveIndex(sessionDir, reader, sessionId);
    } catch {
      // Reader errors should not break callers that only need display metadata.
    }

    return null;
  }

  /**
   * Get one session summary only if the existing index row is fresh.
   *
   * Unlike getSessionSummaryWithCache, this method never parses on a cache miss.
   * It is for lightweight routes that can fall back to provider head metadata
   * without creating full-summary parse churn.
   */
  async getCachedSessionSummary(
    sessionDir: string,
    projectId: UrlProjectId,
    sessionId: string,
    reader: ISessionReader,
    options?: { acceptAppendedFile?: boolean },
  ): Promise<SessionSummary | null> {
    const scopeKey = getScopeKey(sessionDir, reader);
    const stored = this.summaryStore.get(
      scopeKey,
      projectId,
      sessionId,
      CURRENT_VERSION,
    );
    const cached =
      stored === undefined
        ? (await this.loadIndex(sessionDir, projectId, reader)).sessions[
            sessionId
          ]
        : stored;
    if (!cached || cached.isEmpty) {
      return null;
    }

    const dirtySessions = this.dirtyState.dirtySessionsByDir.get(scopeKey);
    if (dirtySessions?.has(sessionId) && !options?.acceptAppendedFile) {
      return null;
    }

    const filePath =
      (await reader.getSessionFilePath?.(sessionId)) ??
      path.join(sessionDir, `${sessionId}.jsonl`);

    let stats: Stats;
    try {
      stats = await fs.stat(filePath);
    } catch {
      return null;
    }

    const unchanged =
      cached.fileMtime === stats.mtimeMs && cached.indexedBytes === stats.size;
    // An append-only transcript that has grown still has an accurate indexed
    // prefix. A shrunken file, or one whose size held while its mtime moved,
    // was rewritten rather than appended to, so the index describes different
    // bytes and cannot be trusted at all.
    const appendedOnly =
      options?.acceptAppendedFile === true &&
      stats.size > cached.indexedBytes &&
      stats.mtimeMs >= cached.fileMtime;
    if (!unchanged && !appendedOnly) {
      return null;
    }

    return toSessionSummary(sessionId, cached, projectId);
  }

  /**
   * Get just the title for a single session, using cache when possible.
   * More efficient than getSessionsWithCache when you only need one session.
   */
  async getSessionTitle(
    sessionDir: string,
    projectId: UrlProjectId,
    sessionId: string,
    reader: ISessionReader,
  ): Promise<string | null> {
    const loadKey = getTitleLoadKey(sessionDir, projectId, sessionId, reader);
    const inFlight = this.inFlightTitleLoads.get(loadKey);
    if (inFlight !== undefined) return inFlight;

    const promise = this.getSessionTitleInternal(
      sessionDir,
      projectId,
      sessionId,
      reader,
    );
    this.inFlightTitleLoads.set(loadKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightTitleLoads.get(loadKey) === promise) {
        this.inFlightTitleLoads.delete(loadKey);
      }
    }
  }

  private async getSessionTitleInternal(
    sessionDir: string,
    projectId: UrlProjectId,
    sessionId: string,
    reader: ISessionReader,
  ): Promise<string | null> {
    const summary = await this.getSessionSummaryWithCache(
      sessionDir,
      projectId,
      sessionId,
      reader,
    );
    return summary?.title ?? null;
  }

  dispose(): void {
    this.warmup.stopWarmupProgressTimer();
    this.unsubscribeEventBus?.();
    this.unsubscribeEventBus = null;
  }
}
