import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

/** Files a catalog adapter reads at once. */
export const CATALOG_READ_CONCURRENCY = 16;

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
  private physicalRoot?: string;

  constructor(private readonly root: string) {}

  /** Path segments below the root; none for the root, undefined outside it. */
  async locate(path: string): Promise<string[] | undefined> {
    const lexical = partsWithin(this.root, path);
    if (lexical) return lexical;
    this.physicalRoot ??= await realpath(this.root).catch(() => undefined);
    if (!this.physicalRoot) return undefined;
    const physical = partsWithin(this.physicalRoot, path);
    if (physical) return physical;
    const target = await realpath(path).catch(() => undefined);
    return target === undefined
      ? undefined
      : partsWithin(this.physicalRoot, target);
  }
}
