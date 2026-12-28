import * as fs from "node:fs";
import * as path from "node:path";
import { getLogger } from "../logging/logger.js";
import { boundedErrorMetadata } from "../logging/stall-recording.js";
import { isCodexRolloutFileName } from "../utils/codexRolloutFiles.js";
import {
  CodexDateBucketRescan,
  type CodexRescanMetrics,
  type CodexRescanScope,
} from "./codex-date-bucket-rescan.js";
import {
  type FileFingerprint,
  type FileTreeScanMetrics,
  scanFileTree,
} from "./file-tree-fingerprints.js";
import {
  DirectoryWatchClosedError,
  watchSharedDirectory,
} from "./SharedDirectoryWatcher.js";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import type {
  EventBus,
  FileChangeEvent,
  FileChangeType,
  WatchProvider,
} from "./EventBus.js";

export interface FileWatcherOptions {
  /** Directory to watch (e.g., ~/.claude) */
  watchDir: string;
  /** Provider that owns this directory */
  provider: WatchProvider;
  /** EventBus to emit events to */
  eventBus: EventBus;
  /** Debounce delay in ms (default: 200) */
  debounceMs?: number;
  /**
   * Longest a path that keeps changing goes unpublished, in ms (default: 1000,
   * and never below `debounceMs`).
   */
  maxDebounceMs?: number;
  /** Fixed native metadata subtrees/files. Excluded trees are never scanned. */
  includePaths?: readonly string[];
  /** Native recursion and baseline traversal share the same explicit bound. */
  recursive?: boolean;
  /** Fixed files needing inode watches (macOS open SQLite WAL writes). Max 8. */
  watchFiles?: readonly string[];
  /**
   * Optional non-recursive watch on one fixed companion directory and up to
   * eight exact basenames (e.g., Antigravity's sibling `conversation_summaries.db`
   * and `-wal` without recursively watching neighboring trees like `brain/`).
   */
  companionWatchDir?: {
    dir: string;
    files: readonly string[];
  };
  /** Internal finite handover; never emitted onto the client activity stream. */
  onInitialBaseline?: () => void;
  /**
   * Optional periodic rescan interval (ms).
   * Useful on platforms where fs.watch may miss deep file writes.
   */
  periodicRescanMs?: number;
  /** Maximum adaptive periodic rescan delay in ms. */
  periodicRescanMaxBackoffMs?: number;
  /**
   * A provider-owned change signal created per watch. While it can vouch for
   * an interval, a periodic tick re-checks only the paths it names instead of
   * walking the whole tree.
   */
  periodicRescanHints?: () => FileWatcherChangeHints;
  /**
   * Longest a generic hinted watch goes without a full walk (10 minutes).
   * Codex covers missed removals through its own scoped backup schedule.
   */
  periodicFullRescanFloorMs?: number;
  /** Slow rescan log threshold in ms (default: 250). */
  rescanSlowLogThresholdMs?: number;
}

export interface FileWatcherChangeHints {
  /**
   * Absolute paths that may have changed since the previous call, or null
   * when the signal cannot vouch for that interval and a backup is needed.
   */
  changedPaths(): Promise<readonly string[] | null>;
  /** Length of the failure cooldown, or zero while reads are eligible. */
  readBackoffMs?(): number;
}

export type FileWatcherRescanReason = "fallback" | "periodic";
type FileWatcherBackoffReason =
  | "disabled"
  | "overlap"
  | "recovered"
  | "slow"
  | "unchanged";

export interface FileWatcherRescanMetrics
  extends Partial<Omit<CodexRescanMetrics, "scanMode">> {
  scanMode: "full" | CodexRescanMetrics["scanMode"];
  provider: WatchProvider;
  watchDir: string;
  reason: FileWatcherRescanReason;
  periodicRescanMs: number;
  periodicRescanCurrentMs: number;
  periodicRescanNextMs: number;
  periodicRescanMaxMs: number;
  periodicRescanBackoffReason: FileWatcherBackoffReason;
  durationMs: number;
  directoriesVisited: number;
  filesScanned: number;
  directoryReadErrors: number;
  statFailures: number;
  knownFilesBefore: number;
  currentFiles: number;
  knownFilesAfter: number;
  createEvents: number;
  modifyEvents: number;
  deleteEvents: number;
  emittedEvents: number;
  sessionEvents: number;
  agentSessionEvents: number;
  otherEvents: number;
  overlapSkipsSinceLast: number;
  overlapSkipsTotal: number;
}

export interface FileWatcherBaselineMetrics {
  provider: WatchProvider;
  watchDir: string;
  durationMs: number;
  directoriesVisited: number;
  filesScanned: number;
  filesIndexed: number;
  directoryReadErrors: number;
  statFailures: number;
  touchedPathsPreserved: number;
}

export type FileWatcherBaselineState =
  | "idle"
  | "scheduled"
  | "running"
  | "complete"
  | "failed"
  | "stopped";

const DEFAULT_MAX_DEBOUNCE_MS = 1000;
/** Bounds a fallback rescan's wait; looser than one path's, as it walks the tree. */
const MAX_RESCAN_WAIT_MS = 5000;
const WATCH_RECOVERY_BASE_MS = 250;
const MAX_WATCH_RECOVERY_ATTEMPTS = 5;
const WATCH_RECOVERY_STABILITY_MS = 30_000;

function canRecoverWatch(error: unknown): boolean {
  // Retry only identified transient failures. Shared watch budget failures
  // surface as EMFILE, and an unknown allocation failure must also stop here.
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return (
    error instanceof DirectoryWatchClosedError ||
    code === "ENOENT" ||
    code === "ENOTDIR"
  );
}

const DEFAULT_RESCAN_SLOW_LOG_THRESHOLD_MS = 250;
const PERIODIC_RESCAN_BACKOFF_RATIO = 0.5;
const PERIODIC_RESCAN_RECOVERY_RATIO = 0.1;
const PERIODIC_RESCAN_DEFAULT_MAX_BACKOFF_MS = 60 * 60 * 1000;

/** Process-unique, so no two watcher lifetimes share an observation epoch. */
let lastObservationEpoch = 0;

