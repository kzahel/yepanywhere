import type { FSWatcher } from "node:fs";
import { posix, join } from "node:path";
import { watchSharedDirectory } from "./SharedDirectoryWatcher.js";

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
): () => void {
  return watchDevInputs(root, inputs, onChange);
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
