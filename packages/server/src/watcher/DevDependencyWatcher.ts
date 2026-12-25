import { createHash } from "node:crypto";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { posix, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DevDependencyDrift } from "@yep-anywhere/shared/safe-restart";
import {
  getDevDependencyDrift,
  isDevReloadPreflightSkipped,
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
  process.platform === "win32"
    ? "node_modules/.modules.yaml"
    : "node_modules/.pnpm/lock.yaml",
];

export function watchDevDependencies(
  root: string,
  onChange: (file: string) => void,
  onGap?: () => void,
): () => void {
  return watchDevInputs(root, inputs, onChange, onGap);
}

interface InputState {
  metadata?: string;
  sha256?: string;
}

async function readInput(
  path: string,
  previous: InputState = {},
): Promise<InputState> {
  try {
    const metadata = await readFileFingerprint(path);
    if (metadata === previous.metadata) return previous;
    if (!metadata) return {};
    const contents = await readFile(path);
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

  /** `.env` matters only for its preflight override. */
  isAffectedBy(file: string): boolean {
    return (
      file !== ".env" ||
      isDevReloadPreflightSkipped(this.root) !== this.skipPreflight
    );
  }

  /**
   * Adopts the current state and resolves to the inputs that differed. The
   * result is incomplete after an abort.
   */
  async takeChanges(): Promise<string[]> {
    const changed: string[] = [];
    const previousDrift = this.drift;
    this.drift = getDevDependencyDrift();
    if (this.isAffectedBy(".env")) {
      this.skipPreflight = !this.skipPreflight;
      changed.push(".env");
    }
    for (const file of inputs) {
      if (file === ".env") continue;
      const previous = this.contents.get(file);
      const next = await readInput(join(this.root, file), previous);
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
): () => void {
  // One lease per ancestor of the fixed input paths. Watching the parent of
  // each directory also covers missing or atomically replaced directories.
  const watchers = new Map<string, FSWatcher>();
  const release = (directory: string) => {
    const closing = [...watchers].filter(
      ([path]) =>
        directory === "." ||
        path === directory ||
        path.startsWith(`${directory}/`),
    );
    // Closing one watch reports a gap on its siblings, so disown them all first.
    for (const [path] of closing) watchers.delete(path);
    for (const [, watcher] of closing) watcher.close();
  };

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
              release(full);
              attach(full, files);
            }
            for (const file of files) onChange(file);
          }
        },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[SourceWatcher] Cannot watch development inputs:", error);
      }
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
