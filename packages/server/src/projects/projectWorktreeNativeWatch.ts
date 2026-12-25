import { opendir } from "node:fs/promises";
import { join } from "node:path";

export type NativeWatcherCircuitReason =
  | "watcher-limit"
  | "active-project-limit"
  | "registration-churn"
  | "EMFILE"
  | "ENFILE"
  | "ENOSPC"
  | "ENOMEM";

export function isDotGitPath(path: string): boolean {
  return path.split("/").includes(".git");
}

export function pathIsAtOrBelow(path: string, parent: string): boolean {
  return path === parent || (parent !== "" && path.startsWith(`${parent}/`));
}

export function nativeWatcherErrorReason(
  error: unknown,
): Extract<
  NativeWatcherCircuitReason,
  "EMFILE" | "ENFILE" | "ENOSPC" | "ENOMEM"
> | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  const code = error.code;
  return code === "EMFILE" ||
    code === "ENFILE" ||
    code === "ENOSPC" ||
    code === "ENOMEM"
    ? code
    : null;
}

export async function listDirectories(
  projectPath: string,
  initialRelative: string,
  limit: number,
): Promise<{
  directories: Set<string>;
  complete: boolean;
  limitExceeded: boolean;
}> {
  const directories = new Set<string>([initialRelative]);
  if (directories.size > limit) {
    return { directories, complete: false, limitExceeded: true };
  }
  const pending = [{ absolute: projectPath, relative: initialRelative }];
  let complete = true;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    let entries: Awaited<ReturnType<typeof opendir>>;
    try {
      entries = await opendir(current.absolute);
    } catch {
      complete = false;
      continue;
    }
    for await (const entry of entries) {
      if (!entry.isDirectory() || entry.name === ".git") continue;
      const childRelative = current.relative
        ? `${current.relative}/${entry.name}`
        : entry.name;
      if (isDotGitPath(childRelative)) continue;
      directories.add(childRelative);
      if (directories.size > limit) {
        return { directories, complete: false, limitExceeded: true };
      }
      pending.push({
        absolute: join(current.absolute, entry.name),
        relative: childRelative,
      });
    }
  }
  return { directories, complete, limitExceeded: false };
}
