import { realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  ALL_PROVIDERS,
  NATIVE_SESSION_FAMILIES,
  assertUrlProjectId,
  isYaSessionId,
  nativeSessionFamily,
  nativeSessionRef,
  nativeViewerFields,
  parseNativeSessionId,
  parseYaSessionId,
  type NativeSessionRef,
  type NativeSessionFamily,
  type NativeSessionId,
  type ProviderName,
  type UrlProjectId,
  type YaSessionId,
} from "@yep-anywhere/shared";
import { isUnsupportedProvider } from "../sdk/providers/unsupported-provider.js";
import type { SqliteDatabase, SqliteStatement } from "../storage/sqlite.js";

export interface SessionIdentity {
  readonly sessionId: YaSessionId;
  /** Launch variant, not the native reader/storage family. */
  readonly provider: ProviderName;
  /** Original transcript project; working-project overlays remain metadata. */
  readonly projectId: UrlProjectId;
  readonly createdAt: string;
  readonly native: NativeSessionRef | null;
}

/** A request may carry this lookup once; legacy never means a stored unbound row. */
export type SessionIdentityLookup =
  | { kind: "stored"; identity: SessionIdentity }
  | { kind: "legacy" };

/**
 * The stored identity a request selects: its carried lookup when present,
 * otherwise only an explicit YA id. A native string is never guessed as YA.
 */
export function selectStoredIdentity(
  sessionId: string,
  lookup: SessionIdentityLookup | undefined,
  resolveYa: (sessionId: YaSessionId) => SessionIdentity | undefined,
): SessionIdentity | undefined {
  if (lookup) return lookup.kind === "stored" ? lookup.identity : undefined;
  return isYaSessionId(sessionId) ? resolveYa(sessionId) : undefined;
}

export interface DiscoveredSessionIdentity {
  native: NativeSessionRef;
  provider: ProviderName;
  projectId: UrlProjectId;
  createdAt: string;
  /** Native-string metadata is meaningful only after legacy adoption is verified. */
  legacyProvider?: ProviderName;
}

export interface CataloguedTranscript {
  id: string;
  family: NativeSessionFamily;
  storageScope: string | null;
  projectPath: string;
}

interface IdentityRow {
  session_id: string;
  provider: string;
  project_id: string;
  created_at: string;
  native_family: string | null;
  native_scope: string | null;
  native_id: string | null;
}

/** Actual canonical provider store selected before native allocation. */
export type NativeSessionNamespace = Pick<
  NativeSessionRef,
  "family" | "storageScope"
>;
export function validateNativeSessionNamespace(
  namespace: NativeSessionNamespace,
): NativeSessionNamespace {
  if (
    !namespace ||
    !NATIVE_SESSION_FAMILIES.includes(namespace.family) ||
    typeof namespace.storageScope !== "string" ||
    !isAbsolute(namespace.storageScope) ||
    namespace.storageScope.length > 4096 ||
    [...namespace.storageScope].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  )
    throw new Error("Invalid native session namespace");
  return { family: namespace.family, storageScope: namespace.storageScope };
}
export class NativeSessionAllocationPending extends Error {
  constructor() {
    super("Native session allocation is unresolved in this provider store");
    this.name = "NativeSessionAllocationPending";
  }
}

export class SessionIdentityConflict extends Error {
  constructor() {
    super("Session identity conflicts with an existing native binding");
    this.name = "SessionIdentityConflict";
  }
}

/** Resolve filesystem aliases once at trusted provider/discovery ingress. */
export async function resolveNativeSessionRef(
  provider: ProviderName,
  storageRoot: string,
  id: NativeSessionId,
): Promise<NativeSessionRef> {
  return nativeSessionRef(
    nativeSessionFamily(provider),
    await realpath(storageRoot),
    id,
  );
}

function validateNative(native: NativeSessionRef): NativeSessionRef {
  if (!isAbsolute(native.storageScope)) {
    throw new Error("Native session storage scope must be absolute");
  }
  return nativeSessionRef(native.family, native.storageScope, native.id);
}