export class FileWatcher {
  /** An error code: messages quote the watched path, and this is published. */
  private observationError: string | null = null;
  private observationEpoch = 0;
  private watchDir: string;
  private provider: WatchProvider;
  private eventBus: EventBus;
  private debounceMs: number;
  private readonly maxDebounceMs: number;
  private readonly includePaths?: readonly string[];
  private readonly recursive: boolean;
  private readonly watchFiles: readonly string[];
  private readonly companionWatchDir?: {
    dir: string;
    files: readonly string[];
    fileSet: ReadonlySet<string>;
  };
  private companionWatcher: fs.FSWatcher | null = null;
  private readonly fileWatches = new Map<
    string,
    { identity: string; watcher: fs.FSWatcher }
  >();
  // Bun 1.3.14 on macOS misses writes even with an inode fs.watch. One
  // provider-owned timer stats at most eight fixed files, never a corpus.
  private readonly fixedFilePoll =
    !!process.versions.bun && process.platform === "darwin";
  private fixedFileTimer: NodeJS.Timeout | undefined;
  private readonly onInitialBaseline?: () => void;
  private periodicRescanMs: number;
  private periodicRescanCurrentMs: number;
  private periodicRescanMaxBackoffMs: number;
  private readonly createPeriodicRescanHints?: () => FileWatcherChangeHints;
  private periodicRescanHints?: FileWatcherChangeHints;
  private codexRescan?: CodexDateBucketRescan;
  private readonly periodicFullRescanFloorMs: number;
  private lastFullRescanAt = 0;
  private rescanSlowLogThresholdMs: number;
  private watcher: fs.FSWatcher | null = null;
  private started = false;
  private watchAttachedAt: number | undefined;
  private recoveryAttempts = 0;
  private recoveryTimer: NodeJS.Timeout | undefined;
  /** Paths with an unpublished change; `deadline` is set by the first of them. */
  private debounceTimers = new Map<
    string,
    { timer: NodeJS.Timeout; deadline: number }
  >();
  private rescanTimer: NodeJS.Timeout | null = null;
  private rescanDeadline = 0;
  private rescanInProgress = false;
  private rescanPromise: Promise<void> | null = null;
  private periodicRescanTimer: NodeJS.Timeout | null = null;
  private knownFileFingerprints: Map<string, FileFingerprint> = new Map();
  /**
   * Directories among them, known from events. A tree walk otherwise lists only
   * files, so it carries these over while it still finds them.
   */
  private readonly knownDirectories = new Set<string>();
  private lastRescanMetrics: FileWatcherRescanMetrics | null = null;
  private rescanOverlapSkipsSinceLast = 0;
  private rescanOverlapSkipsTotal = 0;
  private rescanRequestedDuringRun = false;
  private rescanTouchedPaths = new Set<string>();
  private lifecycleGeneration = 0;
  private initialBaselineState: FileWatcherBaselineState = "idle";
  private initialBaselinePromise: Promise<FileWatcherBaselineMetrics | null> | null =
    null;
  private initialBaselineMetrics: FileWatcherBaselineMetrics | null = null;
  private initialBaselineTouchedPaths = new Set<string>();
  private rescanRequestedDuringBaseline = false;

  constructor(options: FileWatcherOptions) {
    this.watchDir = options.watchDir;
    this.provider = options.provider;
    this.eventBus = options.eventBus;
    this.debounceMs = options.debounceMs ?? 200;
    this.maxDebounceMs = Math.max(
      this.debounceMs,
      options.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS,
    );
    this.includePaths = options.includePaths;
    this.recursive = options.recursive ?? true;
    this.watchFiles = options.watchFiles ?? [];
    if (
      this.watchFiles.length > 8 ||
      this.watchFiles.some(
        (name) =>
          path.isAbsolute(name) || name.includes(path.sep) || name === "..",
      )
    )
      throw new Error("FileWatcher requires at most eight fixed basenames");
    if (options.companionWatchDir) {
      const { dir, files } = options.companionWatchDir;
      if (
        files.length > 8 ||
        files.some(
          (name) =>
            !name ||
            path.isAbsolute(name) ||
            name.includes(path.sep) ||
            name === "." ||
            name === "..",
        )
      )
        throw new Error(
          "FileWatcher companionWatchDir requires at most eight fixed basenames",
        );
      this.companionWatchDir = {
        dir,
        files,
        fileSet: new Set(files),
      };
    }
    this.onInitialBaseline = options.onInitialBaseline;
    this.periodicRescanMs = options.periodicRescanMs ?? 0;
    this.periodicRescanCurrentMs = this.periodicRescanMs;
    this.periodicRescanMaxBackoffMs = Math.max(
      this.periodicRescanMs,
      options.periodicRescanMaxBackoffMs ??
        Math.max(
          PERIODIC_RESCAN_DEFAULT_MAX_BACKOFF_MS,
          this.periodicRescanMs * 12,
        ),
    );
    this.rescanSlowLogThresholdMs = Math.max(
      0,
      options.rescanSlowLogThresholdMs ?? DEFAULT_RESCAN_SLOW_LOG_THRESHOLD_MS,
    );
    this.createPeriodicRescanHints = options.periodicRescanHints;
    this.periodicFullRescanFloorMs =
      options.periodicFullRescanFloorMs ?? 10 * 60 * 1000;
  }

