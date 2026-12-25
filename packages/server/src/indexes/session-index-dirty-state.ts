import type { ISessionReader } from "../sessions/types.js";
import type { FileChangeEvent } from "../watcher/index.js";
import { getScopeKey, getScopeKeyFromKnownKey } from "./session-index-keys.js";
import type { SessionIndexState } from "./session-index-types.js";

/** Which scopes and sessions changed since they were last validated. */
export class SessionIndexDirtyState {
  readonly dirtyDirs: Set<string> = new Set();
  readonly dirtySessionsByDir: Map<string, Set<string>> = new Map();
  /**
   * Per-scope dirty revisions, drawn from one process-wide counter so a
   * revision never repeats after a scope's entry is deleted on eviction.
   */
  readonly dirtyRevisions: Map<string, number> = new Map();
  private lastDirtyRevision = 0;

  markSessionDirty(
    sessionDir: string,
    sessionId: string,
    reader?: ISessionReader,
  ): void {
    this.markSessionDirtyByScopeKey(getScopeKey(sessionDir, reader), sessionId);
  }

  markSessionDirtyByScopeKey(scopeKey: string, sessionId: string): void {
    const current = this.dirtySessionsByDir.get(scopeKey) ?? new Set();
    current.add(sessionId);
    this.dirtySessionsByDir.set(scopeKey, current);
    this.advanceDirtyRevision(scopeKey);
  }

  getDirtyRevision(scopeKey: string): number {
    return this.dirtyRevisions.get(scopeKey) ?? 0;
  }

  private advanceDirtyRevision(scopeKey: string): void {
    this.dirtyRevisions.set(scopeKey, ++this.lastDirtyRevision);
  }

  clearSessionDirty(
    sessionDir: string,
    sessionId: string,
    reader?: ISessionReader,
    observedRevision?: number,
  ): void {
    const scopeKey = getScopeKey(sessionDir, reader);
    if (
      observedRevision !== undefined &&
      this.getDirtyRevision(scopeKey) !== observedRevision
    ) {
      return;
    }
    const dirty = this.dirtySessionsByDir.get(scopeKey);
    if (!dirty) return;
    dirty.delete(sessionId);
    if (dirty.size === 0) {
      this.dirtySessionsByDir.delete(scopeKey);
    }
  }

  markDirDirty(sessionDir: string, reader?: ISessionReader): void {
    this.markDirDirtyByScopeKey(getScopeKey(sessionDir, reader));
  }

  private markDirDirtyByScopeKey(scopeKey: string): void {
    this.dirtyDirs.add(scopeKey);
    this.advanceDirtyRevision(scopeKey);
  }

  clearDirDirtyState(
    sessionDir: string,
    reader?: ISessionReader,
    observedRevision?: number,
  ): void {
    const scopeKey = getScopeKey(sessionDir, reader);
    if (
      observedRevision !== undefined &&
      this.getDirtyRevision(scopeKey) !== observedRevision
    ) {
      return;
    }
    this.dirtyDirs.delete(scopeKey);
    this.dirtySessionsByDir.delete(scopeKey);
  }

  markMatchingScopesDirty(
    prefix: string,
    indexedScopeKeys: Iterable<string>,
    validationKeys: Iterable<string>,
  ): void {
    const knownScopeKeys = new Set<string>([
      ...indexedScopeKeys,
      ...validationKeys,
      ...this.dirtyDirs.values(),
      ...this.dirtySessionsByDir.keys(),
    ]);

    for (const knownKey of knownScopeKeys) {
      if (knownKey.startsWith(prefix)) {
        this.markDirDirtyByScopeKey(getScopeKeyFromKnownKey(knownKey));
      }
    }
  }

  markLoadedCodexSessionDirty(
    indexCache: ReadonlyMap<string, SessionIndexState>,
    sessionId: string,
    changeType: FileChangeEvent["changeType"],
  ): boolean {
    // Only loaded indexes can prove membership, so scopes known solely from
    // validation timestamps or dirty marks can never match here.
    let marked = false;
    for (const [scopeKey, index] of indexCache) {
      if (!scopeKey.startsWith("codex::")) continue;
      if (!index.sessions[sessionId]) continue;
      this.markCodexScopeDirty(scopeKey, sessionId, changeType);
      marked = true;
    }

    return marked;
  }

  markCodexScopeDirty(
    scopeKey: string,
    sessionId: string,
    changeType: FileChangeEvent["changeType"],
  ): void {
    if (changeType === "create" || changeType === "delete") {
      this.markDirDirtyByScopeKey(scopeKey);
      return;
    }

    this.markSessionDirtyByScopeKey(scopeKey, sessionId);
  }
}
