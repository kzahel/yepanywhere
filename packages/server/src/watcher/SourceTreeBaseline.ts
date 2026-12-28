import { readdir, stat } from "node:fs/promises";
import { join, normalize } from "node:path";

const ignoredDirectories = new Set(["node_modules", "dist"]);

/** `path` is relative to the watched source root. */
export function isBackendSourceFile(path: string): boolean {
  return (
    /\.tsx?$/.test(path) &&
    !path.split(/[\\/]/).some((segment) => ignoredDirectories.has(segment))
  );
}

/** Resolves to undefined for a missing file and rejects for an unreadable one. */
export async function readFileFingerprint(
  path: string,
): Promise<string | undefined> {
  try {
    const { mtimeMs, size, ino } = await stat(path);
    return `${mtimeMs}:${size}:${ino}`;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * The backend source files as last reported, or as first scanned.
 *
 * Callers must not overlap calls: an older read would look like a change.
 */
export class SourceTreeBaseline {
  /** Fingerprints by relative path; holds only files present in the tree. */
  private readonly files = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly signal: AbortSignal,
  ) {}

  /** Takes over a file's current state and resolves to whether it differed. */
  async adopt(file: string): Promise<boolean> {
    if (this.signal.aborted) return false;
    const key = normalize(file);
    let fingerprint: string | undefined;
    try {
      fingerprint = await readFileFingerprint(join(this.root, key));
    } catch {
      // Unreadable for now is not evidence of a change.
      return false;
    }
    if (this.signal.aborted || fingerprint === this.files.get(key))
      return false;
    if (fingerprint) this.files.set(key, fingerprint);
    else this.files.delete(key);
    return true;
  }

  /** Adopts and reports every file that differs. */
  async scan(onChange?: (file: string) => void): Promise<void> {
    const adoptAll = (files: Iterable<string>) =>
      Promise.all(
        Array.from(files, async (file) => {
          const differed = await this.adopt(file);
          // An abort can still land between that result and this line.
          if (differed && !this.signal.aborted) onChange?.(file);
        }),
      );
    const unseen = new Set(this.files.keys());
    const directories = [""];
    for (const directory of directories) {
      const entries = await readdir(join(this.root, directory), {
        withFileTypes: true,
      }).catch(() => []);
      if (this.signal.aborted) return;
      const files: string[] = [];
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (!ignoredDirectories.has(entry.name)) directories.push(path);
        } else if (isBackendSourceFile(path)) {
          files.push(path);
          unseen.delete(path);
        }
      }
      await adoptAll(files);
      if (this.signal.aborted) return;
    }
    await adoptAll(unseen);
  }
}