function decode(row: IdentityRow | undefined): SessionIdentity | undefined {
  if (!row) return;
  const provider = row.provider as ProviderName;
  assertUrlProjectId(row.project_id);
  // A provider this version removed has no native family to bind to. The id
  // stays claimed but unbound, so no reader or resume substitutes another one.
  if (isUnsupportedProvider(provider))
    return {
      sessionId: parseYaSessionId(row.session_id),
      provider,
      projectId: row.project_id,
      createdAt: row.created_at,
      native: null,
    };
  let native: NativeSessionRef | null = null;
  if (row.native_family !== null) {
    const family = NATIVE_SESSION_FAMILIES.find(
      (name) => name === row.native_family,
    );
    if (!family || row.native_scope === null || row.native_id === null) {
      throw new Error("Invalid stored native session binding");
    }
    native = validateNative(
      nativeSessionRef(
        family,
        row.native_scope,
        parseNativeSessionId(row.native_id),
      ),
    );
    if (nativeSessionFamily(provider) !== family) {
      throw new Error("Stored session provider does not match native family");
    }
  }
  return {
    sessionId: parseYaSessionId(row.session_id),
    provider,
    projectId: row.project_id,
    createdAt: row.created_at,
    native,
  };
}

/** Profile-owned indexed identity lookup, with no per-session cache or timers. */
export class SessionIdentityStore {
  // Seven fixed statements and two prepared on first use, all released with
  // this owner or the database.
  private readonly byPublicId: SqliteStatement;
  private readonly byNativeRef: SqliteStatement;
  // Only viewer-path resolution reads it, so a server that never resolves one
  // does not hold it; the test statement ceiling counts every live statement.
  private byFamilyNativeId: SqliteStatement | undefined;
  private byCataloguedId: SqliteStatement | undefined;
  // Only a verified provider move uses it, which most servers never see.
  private relocate: SqliteStatement | undefined;
  private rehome: SqliteStatement | undefined;
  private readonly byNativeIds: SqliteStatement;
  private readonly insert: SqliteStatement;
  private readonly bind: SqliteStatement;
  private readonly pendingScope: SqliteStatement;
  private readonly pendingFamily: SqliteStatement;

