import type { FSWatcher } from "node:fs";
import { posix, join } from "node:path";
import {
  dependencyManifestPaths,
  installedLock,
  rootLock,
} from "../../../../scripts/dev-reload-dependencies.mjs";
import { watchSharedDirectory } from "./SharedDirectoryWatcher.js";

const inputs = [...dependencyManifestPaths, installedLock, rootLock];

export function watchDevDependencies(
  root: string,
  onChange: (file: string) => void,
): () => void {
  // One lease per ancestor of the fixed input paths. Watching the parent of
  // each directory also covers missing or atomically replaced directories.
  const watchers = new Map<string, FSWatcher>();
  const release = (directory: string) => {
    for (const [path, watcher] of watchers) {
      if (
        directory !== "." &&
        path !== directory &&
        !path.startsWith(`${directory}/`)
      )
        continue;
      watchers.delete(path);
      watcher.close();
    }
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
        console.warn("[SourceWatcher] Cannot watch dependency inputs:", error);
      }
      return;
    }
    watchers.set(directory, watcher);
    watcher.on("error", (error) => {
      if (watchers.get(directory) !== watcher) return;
      release(directory);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[SourceWatcher] Dependency watcher failed:", error);
      }
      for (const file of paths) onChange(file);
    });
    for (const [child, files] of children) {
      const full = posix.join(directory, child);
      if (!files.includes(full)) attach(full, files);
    }
  }

  attach(".", inputs);
  return () => {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
}
