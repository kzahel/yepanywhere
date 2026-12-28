import { createHash } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { posix, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DevDependencyDrift } from "@yep-anywhere/shared/safe-restart";
import {
  getDevDependencyDriftAsync,
  isDevReloadPreflightSkippedAsync,
} from "../dev-reload-dependencies.js";
import { watchSharedDirectory } from "./SharedDirectoryWatcher.js";
import { readFileFingerprint } from "./SourceTreeBaseline.js";

const inputs = [
  ".env",
  "pnpm-lock.yaml",
  "package.json",
  "packages/server/package.json",
  "packages/shared/package.json",
  "packages/client/package.json",
  // A native Windows watcher can prevent pnpm from replacing its store.
  // Its stand-in can miss a write to the lockfile that a drift check reads.
  process.platform === "win32"
    ? "node_modules/.modules.yaml"
    : "node_modules/.pnpm/lock.yaml",
];

export function watchDevDependencies(
  root: string,
  onChange: (file: string) => void,
  onGap?: () => void,
  onCoverage?: (covered: boolean) => void,
): () => void {
  return watchDevInputs(root, inputs, onChange, onGap, onCoverage);
}

interface InputState {
  metadata?: string;
  sha256?: string;
}

async function readInput(
  path: string,
  signal: AbortSignal,
  previous: InputState = {},
): Promise<InputState> {
  try {
    const metadata = await readFileFingerprint(path);
    if (signal.aborted || metadata === previous.metadata) return previous;
    if (!metadata) return {};
    const contents = await readFile(path, { signal });
    return {
      metadata,
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
  } catch {
    // Unreadable for now is not evidence of a change.
    return previous;
  }
}

/**
 * The dependency inputs as last reported, or as first read.
 *
 * Callers must not overlap `takeChanges` calls.
 */
export class DevDependencyBaseline {
  /** One entry per fixed input. */
  private readonly contents = new Map<string, InputState>();
  private skipPreflight = false;
  private drift: DevDependencyDrift | undefined;

  constructor(
    private readonly root: string,
    private readonly signal: AbortSignal,
  ) {}

  get currentDrift(): DevDependencyDrift | undefined {
    return this.drift;
  }

  /**
   * Adopts the current state and resolves to the inputs that differed. The
   * result is incomplete after an abort.
   */
  async takeChanges(): Promise<string[]> {
    const changed: string[] = [];
    if (this.signal.aborted) return changed;
    const previousDrift = this.drift;
    try {
      const skipped = await isDevReloadPreflightSkippedAsync(
        this.root,
        this.signal,
      );
      if (this.signal.aborted) return changed;
      const drift = await getDevDependencyDriftAsync(this.signal, skipped);
      if (this.signal.aborted) return changed;
      this.drift = drift;
      if (skipped !== this.skipPreflight) {
        this.skipPreflight = skipped;
        changed.push(".env");
      }
    } catch (error) {
      if (this.signal.aborted) return changed;
      throw error;
    }
    for (const file of inputs) {
      if (file === ".env") continue;
      const previous = this.contents.get(file);
      const next = await readInput(
        join(this.root, file),
        this.signal,
        previous,
      );
      if (this.signal.aborted) return changed;
      this.contents.set(file, next);
      if (next.sha256 !== previous?.sha256) changed.push(file);
    }
    // Drift also reads the installed lockfile, which Windows does not watch.
    if (!changed.length && !isDeepStrictEqual(this.drift, previousDrift)) {
      const issues = (this.drift ?? previousDrift)?.issues ?? [];
      changed.push(...issues.map(({ path }) => path));
    }
    return changed;
  }
}

export function watchDevInputs(
  root: string,
  inputs: readonly string[],
  onChange: (file: string) => void,
  /** A write to the inputs may have gone unreported. */
  onGap?: () => void,
  /** Whether later writes to every input will be reported, when that changes. */
  onCoverage?: (covered: boolean) => void,
): () => void {
  // One lease per ancestor of the fixed input paths. Watching the parent of
  // each directory also covers missing or atomically replaced directories.
  const watchers = new Map<string, FSWatcher>();
  /** Directories without a watch that no other watch here will restore. */
  const uncovered = new Set<string>();
  const isWithin = (path: string, directory: string) =>
    directory === "." || path === directory || path.startsWith(`${directory}/`);
  const lose = (directory: string, error: unknown) => {
    // A live parent watch reattaches a directory that is merely missing.
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      directory !== "." &&
      watchers.has(posix.dirname(directory))
    )
      return;
    uncovered.add(directory);
    onCoverage?.(false);
  };
  const release = (directory: string) => {
    const closing = [...watchers].filter(([path]) => isWithin(path, directory));
    // Closing one watch reports a gap on its siblings, so disown them all first.
    for (const [path] of closing) watchers.delete(path);
    for (const [, watcher] of closing) watcher.close();
  };

  function reattach(directory: string, paths: string[]) {
    const wasCovered = uncovered.size === 0;
    release(directory);
    for (const path of uncovered)
      if (isWithin(path, directory)) uncovered.delete(path);
    attach(directory, paths);
    if (!wasCovered && uncovered.size === 0) onCoverage?.(true);
  }

  function attach(directory: string, paths: string[]) {
    const children = new Map<string, string[]>();
    for (const file of paths) {
      const child = posix.relative(directory, file).split("/")[0]!;
      const entries = children.get(child) ?? [];
      entries.push(file);
      children.set(child, entries);
    }

    let watcher: FSWatcher;
    try {
      watcher = watchSharedDirectory(
        join(root, directory),
        {},
        (event, name) => {
          if (watchers.get(directory) !== watcher) return;
          for (const [child, files] of children) {
            if (child === "*") {
              onChange(posix.join(directory, name ?? child));
              continue;
            }
            if (name && name !== child) continue;
            const full = posix.join(directory, child);
            if (!files.includes(full)) {
              if (name && event !== "rename") continue;
              reattach(full, files);
            }
            for (const file of files) onChange(file);
          }
        },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[SourceWatcher] Cannot watch development inputs:", error);
      }
      lose(directory, error);
      return;
    }
    watchers.set(directory, watcher);
    watcher.on("observation-gap", () => {
      if (watchers.get(directory) === watcher) onGap?.();
    });
    watcher.on("error", (error) => {
      if (watchers.get(directory) !== watcher) return;
      release(directory);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          "[SourceWatcher] Development input watcher failed:",
          error,
        );
      }
      lose(directory, error);
      for (const file of paths) onChange(file);
    });
    for (const [child, files] of children) {
      const full = posix.join(directory, child);
      if (!files.includes(full)) attach(full, files);
    }
  }

  attach(".", [...inputs]);
  return () => release(".");
}
