import type * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  coverDevDependencyDrift,
  getDevReloadSourceRoot,
  initializeDevDependencyDrift,
  initializeDevManualRestart,
} from "../dev-reload-dependencies.js";
import {
  DevDependencyBaseline,
  watchDevDependencies,
} from "./DevDependencyWatcher.js";
import { watchDevManualRestart } from "./DevManualRestartWatcher.js";
import type { EventBus, SourceChangeEvent } from "./EventBus.js";
import { rescanUntilSettled } from "./SettlingRescan.js";
import {
  resolveSharedDirectory,
  watchSharedDirectory,
} from "./SharedDirectoryWatcher.js";
import {
  isBackendSourceFile,
  SourceTreeBaseline,
} from "./SourceTreeBaseline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface SourceWatcherOptions {
  /** EventBus to emit events to */
  eventBus: EventBus;
  /** Debounce delay in ms (default: 500) */
  debounceMs?: number;
  /** Backend source root (default: this server's own) */
  sourceDir?: string;
}

/**
 * Watches server source files for changes when running without tsx watch.
 * Emits source-change events so the UI can notify the user to reload.
 */
export class SourceWatcher {
  private eventBus: EventBus;
  private debounceMs: number;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private pendingVerifiedFiles: Set<string> = new Set();
  private pendingUnverifiedFiles: Set<string> = new Set();
  private pendingDependencyCheck = false;
  private watchDir: string;
  private stopWatchingDependencies?: () => void;
  private missedDependencyChanges = false;
  private stopWatchingRuntime?: () => void;
  private sources?: SourceTreeBaseline;
  private dependencies?: DevDependencyBaseline;
  private backend?: AbortController;
  /** Settles once `backend` has attached its watches or was stopped. */
  private startup?: Promise<void>;
  /** Baseline reads run one at a time. */
  private reads: Promise<unknown> = Promise.resolve();

  constructor(options: SourceWatcherOptions) {
    this.eventBus = options.eventBus;
    this.debounceMs = options.debounceMs ?? 500;
    this.watchDir = options.sourceDir ?? path.resolve(__dirname, "..");
  }

  static async startManual(
    options: SourceWatcherOptions,
  ): Promise<SourceWatcher | undefined> {
    // Every mode checks dependencies before a requested restart.
    await initializeDevDependencyDrift();
    const backend = process.env.NO_BACKEND_RELOAD === "true";
    if (!backend && process.env.NO_FRONTEND_RELOAD !== "true") return;
    await initializeDevManualRestart();
    const watcher = new SourceWatcher(options);
    await watcher.start(backend);
    return watcher;
  }

  /** Resolves once the backend watches cover every later write. */
  async start(watchBackend = true): Promise<void> {
    const root = getDevReloadSourceRoot();
    if (root && !this.stopWatchingRuntime) {
      this.stopWatchingRuntime = watchDevManualRestart(
        root,
        this.eventBus,
        this.debounceMs,
      );
    }
    if (!watchBackend) return;
    this.startup ??= this.startBackend(root);
    await this.startup;
  }

  private async startBackend(root: string | undefined): Promise<void> {
    this.backend = new AbortController();
    const { signal } = this.backend;
    const sources = new SourceTreeBaseline(this.watchDir, signal);
    const dependencies = root
      ? new DevDependencyBaseline(root, signal)
      : undefined;
    // Baselines precede their watches, so no write falls between the two.
    await Promise.all([sources.scan(), dependencies?.takeChanges()]);
    if (signal.aborted) return;
    this.sources = sources;
    this.dependencies = dependencies;
    const onGap = rescanUntilSettled(
      () => this.inOrder(() => this.reportMissedChanges(signal)),
      this.debounceMs,
      signal,
    );
    if (root) {
      await this.watchDependencies(root, signal, onGap);
      if (signal.aborted) return;
    }

    try {
      const resolved = await resolveSharedDirectory(this.watchDir);
      if (signal.aborted) return;
      const watcher = watchSharedDirectory(
        this.watchDir,
        { recursive: true, resolved },
        (_eventType, filename) => {
          if (this.watcher !== watcher) return;
          if (!filename) onGap();
          else if (isBackendSourceFile(filename))
            this.handleFileEvent(path.normalize(filename), false);
        },
      );
      this.watcher = watcher;
      watcher.on("observation-gap", onGap);
      watcher.on("error", (error) => {
        console.error("[SourceWatcher] Error:", error);
      });

      console.log(
        `[SourceWatcher] Watching ${this.watchDir} for source changes`,
      );
    } catch (error) {
      if (signal.aborted) return;
      console.error("[SourceWatcher] Failed to start:", error);
    }
    // Compare once more for writes made while the watches attached.
    onGap();
  }

