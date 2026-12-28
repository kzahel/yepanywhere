import { createHash } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { posix, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DevDependencyDrift } from "@yep-anywhere/shared/safe-restart";
import { checkDevDependencies } from "../dev-reload-dependencies.js";
import {
  resolveSharedDirectory,
  watchSharedDirectory,
} from "./SharedDirectoryWatcher.js";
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

interface DevInputWatch {
  /** Settles once every directory is watched or known not to be. */
  ready: Promise<unknown>;
  stop: () => void;
}

export function watchDevDependencies(
  root: string,
  onChange: (file: string) => void,
  onGap?: () => void,
  onCoverage?: (covered: boolean) => void,
): DevInputWatch {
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
    if (this.signal.aborted) return [];
    const changed: string[] = [];
    const previousDrift = this.drift;
    const updates: Array<[string, InputState]> = [];
    for (const file of inputs) {
      if (file === ".env") continue;
      const previous = this.contents.get(file);
      const next = await readInput(
        join(this.root, file),
        this.signal,
        previous,
      );
      if (this.signal.aborted) return [];
      updates.push([file, next]);
      if (next.sha256 !== previous?.sha256) changed.push(file);
    }
    // Run the numbered drift check last so no later await sits between
    // adopting the latest accepted snapshot and broadcasting it.
    let skipped: boolean;
    let drift: DevDependencyDrift | undefined;
    try {
      ({ skipped, drift } = await checkDevDependencies(this.signal));
      if (this.signal.aborted) return [];
    } catch (error) {
      if (this.signal.aborted) return [];
      throw error;
    }
    for (const [file, next] of updates) this.contents.set(file, next);
    this.drift = drift;
    if (skipped !== this.skipPreflight) {
      this.skipPreflight = skipped;
      changed.push(".env");
    }
    // Drift also reads the installed lockfile, which Windows does not watch.
    if (!changed.length && !isDeepStrictEqual(this.drift, previousDrift)) {
      const issues = (this.drift ?? previousDrift)?.issues ?? [];
      changed.push(...issues.map(({ path }) => path));
    }
    return changed;
  }
}

/**
 * Watches fixed input paths, attaching without holding the event loop. Writes
 * made before `ready` can go unreported, so compare the inputs after it.
 */
export function watchDevInputs(
  root: string,
  inputs: readonly string[],
  onChange: (file: string) => void,
  /** A write to the inputs may have gone unreported. */
  onGap?: () => void,
  /** Whether later writes to every input will be reported; false at first. */
  onCoverage?: (covered: boolean) => void,
): DevInputWatch {
  // One lease per ancestor of the fixed input paths. Watching the parent of
  // each directory also covers missing or atomically replaced directories.
  // A lease has no watcher while it attaches, and is current while listed.
  const leases = new Map<string, { watcher?: FSWatcher }>();
  /** Directories without a watch that no other watch here will restore. */
  const uncovered = new Set<string>();
  let covered = false;
  const isWithin = (path: string, directory: string) =>
    directory === "." || path === directory || path.startsWith(`${directory}/`);
  const reportCoverage = () => {
    const next =
      uncovered.size === 0 &&
      [...leases.values()].every(({ watcher }) => watcher);
    if (next === covered) return;
    covered = next;
    onCoverage?.(covered);
  };
  const lose = (directory: string, error: unknown, warning: string) => {
    release(directory);
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    if (!missing) console.warn(`[SourceWatcher] ${warning}:`, error);
    // A live parent watch reattaches a directory that is merely missing.
    if (!missing || !leases.get(posix.dirname(directory))?.watcher)
      uncovered.add(directory);
    reportCoverage();
  };
  const release = (directory: string) => {
    const closing = [...leases].filter(([path]) => isWithin(path, directory));
    // Closing one watch reports a gap on its siblings, so disown them all first.
    for (const [path] of closing) leases.delete(path);
    for (const [, { watcher }] of closing) watcher?.close();
  };

  /** Resolves to whether this attachment was still wanted when it settled. */
  async function attach(directory: string, paths: string[]): Promise<boolean> {
    release(directory);
    for (const path of uncovered)
      if (isWithin(path, directory)) uncovered.delete(path);
    const lease: { watcher?: FSWatcher } = {};
    leases.set(directory, lease);
    reportCoverage();
    const isCurrent = () => leases.get(directory) === lease;

    const children = new Map<string, string[]>();
    for (const file of paths) {
      const child = posix.relative(directory, file).split("/")[0]!;
      const entries = children.get(child) ?? [];
      entries.push(file);
      children.set(child, entries);
    }

    let watcher: FSWatcher;
    try {
      const absolute = join(root, directory);
      const resolved = await resolveSharedDirectory(absolute);
      if (!isCurrent()) return false;
      watcher = watchSharedDirectory(absolute, { resolved }, (event, name) => {
        if (!isCurrent()) return;
        for (const [child, files] of children) {
          if (child === "*") {
            onChange(posix.join(directory, name ?? child));
            continue;
          }
          if (name && name !== child) continue;
          const full = posix.join(directory, child);
          if (files.includes(full)) {
            onChange(full);
          } else if (!name || event === "rename") {
            // Report after attaching, so the comparison that follows also
            // finds writes made meanwhile.
            void attach(full, files).then((wanted) => {
              if (wanted) for (const file of files) onChange(file);
            });
          }
        }
      });
    } catch (error) {
      if (!isCurrent()) return false;
      lose(directory, error, "Cannot watch development inputs");
      return true;
    }
    lease.watcher = watcher;
    watcher.on("observation-gap", () => {
      if (isCurrent()) onGap?.();
    });
    watcher.on("error", (error) => {
      if (!isCurrent()) return;
      lose(directory, error, "Development input watcher failed");
      for (const file of paths) onChange(file);
    });
    const attaching: Promise<boolean>[] = [];
    for (const [child, files] of children) {
      const full = posix.join(directory, child);
      if (!files.includes(full)) attaching.push(attach(full, files));
    }
    reportCoverage();
    await Promise.all(attaching);
    return isCurrent();
  }

  return { ready: attach(".", [...inputs]), stop: () => release(".") };
}