  constructor(private readonly database: SqliteDatabase) {
    this.pendingScope = database.prepare(
      "SELECT 1 FROM native_session_allocations WHERE native_family = ? AND native_scope = ? LIMIT 1",
    );
    this.pendingFamily = database.prepare(
      "SELECT 1 FROM native_session_allocations WHERE native_family = ? LIMIT 1",
    );
    this.byPublicId = database.prepare(
      "SELECT * FROM session_identities WHERE session_id = ?",
    );
    this.byNativeRef = database.prepare(
      "SELECT * FROM session_identities WHERE native_family = ? AND native_scope = ? AND native_id = ?",
    );
    this.byNativeIds = database.prepare(
      "SELECT * FROM session_identities WHERE native_family = ? AND native_scope = ? AND native_id IN (SELECT value FROM json_each(?))",
    );
    this.bind = database.prepare(
      "UPDATE session_identities SET native_family = ?, native_scope = ?, native_id = ? WHERE session_id = ? AND native_id IS NULL",
    );
    this.insert = database.prepare(
      "INSERT INTO session_identities (session_id, provider, project_id, created_at, native_family, native_scope, native_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
  }

  resolveYa(sessionId: YaSessionId): SessionIdentity | undefined {
    return decode(this.byPublicId.get<IdentityRow>(sessionId));
  }

  /** Public native fields for a session's viewer URL; empty while unbound. */
  viewerFields(sessionId: YaSessionId) {
    return nativeViewerFields(this.resolveYa(sessionId)?.native);
  }

  lookupNative(native: NativeSessionRef): SessionIdentity | undefined {
    validateNative(native);
    return decode(
      this.byNativeRef.get<IdentityRow>(
        native.family,
        native.storageScope,
        native.id,
      ),
    );
  }

  /**
   * Viewer-path resolution, which carries no storage scope: every identity
   * bound to this native id in any of the family's stores. Callers refuse
   * more than one rather than choosing.
   */
  lookupViewerNative(
    family: NativeSessionFamily,
    id: NativeSessionId,
  ): SessionIdentity[] {
    // Family-prefix range of the unique binding index; scopes per family are few.
    this.byFamilyNativeId ??= this.database.prepare(
      "SELECT * FROM session_identities WHERE native_family = ? AND native_id = ?",
    );
    return this.byFamilyNativeId
      .all<IdentityRow>(family, id)
      .map((row) => decode(row)!);
  }

  /**
   * Every transcript the session catalog has under these native ids, except
   * one bound to another public id, which the native id does not name.
   */
  cataloguedTranscripts(ids: readonly string[]): CataloguedTranscript[] {
    this.byCataloguedId ??= this.database.prepare(
      "SELECT native_id AS id, family, native_storage_scope AS storageScope, project_path AS projectPath FROM session_catalog WHERE deleted = 0 AND native_id IN (SELECT value FROM json_each(?))",
    );
    return this.byCataloguedId
      .all<CataloguedTranscript>(JSON.stringify(ids))
      .filter(
        ({ id, family }) =>
          !this.lookupViewerNative(family, parseNativeSessionId(id)).some(
            ({ sessionId }) => sessionId !== id,
          ),
      );
  }

  /**
   * `lookupNative` for a whole publication: one indexed read per provider store
   * instead of one per session, returning only the requested bindings. Nothing
   * outlives the call.
   */
  lookupNativeBatch(
    natives: readonly NativeSessionRef[],
  ): Array<SessionIdentity | undefined> {
    // Grouped per store; a family name never contains NUL.
    const storeKey = (native: NativeSessionRef) =>
      `${native.family}\0${native.storageScope}`;
    const stores = new Map<
      string,
      { native: NativeSessionRef; ids: Set<string> }
    >();
    for (const native of natives) {
      validateNative(native);
      const key = storeKey(native);
      const store = stores.get(key);
      if (store) store.ids.add(native.id);
      else stores.set(key, { native, ids: new Set([native.id]) });
    }
    const found = new Map<string, SessionIdentity>();
    for (const [key, { native, ids }] of stores)
      for (const row of this.byNativeIds.all<IdentityRow>(
        native.family,
        native.storageScope,
        JSON.stringify([...ids]),
      ))
        found.set(`${key}\0${row.native_id}`, decode(row)!);
    return natives.map((native) =>
      found.get(`${storeKey(native)}\0${native.id}`),
    );
  }

  /** Known bindings remain addressable; only unknown native discovery defers. */
  isNativeNamespacePending(namespace: NativeSessionNamespace): boolean {
    validateNativeSessionNamespace(namespace);
    return (
      this.pendingScope.get(namespace.family, namespace.storageScope) !==
      undefined
    );
  }
  hasPendingNativeFamily(family: NativeSessionFamily): boolean {
    if (!NATIVE_SESSION_FAMILIES.includes(family))
      throw new Error("Invalid native session family");
    return this.pendingFamily.get(family) !== undefined;
  }
  canDiscoverNative(native: NativeSessionRef): boolean {
    return (
      Boolean(this.lookupNative(native)) ||
      !this.isNativeNamespacePending(native)
    );
  }

  /**
   * Explicit native discovery/import boundary. An already bound resource keeps
   * its YA identity, while a legacy resource keeps its existing native/public id.
   * This cannot bind an unbound managed session; attempts own that later step.
   */
  adoptDiscovered(input: DiscoveredSessionIdentity): SessionIdentity {
    const identity = this.adoptDiscoveredBatch([input])[0];
    if (!identity) throw new NativeSessionAllocationPending();
    return identity;
  }

  /** One discovery publication takes one transaction, never a lock per row. */
  adoptDiscoveredBatch(
    inputs: readonly DiscoveredSessionIdentity[],
  ): Array<SessionIdentity | undefined> {
    if (inputs.length === 0) return [];
    return this.database.transaction(() =>
      inputs.map((input) => this.adopt(input)),
    );
  }

  /**
   * Read-side discovery isolates identity conflicts without weakening strict
   * adoption. Preflight before writing so ambiguous new public claims do not
   * acquire whichever native source happened to be enumerated first.
   * All valid adoptions still share one transaction; storage failures roll back.
   */
  observeDiscoveredBatch(
    inputs: readonly DiscoveredSessionIdentity[],
  ): Array<SessionIdentity | SessionIdentityConflict | undefined> {
    if (inputs.length === 0) return [];
    return this.database.transaction(() => {
      const observations = inputs.map((input) => {
        try {
          return this.adopt(input, false, true);
        } catch (error) {
          if (error instanceof SessionIdentityConflict) return error;
          throw error;
        }
      });
      const claims = new Map<
        string,
        { signature: string; positions: number[] }
      >();
      const ambiguous = new Set<string>();
      for (const [position, identity] of observations.entries()) {
        if (!identity || identity instanceof SessionIdentityConflict) continue;
        const signature = JSON.stringify([
          identity.provider,
          identity.projectId,
          identity.native?.family,
          identity.native?.storageScope,
          identity.native?.id,
        ]);
        const previous = claims.get(identity.sessionId);
        if (previous) {
          previous.positions.push(position);
          if (previous.signature !== signature)
            ambiguous.add(identity.sessionId);
        } else
          claims.set(identity.sessionId, { signature, positions: [position] });
      }
      for (const id of ambiguous)
        for (const position of claims.get(id)!.positions)
          observations[position] = new SessionIdentityConflict();
      return observations.map((identity, index) =>
        identity && !(identity instanceof SessionIdentityConflict)
          ? this.adopt(inputs[index]!)
          : identity,
      );
    });
  }

  /** Only a known successful owned native copy may bypass discovery quarantine. */
  adoptCopiedNative(
    input: Omit<DiscoveredSessionIdentity, "legacyProvider">,
  ): SessionIdentity {
    return this.database.transaction(() => this.adopt(input, true)!);
  }

  private adopt(
    input: DiscoveredSessionIdentity,
    copied = false,
    preflight = false,
  ): SessionIdentity | undefined {
    validateNative(input.native);
    if (nativeSessionFamily(input.provider) !== input.native.family) {
      throw new SessionIdentityConflict();
    }
    assertUrlProjectId(input.projectId);
    const bound = this.lookupNative(input.native);
    if (bound) {
      if (bound.projectId !== input.projectId) {
        throw new SessionIdentityConflict();
      }
      return bound;
    }
    if (!copied && this.isNativeNamespacePending(input.native)) return;
    // Claude moves a session's only transcript between folders of its store
    // (topics/session-identity.md#claude-transcript-relocation). A copy of a
    // native id bound in another folder there is that session, whatever its
    // public id, so only a verified move may claim it, never adoption.
    if (
      input.native.family === "claude" &&
      this.lookupViewerNative("claude", input.native.id).some(
        ({ native }) =>
          native !== null &&
          dirname(native.storageScope) === dirname(input.native.storageScope),
      )
    )
      throw new SessionIdentityConflict();
    // Conversion is specific to legacy native discovery, never an I/O fallback.
    const sessionId = parseYaSessionId(input.native.id);
    if (this.resolveYa(sessionId)) throw new SessionIdentityConflict();
    const provider = input.legacyProvider ?? input.provider;
    if (nativeSessionFamily(provider) !== input.native.family)
      throw new SessionIdentityConflict();
    if (preflight)
      return {
        sessionId,
        provider,
        projectId: input.projectId,
        createdAt: input.createdAt,
        native: input.native,
      };
    this.insert.run(
      sessionId,
      provider,
      input.projectId,
      input.createdAt,
      input.native.family,
      input.native.storageScope,
      input.native.id,
    );
    return this.resolveYa(sessionId)!;
  }

  /** Only the synchronous creation transaction may allocate managed identities. */
  allocateWithinTransaction(input: Omit<SessionIdentity, "native">): void {
    parseYaSessionId(input.sessionId);
    assertUrlProjectId(input.projectId);
    if (!ALL_PROVIDERS.includes(input.provider))
      throw new Error("Invalid session provider");
    this.insert.run(
      input.sessionId,
      input.provider,
      input.projectId,
      input.createdAt,
      null,
      null,
      null,
    );
  }

  /** Caller owns the current-attempt fence and the same profile transaction. */
  bindWithinTransaction(
    sessionId: YaSessionId,
    native: NativeSessionRef,
  ): void {
    validateNative(native);
    const identity = this.resolveYa(sessionId);
    if (!identity || nativeSessionFamily(identity.provider) !== native.family)
      throw new SessionIdentityConflict();
    if (identity.native) {
      if (
        identity.native.family !== native.family ||
        identity.native.storageScope !== native.storageScope ||
        identity.native.id !== native.id
      )
        throw new SessionIdentityConflict();
      return;
    }
    if (this.lookupNative(native)) throw new SessionIdentityConflict();
    this.bind.run(native.family, native.storageScope, native.id, sessionId);
  }

  /**
   * Follow a provider's verified move of a bound transcript to another folder
   * of the same native store. Public id, launch variant and saved project are
   * kept; only the exact current binding moves, and never onto a folder
   * another identity already claims. Undefined when either has changed;
   * a move this session already made returns its identity.
   */
  relocateNative(
    sessionId: YaSessionId,
    from: NativeSessionRef,
    to: NativeSessionRef,
  ): SessionIdentity | undefined {
    validateNative(from);
    validateNative(to);
    if (from.family !== to.family || from.id !== to.id)
      throw new SessionIdentityConflict();
    this.relocate ??= this.database.prepare(
      "UPDATE session_identities SET native_scope = ? WHERE session_id = ? AND native_family = ? AND native_scope = ? AND native_id = ?",
    );
    const relocate = this.relocate;
    return this.database.transaction(() => {
      const claimed = this.lookupNative(to);
      // Another reader may have followed the same move first.
      if (claimed) return claimed.sessionId === sessionId ? claimed : undefined;
      const { changes } = relocate.run(
        to.storageScope,
        sessionId,
        from.family,
        from.storageScope,
        from.id,
      );
      return changes === 1 ? this.resolveYa(sessionId) : undefined;
    });
  }

  /**
   * Move a discovered session saved under a link's spelling to the folder
   * that link names. Only an identity adoption created (its public id is the
   * native id) has no project a person chose, so only that may move, and only
   * from the exact project the caller read. Undefined when either changed.
   */
  rehomeDiscovered(
    identity: SessionIdentity,
    projectId: UrlProjectId,
  ): SessionIdentity | undefined {
    assertUrlProjectId(projectId);
    if (!identity.native || identity.sessionId !== String(identity.native.id))
      return undefined;
    this.rehome ??= this.database.prepare(
      "UPDATE session_identities SET project_id = ? WHERE session_id = ? AND project_id = ? AND native_id = session_id",
    );
    const { changes } = this.rehome.run(
      projectId,
      identity.sessionId,
      identity.projectId,
    );
    return changes === 1 ? this.resolveYa(identity.sessionId) : undefined;
  }

  close(): void {
    this.rehome?.finalize();
    this.rehome = undefined;
    this.byPublicId.finalize();
    this.byNativeRef.finalize();
    this.byCataloguedId?.finalize();
    this.byCataloguedId = undefined;
    this.byFamilyNativeId?.finalize();
    this.byFamilyNativeId = undefined;
    this.relocate?.finalize();
    this.relocate = undefined;
    this.byNativeIds.finalize();
    this.insert.finalize();
    this.bind.finalize();
    this.pendingScope.finalize();
    this.pendingFamily.finalize();
  }
}