  /**
   * Start watching for file changes.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.attachWatch(false);
  }

  private attachWatch(recovering: boolean): void {
    try {
      const lifecycleGeneration = ++this.lifecycleGeneration;
      this.watcher = watchSharedDirectory(
        this.watchDir,
        { recursive: this.recursive },
        (eventType, filename) => {
          if (!this.isCurrentLifecycle(lifecycleGeneration)) return;
          if (!filename) {
            getLogger().debug(
              `[FileWatcher] Raw event provider=${this.provider} type=${eventType} file=<null> path=${this.watchDir}`,
            );
            this.scheduleRescan();
            return;
          }
          this.handleFileEvent(eventType, filename);
        },
      );

      const watcher = this.watcher;
      watcher.on("error", (error) => {
        if (this.watcher === watcher) this.failObservation(error);
      });
      watcher.on("close", () => {
        if (this.watcher === watcher)
          this.failObservation(
            new DirectoryWatchClosedError(
              "Directory watcher closed unexpectedly",
            ),
          );
      });
      watcher.on("observation-gap", () => {
        if (this.watcher === watcher) this.scheduleRescan();
      });
      this.refreshFileWatches();
      if (!this.watcher) return;
      if (this.companionWatchDir) {
        const companion = this.companionWatchDir;
        const companionWatcher = watchSharedDirectory(
          companion.dir,
          { recursive: false },
          (eventType, filename) => {
            if (this.companionWatcher !== companionWatcher) return;
            if (!filename) {
              for (const name of companion.files)
                this.handleAbsoluteFileEvent(
                  eventType,
                  path.join(companion.dir, name),
                  true,
                );
              return;
            }
            if (!companion.fileSet.has(filename)) return;
            this.handleAbsoluteFileEvent(
              eventType,
              path.join(companion.dir, filename),
              true,
            );
          },
        );
        this.companionWatcher = companionWatcher;
        companionWatcher.on("error", (error) => {
          if (this.companionWatcher === companionWatcher)
            this.failObservation(error);
        });
        companionWatcher.on("observation-gap", () => {
          if (this.companionWatcher === companionWatcher) this.scheduleRescan();
        });
        companionWatcher.on("close", () => {
          if (this.companionWatcher === companionWatcher)
            this.failObservation(
              new DirectoryWatchClosedError(
                "Companion directory watcher closed",
              ),
            );
        });
      }
      if (
        this.fixedFilePoll &&
        (this.watchFiles.length || this.companionWatchDir?.files.length)
      ) {
        this.fixedFileTimer = runOutsideRequestContext(() =>
          setInterval(() => {
            for (const name of this.watchFiles)
              this.handleFileEvent("change", name);
            if (this.companionWatchDir) {
              for (const name of this.companionWatchDir.files)
                this.handleAbsoluteFileEvent(
                  "change",
                  path.join(this.companionWatchDir.dir, name),
                  true,
                );
            }
          }, 1000),
        );
        this.fixedFileTimer.unref();
      }

      getLogger().info(`[FileWatcher] Watching ${this.watchDir}`);
      this.observationError = null;
      this.observationEpoch = ++lastObservationEpoch;
      this.watchAttachedAt = Date.now();
      this.scheduleInitialBaseline(lifecycleGeneration, recovering);

      if (this.periodicRescanMs > 0) {
        this.periodicRescanCurrentMs = this.periodicRescanMs;
        this.periodicRescanHints = this.createPeriodicRescanHints?.();
        if (
          this.provider === "codex" &&
          this.recursive &&
          !this.includePaths &&
          !this.companionWatchDir
        ) {
          this.codexRescan = new CodexDateBucketRescan(
            this.watchDir,
            this.periodicRescanMs,
            this.periodicRescanMaxBackoffMs,
          );
        }
        // The initial baseline is this watch's first full walk.
        this.lastFullRescanAt = Date.now();
        this.scheduleNextPeriodicRescan();
        getLogger().info(
          `[FileWatcher] Periodic rescan enabled (base=${this.periodicRescanMs}ms, max=${this.periodicRescanMaxBackoffMs}ms) for ${this.watchDir}`,
        );
      }
    } catch (error) {
      this.failObservation(error, "[FileWatcher] Failed to start:");
    }
  }

  private failObservation(
    error: unknown,
    logMessage = "[FileWatcher] Error:",
  ): void {
    if (
      this.watchAttachedAt !== undefined &&
      Date.now() - this.watchAttachedAt >= WATCH_RECOVERY_STABILITY_MS
    ) {
      this.recoveryAttempts = 0;
    }
    this.observationError = boundedErrorMetadata(error).errorCode;
    this.detachWatch();
    this.initialBaselineState = "failed";
    console.error(logMessage, error);

    this.clearRecoveryTimer();
    if (
      !this.started ||
      !canRecoverWatch(error) ||
      this.recoveryAttempts >= MAX_WATCH_RECOVERY_ATTEMPTS
    )
      return;

    const delay = WATCH_RECOVERY_BASE_MS * 2 ** this.recoveryAttempts;
    this.recoveryTimer = runOutsideRequestContext(() =>
      setTimeout(() => {
        this.recoveryTimer = undefined;
        this.recoveryAttempts += 1;
        this.attachWatch(true);
      }, delay),
    );
    this.recoveryTimer.unref();
  }

  private clearRecoveryTimer(): void {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  stop(): void {
    this.started = false;
    this.clearRecoveryTimer();
    this.recoveryAttempts = 0;
    this.detachWatch();
    this.knownFileFingerprints.clear();
    this.knownDirectories.clear();
    this.initialBaselineState = "stopped";
    getLogger().info("[FileWatcher] Stopped");
  }

  private detachWatch(): void {
    this.lifecycleGeneration += 1;
    this.watchAttachedAt = undefined;
    const watcher = this.watcher;
    const companion = this.companionWatcher;
    this.watcher = null;
    this.companionWatcher = null;
    watcher?.close();
    companion?.close();
    this.releaseFixedFiles();

    // Clear all debounce timers
    for (const { timer } of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }
    if (this.periodicRescanTimer) {
      clearTimeout(this.periodicRescanTimer);
      this.periodicRescanTimer = null;
    }
    this.periodicRescanHints = undefined;
    this.codexRescan = undefined;
    this.initialBaselineTouchedPaths.clear();
    this.rescanRequestedDuringBaseline = false;
    this.rescanRequestedDuringRun = false;
    this.rescanTouchedPaths.clear();
  }

  /**
   * Check if watcher is active.
   */
  get isWatching(): boolean {
    return this.watcher !== null && this.observationError === null;
  }

  /**
   * Identifies one uninterrupted observation of the tree, or null when events
   * may be missing: before the baseline, after an error, or once stopped.
   * Evidence gathered under an epoch stays current while that epoch holds.
   */
  getObservationEpoch(): number | null {
    return this.isWatching && this.initialBaselineState === "complete"
      ? this.observationEpoch
      : null;
  }

  getObservationDiagnostics() {
    return {
      watching: this.isWatching,
      baselineState: this.initialBaselineState,
      error: this.observationError,
      ...(this.recoveryTimer
        ? { recovering: true }
        : this.started && this.observationError !== null
          ? { circuitOpen: true }
          : {}),
    };
  }

