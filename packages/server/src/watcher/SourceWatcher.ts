import type * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  getDevDependencyDrift,
  getDevManualRestartStatus,
  initializeDevManualRestart,
  getDevReloadSourceRoot,
  initializeDevDependencyDrift,
  isDevReloadPreflightSkipped,
} from "../dev-reload-dependencies.js";
import {
  watchDevDependencies,
  watchDevInputs,
} from "./DevDependencyWatcher.js";
import type { EventBus, SourceChangeEvent } from "./EventBus.js";
import { watchSharedDirectory } from "./SharedDirectoryWatcher.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface SourceWatcherOptions {
  /** EventBus to emit events to */
  eventBus: EventBus;
  /** Debounce delay in ms (default: 500) */
  debounceMs?: number;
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
  private pendingFiles: Set<string> = new Set();
  private watchDir: string;
  private stopWatchingDependencies?: () => void;
  private dependencyInputsChanged = false;
  private stopWatchingRuntime?: () => void;
  private runtimeInputsChanged = false;
  private runtimeStatus?: ReturnType<typeof getDevManualRestartStatus>;

  constructor(options: SourceWatcherOptions) {
    this.eventBus = options.eventBus;
    this.debounceMs = options.debounceMs ?? 500;
    // Watch the src directory relative to this file's location
    this.watchDir = path.resolve(__dirname, "..");
  }

  static async startManual(
    options: SourceWatcherOptions,
  ): Promise<SourceWatcher | undefined> {
    const backend = process.env.NO_BACKEND_RELOAD === "true";
    if (!backend && process.env.NO_FRONTEND_RELOAD !== "true") return;
    await Promise.all([
      initializeDevDependencyDrift(),
      initializeDevManualRestart(),
    ]);
    const watcher = new SourceWatcher(options);
    watcher.start(backend);
    return watcher;
  }

  start(watchBackend = true): void {
    if (!this.stopWatchingRuntime) {
      this.updateRuntimeWatch(getDevManualRestartStatus());
    }
    if (!watchBackend) return;
    const root = getDevReloadSourceRoot();
    if (root && !this.stopWatchingDependencies) {
      let skipPreflight = isDevReloadPreflightSkipped(root);
      this.stopWatchingDependencies = watchDevDependencies(root, (file) => {
        if (file === ".env") {
          const nextSkip = isDevReloadPreflightSkipped(root);
          if (nextSkip === skipPreflight) return;
          skipPreflight = nextSkip;
        }
        this.dependencyInputsChanged = true;
        this.handleFileEvent(file);
      });
    }
    if (this.watcher) return;

    try {
      this.watcher = watchSharedDirectory(
        this.watchDir,
        { recursive: true },
        (_eventType, filename) => {
          if (filename && this.isSourceFile(filename)) {
            this.handleFileEvent(filename);
          }
        },
      );

      this.watcher.on("error", (error) => {
        console.error("[SourceWatcher] Error:", error);
      });

      console.log(
        `[SourceWatcher] Watching ${this.watchDir} for source changes`,
      );
    } catch (error) {
      console.error("[SourceWatcher] Failed to start:", error);
    }
  }

  /**
   * Stop watching for file changes.
   */
  stop(): void {
    this.stopWatchingDependencies?.();
    this.stopWatchingDependencies = undefined;
    this.dependencyInputsChanged = false;
    this.stopWatchingRuntime?.();
    this.stopWatchingRuntime = undefined;
    this.runtimeStatus = undefined;
    this.runtimeInputsChanged = false;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingFiles.clear();

    console.log("[SourceWatcher] Stopped");
  }

  /**
   * Check if watcher is active.
   */
  get isWatching(): boolean {
    return this.watcher !== null;
  }

  private isSourceFile(filename: string): boolean {
    // Watch TypeScript files but ignore node_modules and dist
    return (
      (filename.endsWith(".ts") || filename.endsWith(".tsx")) &&
      !filename.includes("node_modules") &&
      !filename.includes("dist")
    );
  }

  private updateRuntimeWatch(
    next: ReturnType<typeof getDevManualRestartStatus>,
  ) {
    const previous = this.runtimeStatus;
    this.runtimeStatus = next;
    if (
      !next ||
      (isDeepStrictEqual(previous?.files, next.files) &&
        previous?.descriptorPath === next.descriptorPath)
    )
      return;

    this.stopWatchingRuntime?.();
    const root = getDevReloadSourceRoot();
    if (!root) return;
    const onChange = () => {
      this.runtimeInputsChanged = true;
      this.scheduleEvent();
    };
    const stopSource = watchDevInputs(root, next.files, onChange);
    const stopDescriptor =
      next.descriptorPath &&
      watchDevInputs(
        path.dirname(next.descriptorPath),
        [path.basename(next.descriptorPath)],
        onChange,
      );
    this.stopWatchingRuntime = () => {
      stopSource();
      if (stopDescriptor) stopDescriptor();
    };
  }

  private handleFileEvent(filename: string): void {
    this.pendingFiles.add(filename);
    this.scheduleEvent();
  }

  private scheduleEvent(): void {
    // Batch runtime and backend source changes using the same debounce.
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.emitEvent();
    }, this.debounceMs);
  }

  private emitEvent(): void {
    this.debounceTimer = null;
    if (this.runtimeInputsChanged) {
      this.runtimeInputsChanged = false;
      const previous = this.runtimeStatus?.notice;
      const next = getDevManualRestartStatus();
      this.updateRuntimeWatch(next);
      if (!isDeepStrictEqual(previous, next?.notice)) {
        this.eventBus.emit({
          type: "dev-manual-restart-changed",
          manualRestartNotice: next?.notice ?? null,
          timestamp: new Date().toISOString(),
        });
      }
    }
    if (this.pendingFiles.size === 0) return;

    const files = Array.from(this.pendingFiles);
    this.pendingFiles.clear();

    const event: SourceChangeEvent = {
      type: "source-change",
      target: "backend",
      files,
      ...(this.dependencyInputsChanged
        ? { dependencyDrift: getDevDependencyDrift() ?? null }
        : {}),
      timestamp: new Date().toISOString(),
    };

    this.dependencyInputsChanged = false;
    console.log(`[SourceWatcher] Source changed: ${files.join(", ")}`);
    this.eventBus.emit(event);
  }
}