  private watchDependencies(
    root: string,
    signal: AbortSignal,
    onGap: () => void,
  ): Promise<unknown> {
    const check = () => {
      if (signal.aborted) return;
      this.pendingDependencyCheck = true;
      this.scheduleEvent();
    };
    // Windows cannot watch the installed lockfile itself, so status reads also
    // ask for a check. One that is already due stays due.
    const recheck =
      process.platform === "win32"
        ? () => {
            if (!this.pendingDependencyCheck) check();
          }
        : undefined;
    let release: (() => void) | undefined;
    const setCoverage = (covered: boolean) => {
      release?.();
      release = covered ? coverDevDependencyDrift(recheck) : undefined;
    };
    const { ready, stop } = watchDevDependencies(
      root,
      check,
      () => {
        // Distrust earlier checks until one follows the gap.
        if (release) setCoverage(true);
        onGap();
      },
      setCoverage,
    );
    this.stopWatchingDependencies = () => {
      release?.();
      stop();
    };
    return ready;
  }

  /**
   * Stop watching for file changes.
   */
  stop(): void {
    // Closing one watch reports a gap on the others, so retire the scans first.
    this.backend?.abort();
    this.backend = undefined;
    this.startup = undefined;
    this.sources = undefined;
    this.dependencies = undefined;
    this.stopWatchingRuntime?.();
    this.stopWatchingRuntime = undefined;
    this.stopWatchingDependencies?.();
    this.stopWatchingDependencies = undefined;
    this.missedDependencyChanges = false;
    const { watcher } = this;
    this.watcher = null;
    watcher?.close();

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingVerifiedFiles.clear();
    this.pendingUnverifiedFiles.clear();
    this.pendingDependencyCheck = false;

    console.log("[SourceWatcher] Stopped");
  }

  /**
   * Check if watcher is active.
   */
  get isWatching(): boolean {
    return this.watcher !== null;
  }

  private inOrder(read: () => Promise<void>): Promise<void> {
    const result = this.reads.then(read);
    this.reads = result.catch(() => {});
    return result;
  }

  private async reportMissedChanges(signal: AbortSignal): Promise<void> {
    const { sources, dependencies } = this;
    if (signal.aborted) return;
    await sources?.scan((file) => this.handleFileEvent(file, true));
    if (signal.aborted) return;
    const inputs = await dependencies?.takeChanges();
    if (signal.aborted) return;
    if (inputs?.length) {
      this.missedDependencyChanges = true;
      for (const file of inputs) this.handleFileEvent(file, true);
    }
  }

  private handleFileEvent(filename: string, verified: boolean): void {
    if (!this.backend || this.backend.signal.aborted) return;
    if (verified) this.pendingVerifiedFiles.add(filename);
    else this.pendingUnverifiedFiles.add(filename);
    this.scheduleEvent();
  }

  private scheduleEvent(): void {
    const signal = this.backend?.signal;
    if (!signal || signal.aborted) return;
    // Batch backend source changes and dependency updates.
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.inOrder(() => this.emitEvent(signal)).catch((error) => {
        console.error("[SourceWatcher] Failed to report changes:", error);
      });
    }, this.debounceMs);
  }

  private async emitEvent(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const { sources, dependencies } = this;

    const files = new Set(this.pendingVerifiedFiles);
    this.pendingVerifiedFiles.clear();
    const unverifiedFiles = new Set(this.pendingUnverifiedFiles);
    this.pendingUnverifiedFiles.clear();
    const checkDependencies = this.pendingDependencyCheck;
    this.pendingDependencyCheck = false;
    let dependenciesChanged = this.missedDependencyChanges;
    this.missedDependencyChanges = false;

    // Native fs.watch events can fire on untouched files (e.g. Windows/Defender
    // reads); adopt each unverified file and keep it only if it differed.
    for (const file of unverifiedFiles) {
      if (signal.aborted) return;
      if (isBackendSourceFile(file) && (await sources?.adopt(file))) {
        files.add(file);
      }
    }
    if (signal.aborted) return;
    if (checkDependencies) {
      const changed = (await dependencies?.takeChanges()) ?? [];
      if (signal.aborted) return;
      for (const file of changed) {
        files.add(file);
        dependenciesChanged = true;
      }
    }
    if (files.size === 0) return;

    const event: SourceChangeEvent = {
      type: "source-change",
      target: "backend",
      files: [...files],
      ...(dependenciesChanged
        ? { dependencyDrift: dependencies?.currentDrift ?? null }
        : {}),
      timestamp: new Date().toISOString(),
    };

    console.log(`[SourceWatcher] Source changed: ${event.files.join(", ")}`);
    this.eventBus.emit(event);
  }
}
