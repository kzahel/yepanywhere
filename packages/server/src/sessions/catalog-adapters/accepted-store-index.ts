import type {
  SessionCatalogPublication,
  SessionCatalogScanContext,
} from "../catalog-types.js";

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
export class SessionIdClaims {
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