  getLastRescanMetrics(): FileWatcherRescanMetrics | null {
    return this.lastRescanMetrics ? { ...this.lastRescanMetrics } : null;
  }

  getPeriodicRescanDelayMs(): number {
    return this.periodicRescanCurrentMs;
  }

  getInitialBaselineState(): FileWatcherBaselineState {
    return this.initialBaselineState;
  }

  getInitialBaselineMetrics(): FileWatcherBaselineMetrics | null {
    return this.initialBaselineMetrics
      ? { ...this.initialBaselineMetrics }
      : null;
  }

  async waitForInitialBaseline(): Promise<FileWatcherBaselineMetrics | null> {
    return this.initialBaselinePromise !== null
      ? await this.initialBaselinePromise
      : this.getInitialBaselineMetrics();
  }

  private scheduleInitialBaseline(
    lifecycleGeneration: number,
    recovering: boolean,
  ): void {
    // A detached scan stops after its outstanding filesystem batch drains.
    const previousScans = [this.initialBaselinePromise, this.rescanPromise];
    this.initialBaselineState = "scheduled";
    this.initialBaselineMetrics = null;
    this.initialBaselineTouchedPaths.clear();
    this.initialBaselinePromise = new Promise<void>((resolve) => {
      setImmediate(resolve);
    })
      .then(() => Promise.all(previousScans))
      .then(() => this.buildInitialBaseline(lifecycleGeneration, recovering));
  }

  private async buildInitialBaseline(
    lifecycleGeneration: number,
    recovering: boolean,
  ): Promise<FileWatcherBaselineMetrics | null> {
    if (!this.isCurrentLifecycle(lifecycleGeneration)) return null;
    this.initialBaselineState = "running";
    const startedAt = Date.now();
    const metrics: FileWatcherBaselineMetrics = {
      provider: this.provider,
      watchDir: this.watchDir,
      durationMs: 0,
      directoriesVisited: 0,
      filesScanned: 0,
      filesIndexed: 0,
      directoryReadErrors: 0,
      statFailures: 0,
      touchedPathsPreserved: 0,
    };
    const baseline = new Map<string, FileFingerprint>();
    const seenDirectories = new Set<string>();

    try {
      const completed = await this.scanDirAsync(
        this.watchDir,
        baseline,
        metrics,
        lifecycleGeneration,
        seenDirectories,
      );
      if (!completed || !this.isCurrentLifecycle(lifecycleGeneration)) {
        return null;
      }
      if (
        !(await this.statCompanionFiles(baseline, lifecycleGeneration)) ||
        !this.isCurrentLifecycle(lifecycleGeneration)
      ) {
        return null;
      }

      for (const filePath of baseline.keys()) {
        if (this.wasTouched(filePath, this.initialBaselineTouchedPaths)) {
          metrics.touchedPathsPreserved += 1;
          baseline.delete(filePath);
        }
      }
      for (const [filePath, fingerprint] of this.knownFileFingerprints) {
        if (
          !recovering ||
          this.wasTouched(filePath, this.initialBaselineTouchedPaths) ||
          this.isDirectoryStillThere(filePath, seenDirectories)
        ) {
          baseline.set(filePath, fingerprint);
        }
      }
      if (
        recovering &&
        !this.publishFingerprintChanges(baseline, lifecycleGeneration)
      )
        return null;
      this.knownFileFingerprints = baseline;
      this.codexRescan?.resetFiles(baseline.keys());
      metrics.filesIndexed = this.knownFileFingerprints.size;
      metrics.durationMs = Date.now() - startedAt;
      this.initialBaselineMetrics = { ...metrics };
      this.initialBaselineState = "complete";
      getLogger().debug(
        { event: "file_watcher_initial_baseline", ...metrics },
        "FILE_WATCHER: initial baseline complete",
      );
      this.onInitialBaseline?.();
      return { ...metrics };
    } catch (error) {
      if (this.isCurrentLifecycle(lifecycleGeneration)) {
        this.initialBaselineState = "failed";
        getLogger().warn(
          {
            event: "file_watcher_initial_baseline_failed",
            provider: this.provider,
            watchDir: this.watchDir,
            error: error instanceof Error ? error.message : String(error),
          },
          "FILE_WATCHER: initial baseline failed",
        );
      }
      return null;
    } finally {
      if (this.isCurrentLifecycle(lifecycleGeneration)) {
        this.initialBaselineTouchedPaths.clear();
        if (this.rescanRequestedDuringBaseline) {
          this.rescanRequestedDuringBaseline = false;
          setImmediate(() => {
            if (this.isCurrentLifecycle(lifecycleGeneration)) {
              void this.runRescan("fallback");
            }
          });
        }
      }
    }
  }

  private async statCompanionFiles(
    index: Map<string, FileFingerprint>,
    lifecycleGeneration: number | null,
  ): Promise<boolean> {
    if (!this.companionWatchDir) return true;
    for (const name of this.companionWatchDir.files) {
      if (
        lifecycleGeneration !== null &&
        !this.isCurrentLifecycle(lifecycleGeneration)
      ) {
        return false;
      }
      const fullPath = path.join(this.companionWatchDir.dir, name);
      try {
        const stats = await fs.promises.stat(fullPath);
        if (stats.isFile()) {
          index.set(fullPath, {
            mtimeMs: stats.mtimeMs,
            size: stats.size,
          });
        }
      } catch {
        // Optional companion file (e.g. -wal) may not exist.
      }
    }
    return (
      lifecycleGeneration === null ||
      this.isCurrentLifecycle(lifecycleGeneration)
    );
  }

  private async scanDirAsync(
    root: string,
    index: Map<string, FileFingerprint>,
    metrics: FileTreeScanMetrics,
    lifecycleGeneration: number | null,
    /** Collects directories: `index` holds only what the walk could stat. */
    seenDirectories: Set<string>,
    scope?: CodexRescanScope,
  ): Promise<boolean> {
    return scanFileTree({
      root,
      index,
      metrics,
      seenDirectories,
      scope,
      recursive: this.recursive,
      isCurrent: () =>
        lifecycleGeneration === null ||
        this.isCurrentLifecycle(lifecycleGeneration),
      includesPath: (fullPath) => this.includesPath(fullPath),
    });
  }

