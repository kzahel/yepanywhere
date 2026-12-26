import { lstat, readdir, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

/** Files a catalog adapter reads at once. */
export const CATALOG_READ_CONCURRENCY = 16;

/**
 * The path with every link resolved. What is missing, such as a file just
 * deleted, is named below its nearest existing parent.
 */
export async function physicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(await realpath(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * The name a directory lists for an entry, which a case-insensitive filesystem
 * lets differ from the one given; none when there is no such entry. Resolving
 * a link would name its target, so only its directory can say how the link
 * itself is spelled.
 */
export async function nameOnDisk(path: string): Promise<string | undefined> {
  const name = basename(path);
  try {
    if (!(await lstat(path)).isSymbolicLink())
      return basename(await realpath(path));
    const names = await readdir(dirname(path));
    if (names.includes(name)) return name;
    const alike = names.filter(
      (other) => other.toLowerCase() === name.toLowerCase(),
    );
    return alike.length === 1 ? alike[0] : name;
  } catch {
    return undefined;
  }
}

/** Whether two spellings name one path, by the host's own case rules. */
export function samePath(left: string, right: string): boolean {
  return relative(left, right) === "";
}

function partsWithin(root: string, path: string): string[] | undefined {
  const child = relative(root, path);
  if (child === "") return [];
  if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
    return undefined;
  return child.split(sep);
}

/**
 * Places a changed path in a native store. The watcher reports physical
 * paths, while the configured root may be or contain a link.
 */
export class NativeStorePaths {
  private physicalRoot?: Promise<string>;

  constructor(private readonly root: string) {}

  /** Path segments below the root; none for the root, undefined outside it. */
  async locate(path: string): Promise<string[] | undefined> {
    const lexical = partsWithin(this.root, path);
    if (lexical) return lexical;
    this.physicalRoot ??= physicalPath(this.root);
    const root = await this.physicalRoot;
    return (
      partsWithin(root, path) ?? partsWithin(root, await physicalPath(path))
    );
  }
}
