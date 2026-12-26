import { mapConcurrent } from "../../lib/mapConcurrent.js";
import type {
  SessionCatalogPublication,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import { CATALOG_READ_CONCURRENCY } from "./native-store-paths.js";

/**
 * What an adapter knows of a store behind its published rows, so that one
 * changed file needs no walk of the others. The owner of the catalog owns
 * this too: it changes only when a publication is accepted, holds one store's
 * facts, and is cleared with the owner. An answer for another catalog epoch,
 * or for a store that now resolves elsewhere, is none.
 */
export class AcceptedStoreIndex<T> {
  private held?: { index: T; store: string; at: SessionCatalogPublication };

  get(context: SessionCatalogScanContext, store: string): T | undefined {
    const held = this.held;
    return held?.store === store &&
      held.at.catalogEpoch === context.catalogEpoch &&
      held.at.catalogGeneration < context.targetGeneration
      ? held.index
      : undefined;
  }

  /** For a scan's `accepted`: a complete scan's facts, or none to forget them. */
  replacing(store: string, index: T | undefined) {
    return (at: SessionCatalogPublication): void => {
      this.held = index === undefined ? undefined : { index, store, at };
    };
  }

  /** For a scan's `accepted`: a scoped scan's changes to the facts it used. */
  advancing(index: T, apply: () => void) {
    return (at: SessionCatalogPublication): void => {
      // Another scan's facts replaced these, so the changes do not fit them.
      if (this.held?.index !== index) {
        this.held = undefined;
        return;
      }
      apply();
      this.held.at = at;
    };
  }

  clear(): void {
    this.held = undefined;
  }
}

const NONE: readonly string[] = [];

/** The files that claim each session id, almost always one. */
class SessionIdClaims {
  private readonly files = new Map<string, string | string[]>();

  get(id: string): readonly string[] {
    const files = this.files.get(id);
    return files === undefined
      ? NONE
      : typeof files === "string"
        ? [files]
        : files;
  }

  add(id: string, file: string): void {
    const files = this.get(id);
    this.files.set(id, files.length ? [...files, file] : file);
  }

  remove(id: string, file: string): void {
    const files = this.get(id).filter((other) => other !== file);
    if (files.length) this.files.set(id, files);
    else this.files.delete(id);
  }

  /** Claims as they stand once the changed files claim what they now do. */
  after(
    id: string,
    changed: ReadonlyMap<string, string | undefined>,
    changedClaims: ReadonlyMap<string, readonly string[]>,
  ): readonly string[] {
    return [
      ...this.get(id).filter((file) => !changed.has(file)),
      ...(changedClaims.get(id) ?? NONE),
    ];
  }
}

/** The changed files by the session id each now claims. */
export function claimsOf(
  changed: ReadonlyMap<string, string | undefined>,
): Map<string, string[]> {
  const claims = new Map<string, string[]>();
  for (const [file, id] of changed) {
    if (id === undefined) continue;
    const files = claims.get(id);
    if (files) files.push(file);
    else claims.set(id, [file]);
  }
  return claims;
}

/** One key for every spelling a case-insensitive filesystem takes for a file. */
export const foldCase = (file: string) => file.toLowerCase();

/** A store's session files, by exact name, and the id each claims. */
export class SessionFiles {
  private readonly ids = new Map<string, string>();
  readonly claims = new SessionIdClaims();
  private readonly spellings = new SessionIdClaims();

  idOf(file: string): string | undefined {
    return this.ids.get(file);
  }

  /** The files whose names differ from this one at most in case. */
  spelledLike(file: string): readonly string[] {
    return this.spellings.get(foldCase(file));
  }

  set(file: string, id: string | undefined): void {
    const before = this.ids.get(file);
    if (before === id) return;
    if (before !== undefined) {
      this.ids.delete(file);
      this.claims.remove(before, file);
      this.spellings.remove(foldCase(file), file);
    }
    if (id === undefined) return;
    this.ids.set(file, id);
    this.claims.add(id, file);
    this.spellings.add(foldCase(file), file);
  }
}

/**
 * The files that reported names stand for, and whether each is there to read.
 * A case-insensitive filesystem can report one file under several spellings,
 * and a deleted one no longer says which was its own. So every known spelling
 * is looked for too, and one that the disk has under another name, or not at
 * all, is gone. None when two spellings both name a file and only a listing
 * can tell whether it is the same one.
 */
export async function reportedFiles(
  reported: Iterable<string>,
  known: SessionFiles,
  /** The disk's own spelling of a file; none when it is not there. */
  onDisk: (file: string) => Promise<string | undefined>,
  signal: AbortSignal,
): Promise<Map<string, boolean> | undefined> {
  const found = await mapConcurrent(
    [...reported],
    CATALOG_READ_CONCURRENCY,
    async (file) => {
      const others = known.spelledLike(file).filter((other) => other !== file);
      const spellings = new Map<string, string | undefined>();
      for (const spelling of [file, ...others])
        spellings.set(spelling, await onDisk(spelling));
      return { file, others, spellings };
    },
    signal,
  );
  const files = new Map<string, boolean>();
  for (const { file, others, spellings } of found) {
    const isExact = (name: string) => spellings.get(name) === name;
    if (isExact(file) && others.some(isExact)) return undefined;
    for (const [spelling, actual] of spellings) {
      // Another spelling the disk has just so is another file, not reported.
      if (actual === spelling) {
        if (spelling === file) files.set(file, true);
        continue;
      }
      files.set(spelling, false);
      if (actual !== undefined) files.set(actual, true);
    }
  }
  return files;
}

export const byCodeUnit = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export const firstOf = (files: readonly string[]) =>
  files.reduce<string | undefined>(
    (first, file) => (first === undefined || file < first ? file : first),
    undefined,
  );

export const lastOf = (files: readonly string[]) =>
  files.reduce<string | undefined>(
    (last, file) => (last === undefined || file > last ? file : last),
    undefined,
  );