  /**
   * Whether a published directory keeps its fingerprint across a tree walk,
   * which has none for it. Judged by what the walk saw, after it: the
   * directory may be published while the walk runs, and a file may since
   * have taken its name.
   */
  private isDirectoryStillThere(
    filePath: string,
    seenDirectories: ReadonlySet<string>,
  ): boolean {
    return this.knownDirectories.has(filePath) && seenDirectories.has(filePath);
  }

  private isCurrentLifecycle(lifecycleGeneration: number): boolean {
    return (
      lifecycleGeneration === this.lifecycleGeneration && this.watcher !== null
    );
  }

  /** Whether an event named the path, or a directory above it, meanwhile. */
  private wasTouched(
    filePath: string,
    touchedPaths: ReadonlySet<string>,
  ): boolean {
    for (const touchedPath of touchedPaths) {
      if (
        filePath === touchedPath ||
        filePath.startsWith(`${touchedPath}${path.sep}`)
      ) {
        return true;
      }
    }
    return false;
  }

  private handleFileEvent(eventType: string, filename: string): void {
    const fullPath = path.join(this.watchDir, filename);
    if (!this.includesPath(fullPath)) return;
    this.handleAbsoluteFileEvent(eventType, fullPath, false);
  }

  private handleAbsoluteFileEvent(
    eventType: string,
    fullPath: string,
    isCompanion: boolean,
  ): void {
    this.refreshFileWatches();
    if (!this.watcher) return;
    const duringInitialBaseline =
      this.initialBaselineState === "scheduled" ||
      this.initialBaselineState === "running";
    if (duringInitialBaseline) {
      this.initialBaselineTouchedPaths.add(fullPath);
    }
    if (this.rescanInProgress) {
      this.rescanTouchedPaths.add(fullPath);
    }

    getLogger().debug(
      `[FileWatcher] Raw event provider=${this.provider} type=${eventType} companion=${isCompanion} path=${fullPath}`,
    );

    // Debounce per-file, up to the first unpublished change's deadline. An
    // event after that publication starts a new wait, so the last write is
    // always published too.
    const now = performance.now();
    const pending = this.debounceTimers.get(fullPath);
    clearTimeout(pending?.timer);
    const deadline = pending?.deadline ?? now + this.maxDebounceMs;
    const timer = setTimeout(
      () => {
        this.debounceTimers.delete(fullPath);
        this.emitEvent(fullPath, eventType, duringInitialBaseline);
      },
      Math.max(0, Math.min(this.debounceMs, deadline - now)),
    );
    this.debounceTimers.set(fullPath, { timer, deadline });
  }

  private emitEvent(
    fullPath: string,
    eventType: string,
    duringInitialBaseline = false,
  ): void {
    // Determine change type
    let changeType: FileChangeType;
    let fingerprint: FileFingerprint | undefined;
    let stats: fs.Stats | undefined;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      // An unreadable path is a missing one.
    }

    if (!stats) {
      if (this.knownFileFingerprints.has(fullPath)) {
        changeType = "delete";
        this.knownFileFingerprints.delete(fullPath);
        this.knownDirectories.delete(fullPath);
      } else if (duringInitialBaseline) {
        changeType = "delete";
      } else {
        // File never existed from our POV, skip
        return;
      }
    } else {
      fingerprint = { mtimeMs: stats.mtimeMs, size: stats.size };
      if (stats.isDirectory()) this.knownDirectories.add(fullPath);
      else this.knownDirectories.delete(fullPath);

      if (this.knownFileFingerprints.has(fullPath)) {
        const previousFingerprint = this.knownFileFingerprints.get(fullPath);
        if (
          previousFingerprint &&
          this.areFingerprintsEqual(previousFingerprint, fingerprint)
        ) {
          // No meaningful change; skip duplicate callback.
          return;
        }
        changeType = "modify";
      } else if (duringInitialBaseline) {
        // The baseline has not published yet, so an unknown path is more
        // likely pre-existing than new. Trust the raw event: only a rename
        // can have introduced the file within this window.
        changeType = eventType === "change" ? "modify" : "create";
      } else {
        changeType = "create";
      }
      this.knownFileFingerprints.set(fullPath, fingerprint);
    }

    this.emitFileChangeEvent(fullPath, changeType, undefined, fingerprint);
  }

  private emitFileChangeEvent(
    fullPath: string,
    changeType: FileChangeType,
    metrics?: FileWatcherRescanMetrics,
    fingerprint?: FileFingerprint,
  ): void {
    const relativePath = path.relative(this.watchDir, fullPath);
    if (changeType === "delete") this.codexRescan?.forgetFile(fullPath);
    else this.codexRescan?.noteFile(fullPath);

    const event: FileChangeEvent = {
      type: "file-change",
      provider: this.provider,
      path: fullPath,
      relativePath,
      ...([
        "claude",
        "codex",
        "grok",
        "opencode",
        "antigravity",
        "copilot",
      ].includes(this.provider)
        ? { nativeStorageScope: this.watchDir }
        : {}),
      changeType,
      timestamp: new Date().toISOString(),
      ...fingerprint,
      fileType: this.parseFileType(relativePath),
    };

    if (metrics) {
      metrics.emittedEvents += 1;
      if (changeType === "create") metrics.createEvents += 1;
      if (changeType === "modify") metrics.modifyEvents += 1;
      if (changeType === "delete") metrics.deleteEvents += 1;
      if (event.fileType === "session") {
        metrics.sessionEvents += 1;
      } else if (event.fileType === "agent-session") {
        metrics.agentSessionEvents += 1;
      } else {
        metrics.otherEvents += 1;
      }
    }

    getLogger().debug(
      `[FileWatcher] Emitting file-change provider=${event.provider} changeType=${event.changeType} fileType=${event.fileType} relativePath=${event.relativePath}`,
    );

    this.eventBus.emit(event);
  }

  /**
   * When fs.watch provides no filename (common on macOS under load) or may
   * have missed a write, rescan the tree and synthesize events from
   * fingerprint/delete deltas.
   */
  private scheduleRescan(): void {
    const now = performance.now();
    if (this.rescanTimer) {
      clearTimeout(this.rescanTimer);
    } else {
      this.rescanDeadline = now + MAX_RESCAN_WAIT_MS;
    }

    getLogger().debug(
      `[FileWatcher] Scheduling fallback rescan provider=${this.provider}`,
    );

    this.rescanTimer = setTimeout(
      () => {
        this.rescanTimer = null;
        void this.runRescan("fallback");
      },
      Math.max(
        0,
        Math.min(Math.max(this.debounceMs * 2, 400), this.rescanDeadline - now),
      ),
    );
  }

  private runRescan(
    reason: FileWatcherRescanReason,
    scope?: CodexRescanScope,
    hintBackoffMs = 0,
  ): Promise<void> {
    const scan = (
      scope
        ? this.rescanAndEmit(reason, scope, hintBackoffMs)
        : this.rescanAndEmit(reason)
    ).catch((error) => {
      getLogger().error(
        {
          event: "file_watcher_rescan_failed",
          provider: this.provider,
          watchDir: this.watchDir,
          reason,
          error: error instanceof Error ? error.message : String(error),
        },
        "FILE_WATCHER: rescan failed",
      );
    });
    if (this.rescanInProgress) this.rescanPromise ??= scan;
    return scan;
  }

  private scheduleNextPeriodicRescan(): void {
    if (this.periodicRescanMs <= 0 || !this.watcher) return;
    if (this.periodicRescanTimer) {
      clearTimeout(this.periodicRescanTimer);
    }

    const lifecycleGeneration = this.lifecycleGeneration;
    this.periodicRescanTimer = setTimeout(() => {
      this.periodicRescanTimer = null;
      void this.runPeriodicCheck().finally(() => {
        if (this.isCurrentLifecycle(lifecycleGeneration))
          this.scheduleNextPeriodicRescan();
      });
    }, this.periodicRescanCurrentMs);
  }

  /**
   * Hinted paths go through the ordinary event path, whose fingerprint check
   * drops what native events already reported. Codex paces filesystem work
   * separately so hint checks can stay at the configured cadence.
   */
  private async runPeriodicCheck(): Promise<void> {
    const lifecycleGeneration = this.lifecycleGeneration;
    const hints = this.periodicRescanHints;
    const paths = hints ? await hints.changedPaths().catch(() => null) : null;
    if (!this.isCurrentLifecycle(lifecycleGeneration)) return;
    if (
      !this.codexRescan &&
      (paths === null ||
        Date.now() - this.lastFullRescanAt >= this.periodicFullRescanFloorMs)
    )
      return this.runRescan("periodic");
    this.periodicRescanCurrentMs = this.periodicRescanMs;
    for (const fullPath of paths ?? []) {
      const relativePath = path.relative(this.watchDir, fullPath);
      if (
        relativePath &&
        relativePath !== ".." &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
      )
        this.handleFileEvent("change", relativePath);
    }
    const hintBackoffMs = hints?.readBackoffMs?.() ?? 0;
    const scope = this.codexRescan?.plan(paths === null, hintBackoffMs);
    if (scope) await this.runRescan("periodic", scope, hintBackoffMs);
  }

  private async rescanAndEmit(
    reason: FileWatcherRescanReason,
    scope?: CodexRescanScope,
    hintBackoffMs = 0,
  ): Promise<void> {
    if (
      this.initialBaselineState === "scheduled" ||
      this.initialBaselineState === "running"
    ) {
      if (!scope) this.rescanRequestedDuringBaseline = true;
      this.rescanOverlapSkipsSinceLast += 1;
      this.rescanOverlapSkipsTotal += 1;
      return;
    }
    if (this.rescanInProgress) {
      if (!scope) this.rescanRequestedDuringRun = true;
      this.rescanOverlapSkipsSinceLast += 1;
      this.rescanOverlapSkipsTotal += 1;
      getLogger().debug(
        {
          event: "file_watcher_rescan_skipped",
          provider: this.provider,
          watchDir: this.watchDir,
          reason,
          periodicRescanMs: this.periodicRescanMs,
          periodicRescanCurrentMs: this.periodicRescanCurrentMs,
          periodicRescanNextMs: this.periodicRescanCurrentMs,
          periodicRescanMaxMs: this.periodicRescanMaxBackoffMs,
          periodicRescanBackoffReason:
            this.periodicRescanMs > 0 ? "overlap" : "disabled",
          overlapSkipsSinceLast: this.rescanOverlapSkipsSinceLast,
          overlapSkipsTotal: this.rescanOverlapSkipsTotal,
        },
        "FILE_WATCHER: rescan skipped; already in progress",
      );
      return;
    }
    this.rescanInProgress = true;
    this.rescanRequestedDuringRun = false;
    this.rescanTouchedPaths.clear();
    const metrics = this.createRescanMetrics(reason);
    const startedAt = Date.now();
    const generation = this.lifecycleGeneration;
    const lifecycleGeneration = this.watcher ? generation : null;
    const seenDirectories = new Set<string>();
    const codexRescan = this.codexRescan;
    let completed = false;

    try {
      getLogger().debug(
        `[FileWatcher] Running ${reason} rescan provider=${this.provider}`,
      );
      const current = new Map<string, FileFingerprint>();
      metrics.knownFilesBefore = this.knownFileFingerprints.size;
      completed = await this.scanDirAsync(
        this.watchDir,
        current,
        metrics,
        lifecycleGeneration,
        seenDirectories,
        scope,
      );
      if (completed && !scope) {
        completed = await this.statCompanionFiles(current, lifecycleGeneration);
      }
      if (
        lifecycleGeneration !== null &&
        !this.isCurrentLifecycle(lifecycleGeneration)
      ) {
        completed = false;
      }
      if (!completed) return;

      for (const filePath of current.keys()) {
        if (this.wasTouched(filePath, this.rescanTouchedPaths)) {
          current.delete(filePath);
        }
      }
      const previousPaths =
        scope && codexRescan
          ? codexRescan.knownPaths(scope)
          : this.knownFileFingerprints.keys();
      const missing: string[] = [];
      for (const filePath of previousPaths) {
        const fingerprint = this.knownFileFingerprints.get(filePath);
        if (!fingerprint) continue;
        if (
          this.wasTouched(filePath, this.rescanTouchedPaths) ||
          this.isDirectoryStillThere(filePath, seenDirectories) ||
          scope?.isUnreadable(filePath)
        ) {
          current.set(filePath, fingerprint);
        } else if (!current.has(filePath)) missing.push(filePath);
      }

      completed = this.publishFingerprintChanges(
        current,
        generation,
        metrics,
        missing,
      );
      if (!completed) return;
      if (scope) {
        for (const filePath of missing)
          this.knownFileFingerprints.delete(filePath);
        for (const [filePath, fingerprint] of current)
          this.knownFileFingerprints.set(filePath, fingerprint);
      } else this.knownFileFingerprints = current;
      metrics.currentFiles = this.knownFileFingerprints.size;
      metrics.knownFilesAfter = this.knownFileFingerprints.size;
    } finally {
      const runAgain = this.rescanRequestedDuringRun;
      this.rescanRequestedDuringRun = false;
      this.rescanInProgress = false;
      this.rescanPromise = null;
      this.rescanTouchedPaths.clear();
      if (completed) {
        if (!scope) this.lastFullRescanAt = Date.now();
        metrics.durationMs = Date.now() - startedAt;
        metrics.overlapSkipsSinceLast = this.rescanOverlapSkipsSinceLast;
        metrics.overlapSkipsTotal = this.rescanOverlapSkipsTotal;
        if (scope && codexRescan) {
          Object.assign(
            metrics,
            codexRescan.complete(
              scope,
              seenDirectories,
              metrics.durationMs,
              metrics.overlapSkipsSinceLast > 0,
              hintBackoffMs,
            ),
          );
        } else this.updatePeriodicRescanBackoff(metrics);
        this.lastRescanMetrics = { ...metrics };
        this.logRescanMetrics(metrics);
        this.rescanOverlapSkipsSinceLast = 0;
      }
      if (
        runAgain &&
        (lifecycleGeneration === null ||
          this.isCurrentLifecycle(lifecycleGeneration))
      ) {
        setImmediate(() => {
          if (
            lifecycleGeneration === null ||
            this.isCurrentLifecycle(lifecycleGeneration)
          )
            void this.runRescan("fallback");
        });
      }
    }
  }

  private publishFingerprintChanges(
    current: Map<string, FileFingerprint>,
    generation: number,
    metrics?: FileWatcherRescanMetrics,
    previousPaths: Iterable<string> = this.knownFileFingerprints.keys(),
  ): boolean {
    for (const [fullPath, fingerprint] of current.entries()) {
      const previousFingerprint = this.knownFileFingerprints.get(fullPath);
      if (
        previousFingerprint === undefined ||
        !this.areFingerprintsEqual(previousFingerprint, fingerprint)
      ) {
        this.emitFileChangeEvent(
          fullPath,
          previousFingerprint === undefined ? "create" : "modify",
          metrics,
          fingerprint,
        );
        if (generation !== this.lifecycleGeneration) return false;
      }
    }

    for (const fullPath of previousPaths) {
      if (!current.has(fullPath)) {
        this.knownDirectories.delete(fullPath);
        this.emitFileChangeEvent(fullPath, "delete", metrics);
        if (generation !== this.lifecycleGeneration) return false;
      }
    }
    return true;
  }

  private areFingerprintsEqual(
    left: FileFingerprint,
    right: FileFingerprint,
  ): boolean {
    return left.mtimeMs === right.mtimeMs && left.size === right.size;
  }

  private createRescanMetrics(
    reason: FileWatcherRescanReason,
  ): FileWatcherRescanMetrics {
    return {
      provider: this.provider,
      watchDir: this.watchDir,
      reason,
      scanMode: "full",
      periodicRescanMs: this.periodicRescanMs,
      periodicRescanCurrentMs: this.periodicRescanCurrentMs,
      periodicRescanNextMs: this.periodicRescanCurrentMs,
      periodicRescanMaxMs: this.periodicRescanMaxBackoffMs,
      periodicRescanBackoffReason:
        this.periodicRescanMs > 0 ? "unchanged" : "disabled",
      durationMs: 0,
      directoriesVisited: 0,
      filesScanned: 0,
      directoryReadErrors: 0,
      statFailures: 0,
      knownFilesBefore: this.knownFileFingerprints.size,
      currentFiles: 0,
      knownFilesAfter: this.knownFileFingerprints.size,
      createEvents: 0,
      modifyEvents: 0,
      deleteEvents: 0,
      emittedEvents: 0,
      sessionEvents: 0,
      agentSessionEvents: 0,
      otherEvents: 0,
      overlapSkipsSinceLast: this.rescanOverlapSkipsSinceLast,
      overlapSkipsTotal: this.rescanOverlapSkipsTotal,
    };
  }

  private updatePeriodicRescanBackoff(metrics: FileWatcherRescanMetrics): void {
    if (metrics.reason !== "periodic" || this.periodicRescanMs <= 0) {
      metrics.periodicRescanBackoffReason =
        this.periodicRescanMs > 0 ? "unchanged" : "disabled";
      metrics.periodicRescanCurrentMs = this.periodicRescanCurrentMs;
      metrics.periodicRescanNextMs = this.periodicRescanCurrentMs;
      return;
    }

    const currentDelayMs = this.periodicRescanCurrentMs;
    const slowThresholdMs = Math.max(
      1,
      Math.floor(currentDelayMs * PERIODIC_RESCAN_BACKOFF_RATIO),
    );
    const recoveryThresholdMs = Math.max(
      1,
      Math.floor(currentDelayMs * PERIODIC_RESCAN_RECOVERY_RATIO),
    );
    let nextDelayMs = currentDelayMs;
    let reason: FileWatcherBackoffReason = "unchanged";

    if (
      metrics.overlapSkipsSinceLast > 0 ||
      metrics.durationMs >= slowThresholdMs
    ) {
      nextDelayMs = Math.max(
        this.periodicRescanMs,
        currentDelayMs * 2,
        Math.ceil(metrics.durationMs * 2),
      );
      reason = metrics.overlapSkipsSinceLast > 0 ? "overlap" : "slow";
    } else if (
      currentDelayMs > this.periodicRescanMs &&
      metrics.durationMs <= recoveryThresholdMs
    ) {
      nextDelayMs = Math.max(
        this.periodicRescanMs,
        Math.ceil(currentDelayMs / 2),
      );
      reason = nextDelayMs < currentDelayMs ? "recovered" : "unchanged";
    }

    nextDelayMs = Math.min(this.periodicRescanMaxBackoffMs, nextDelayMs);
    this.periodicRescanCurrentMs = nextDelayMs;
    metrics.periodicRescanCurrentMs = currentDelayMs;
    metrics.periodicRescanNextMs = nextDelayMs;
    metrics.periodicRescanBackoffReason = reason;
  }

  private logRescanMetrics(metrics: FileWatcherRescanMetrics): void {
    const payload = {
      event: "file_watcher_rescan",
      ...metrics,
    };
    if (metrics.durationMs >= this.rescanSlowLogThresholdMs) {
      getLogger().warn(payload, "FILE_WATCHER: slow rescan");
      return;
    }
    getLogger().debug(payload, "FILE_WATCHER: rescan complete");
  }

  private parseFileType(relativePath: string): FileChangeEvent["fileType"] {
    switch (this.provider) {
      case "opencode":
        return "agent-session";
      case "claude":
        return this.parseClaudeFileType(relativePath);
      case "codex":
        return this.parseCodexFileType(relativePath);
      case "pi":
        return this.parsePiFileType(relativePath);
      case "copilot":
        return relativePath.split(path.sep).length === 2 &&
          path.basename(relativePath) === "events.jsonl"
          ? "session"
          : "other";
      case "grok": {
        const parts = relativePath.split(path.sep);
        if (parts.includes("subagents")) return "agent-session";
        return [
          "summary.json",
          "updates.jsonl",
          "chat_history.jsonl",
          "events.jsonl",
        ].includes(path.basename(relativePath))
          ? "session"
          : "other";
      }
      case "antigravity": {
        const normalized = relativePath.replace(/\\/g, "/");
        const base = path.posix.basename(normalized);
        if (
          base === "conversation_summaries.db" ||
          base === "conversation_summaries.db-wal"
        )
          return "session";
        return /^(?:conversations\/)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.db(?:-wal)?$/i.test(
          normalized,
        )
          ? "session"
          : "other";
      }
    }
  }

  private includesPath(fullPath: string): boolean {
    const suffix = path.relative(this.watchDir, fullPath);
    return (
      !this.includePaths ||
      this.includePaths.some(
        (included) =>
          suffix === included ||
          suffix.startsWith(`${included}${path.sep}`) ||
          included.startsWith(`${suffix}${path.sep}`),
      )
    );
  }

  private refreshFileWatches(): void {
    if (this.fixedFilePoll || !this.watcher) return;
    const targets: Array<{
      key: string;
      fullPath: string;
      isCompanion: boolean;
    }> = this.watchFiles.map((name) => ({
      key: name,
      fullPath: path.join(this.watchDir, name),
      isCompanion: false,
    }));
    if (this.companionWatchDir) {
      for (const name of this.companionWatchDir.files) {
        targets.push({
          key: `companion:${name}`,
          fullPath: path.join(this.companionWatchDir.dir, name),
          isCompanion: true,
        });
      }
    }
    for (const target of targets) {
      const { key, fullPath, isCompanion } = target;
      const previous = this.fileWatches.get(key);
      let identity: string;
      try {
        const s = fs.lstatSync(fullPath);
        if (!s.isFile())
          throw Object.assign(new Error("Native watch file unavailable"), {
            code: "ENOENT",
          });
        identity = `${s.dev}:${s.ino}`;
      } catch (error) {
        this.fileWatches.delete(key);
        previous?.watcher.close();
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        this.failObservation(error);
        return;
      }
      if (previous?.identity === identity) continue;
      this.fileWatches.delete(key);
      previous?.watcher.close();
      try {
        const watcher = runOutsideRequestContext(() =>
          fs.watch(fullPath, { persistent: false }, (event) => {
            if (this.fileWatches.get(key)?.watcher === watcher)
              this.handleAbsoluteFileEvent(event, fullPath, isCompanion);
          }),
        );
        this.fileWatches.set(key, { identity, watcher });
        watcher.on("error", (error) => {
          if (this.fileWatches.get(key)?.watcher === watcher)
            this.failObservation(error);
        });
        watcher.on("close", () => {
          if (this.fileWatches.get(key)?.watcher === watcher)
            this.failObservation(
              new DirectoryWatchClosedError(
                "Native metadata file watcher closed",
              ),
            );
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        this.failObservation(error);
        return;
      }
    }
  }

  private releaseFixedFiles(): void {
    if (this.fixedFileTimer) clearInterval(this.fixedFileTimer);
    this.fixedFileTimer = undefined;
    const watches = [...this.fileWatches.values()];
    this.fileWatches.clear();
    for (const value of watches) value.watcher.close();
  }

  private parseClaudeFileType(
    relativePath: string,
  ): FileChangeEvent["fileType"] {
    // Watching ~/.claude/projects - relativePath is {hash}/{session}.jsonl
    const basename = path.basename(relativePath);
    if (
      basename.startsWith("agent-") &&
      (basename.endsWith(".jsonl") || basename.endsWith(".meta.json"))
    ) {
      return "agent-session";
    }
    if (relativePath.endsWith(".jsonl")) {
      return "session";
    }
    return "other";
  }

  private parseCodexFileType(
    relativePath: string,
  ): FileChangeEvent["fileType"] {
    // Watching ~/.codex/sessions - relativePath is {year}/{month}/{day}/rollout-*.jsonl[.zst]
    if (isCodexRolloutFileName(path.basename(relativePath))) {
      return "session";
    }
    return "other";
  }

  private parsePiFileType(relativePath: string): FileChangeEvent["fileType"] {
    // Watching ~/.pi/agent/sessions - relativePath is {encoded-cwd}/{ts}_{uuid}.jsonl.
    if (relativePath.endsWith(".jsonl")) {
      return "session";
    }
    return "other";
  }
}
