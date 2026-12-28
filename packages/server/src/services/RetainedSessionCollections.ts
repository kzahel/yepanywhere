import { getLogger } from "../logging/logger.js";
import { boundedErrorMetadata } from "../logging/stall-recording.js";
import { markSynchronizeStart } from "./session-list-phases.js";
import { getProjectIdentityKey } from "../projects/paths.js";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  fromUrlProjectId,
  isYaSessionId,
  type UrlProjectId,
  type RetainedSessionCollectionState,
} from "@yep-anywhere/shared";
import type { ProviderCatalogFamily } from "../sessions/provider-catalog-family.js";
import type { SessionIdentityStore } from "../sessions/SessionIdentityStore.js";
import { catalogFileVersion } from "../sessions/catalog-adapters/row.js";
import {
  sessionCatalogRowKey,
  type NativeSessionCatalogAdapter,
  type CatalogFileLookup,
  type SessionCatalogRow,
} from "../sessions/catalog-types.js";
import { fileQuestionReader } from "../sessions/file-questions.js";
import {
  type SqliteDatabase,
  SqliteStatementCeilingError,
} from "../storage/sqlite.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  catalogStoreKey,
  type CatalogProjectsView,
  type CatalogProjectStore,
} from "../projects/catalog-projects.js";
import {
  type SessionCatalogChanges,
  type SessionCatalogReconcilePlan,
  type SessionCatalogReconcileResult,
  SESSION_CATALOG_SLOW_MS,
  SessionCatalogScanError,
  SessionCatalogService,
  type SessionCatalogStoreFailure,
  type SessionCatalogToken,
} from "./SessionCatalogService.js";

export interface RetainedSessionCollectionsOptions {
  /** YA app-data root; an earlier version's catalog files are below it. */
  dataDir: string;
  /** Profile database holding the catalog tables. */
  database: SqliteDatabase;
  adapters: ((
    rows: readonly Readonly<SessionCatalogRow>[],
    signal: AbortSignal,
    changedPaths?: ReadonlySet<string>,
    sources?: readonly CatalogProjectStore[],
    lookup?: CatalogFileLookup,
  ) => Promise<NativeSessionCatalogAdapter[] | SessionCatalogReconcilePlan>) & {
    /** Explicit opt-in: previous rows contain only the changed files. */
    scoped?: boolean;
    /** Releases what the adapters keep between scans. */
    dispose?(): void;
  };
  eventBus?: EventBus;
  projectStores?: () => readonly CatalogProjectStore[];
  shouldReadQuestions?: (row: Readonly<SessionCatalogRow>) => boolean;
  /** The native id an event's session id names; undefined while unbound. */
  nativeSessionId?: (sessionId: string) => string | undefined;
  /** How long a created session may take to arrive by its own file. */
  createdSessionGraceMs?: number;
}

const REFRESH_RETRY_MS = 5_000;
/** The longest a store that keeps failing goes between reads of its own. */
const STORE_RETRY_MAX_MS = 60_000;

interface FailedStore extends SessionCatalogStoreFailure {
  attempts: number;
  retryAt: number;
}

/**
 * Families whose provider watcher reports only internally
 * (`internalOnly` in server-main's watcher specs), so their file changes never
 * reach `invalidate(path)`. Every other family's watcher does.
 */
const INTERNALLY_OBSERVED_FAMILIES = new Set(["grok", "opencode"]);

/**
 * The native id an event's session id names. A public YA id resolves through
 * its identity (undefined while unbound); any other id is already native.
 * `isYaSessionId` accepts every opaque id, so only a registered identity
 * distinguishes the two.
 */
export function catalogNativeSessionId(
  identities?: Pick<SessionIdentityStore, "resolveYa">,
): (sessionId: string) => string | undefined {
  return (sessionId) => {
    const identity = isYaSessionId(sessionId)
      ? identities?.resolveYa(sessionId)
      : undefined;
    return identity ? identity.native?.id : sessionId;
  };
}

/** One durable catalog and one finite refresh, shared by every collection query. */
export class RetainedSessionCollections {
  private readonly catalog: SessionCatalogService;
  private initialization?: Promise<void>;
  private work?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly controller = new AbortController();
  private unsubscribe?: () => void;
  private dirty = true;
  private discover = true;
  private readonly changedPaths = new Set<string>();
  private retryAfter = 0;
  private refreshError?: string;
  /**
   * Stores whose last read failed while others were published, by store key;
   * at most one entry per eligible store. An entry leaves when its store is
   * next read whole or is no longer discovered.
   */
  private readonly failedStores = new Map<string, FailedStore>();
  /**
   * A statement-ceiling breach, kept for the life of this owner. It is a code
   * defect no retry clears, so every later read throws it: serving the rows
   * from before the lost write would show a defect as missing sessions.
   */
  private breach?: SqliteStatementCeilingError;
  private initialized = false;
  /**
   * A whole discovery finished in this process. An empty profile publishes
   * no generation, so the generation alone would leave it incomplete forever.
   */
  private discovered = false;
  /** Counts invalidations, so a pass can tell one that arrived while it ran. */
  private revision = 0;
  /**
   * What the last pass vouches for: stores this process has read in full, with
   * no failure since, as of the invalidation the pass started from and the
   * generation it ended with. Until there is one, the published rows are only
   * what an earlier run saved. `refreshError` cannot say so: a retry clears it
   * before anything has been read again.
   */
  private verification?: {
    storesKey: string;
    revision: number;
    token: SessionCatalogToken;
  };
  private projectView: CatalogProjectsView = {
    projects: [],
    complete: false,
    version: "uninitialized",
  };
  private readonly questionIds = new Set<string>();
  /** The catalog generation the project view was last brought to. */
  /** One pointer per accepted native project; replaced with projectView, no session mirror. */
  private projectByIdentity = new Map<
    string,
    import("../projects/catalog-projects.js").CatalogProject
  >();
  private projectedToken?: SessionCatalogToken;
  private projectStoresKey?: string;
  private projectedStoresKey?: string;
  /** Created session ids, each with the time its grace period ends. */
  private readonly createdSessions = new Map<string, number>();
  private createdTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: RetainedSessionCollectionsOptions) {
    this.catalog = new SessionCatalogService({
      database: options.database,
      legacyCatalogDir: join(options.dataDir, "session-catalog"),
      maxRowBytes: 256 * 1024,
    });
  }

  private latchBreach(error: unknown): void {
    if (this.breach || !(error instanceof SqliteStatementCeilingError)) return;
    this.breach = error;
    this.refreshError = error.message;
    getLogger().error(
      { event: "session_catalog_statement_ceiling", err: error },
      "SESSION_CATALOG: SQLite statement ceiling breached; refusing reads",
    );
  }

  private assertReadable(): void {
    this.controller.signal.throwIfAborted();
    if (this.breach) throw this.breach;
  }

  private initialize(): Promise<void> {
    // A failed start (an I/O error on the legacy files, a busy database) is
    // retried by the next read rather than kept.
    this.initialization ??= this.catalog.initialize().then(
      () => {
        this.initialized = true;
        if (this.controller.signal.aborted) return;
        this.unsubscribe = this.options.eventBus?.subscribe((event) => {
          if (event.type === "session-created") {
            this.awaitCreated(event.session.id);
          } else if (
            event.type === "session-updated" ||
            (event.type === "process-state-changed" &&
              event.activity !== "in-turn")
          ) {
            this.refreshUnwatchedStore(event.sessionId);
          } else if (
            event.type === "file-change" &&
            event.fileType === "session"
          ) {
            this.invalidate(event.path);
          } else if (
            event.type === "session-metadata-changed" &&
            event.archived === false
          ) {
            // Reconsider deferred questions without rediscovering unchanged files.
            const id = this.nativeId(event.sessionId);
            if (id) this.questionIds.add(id);
            this.dirty = true;
            this.schedule();
          }
        });
      },
      (error: unknown) => {
        this.initialization = undefined;
        this.latchBreach(error);
        throw error;
      },
    );
    return this.initialization;
  }

  getState(): RetainedSessionCollectionState {
    const token = this.catalog.getToken();
    return {
      ...token,
      complete: this.discovered || token.catalogGeneration > 0,
      refreshing: Boolean(this.work || this.timer),
      ...this.describeError(),
    };
  }

  /** The pass's own failure, or else the stores it had to leave as they were. */
  private describeError(): { refreshError?: string } {
    const refreshError =
      this.refreshError ??
      [...this.failedStores.values()]
        .map((store) => `${store.catalogFamily}: ${store.error.message}`)
        .join("; ");
    return refreshError ? { refreshError } : {};
  }

  /** Counters and the row working set, for maintenance diagnostics. */
  getDiagnostics() {
    // The reset reason quotes the damaged row or file, so only its count leaves.
    const { lastResetReason: _reason, ...service } = this.catalog.getMetrics();
    return { service, workingSet: this.catalog.getWorkingSetMetrics() };
  }

  /** The collection query owner shares this profile's portable SQL connection. */
  get queryDatabase(): SqliteDatabase {
    return this.options.database;
  }
  get querySignal(): AbortSignal {
    return this.controller.signal;
  }

  /** Cache invalidation follows accepted catalog publications, not raw events. */
  getVersion(): string | undefined {
    if (!this.initialized) return undefined;
    const token = this.catalog.getToken();
    return `${token.catalogEpoch}:${token.catalogGeneration}`;
  }

  /** Optional projections cannot initialize discovery or schedule a refresh. */
  async readPublishedRows() {
    this.assertReadable();
    return this.initialized ? this.catalog.readRows() : { rows: [] };
  }

  /** One project's accepted rows without discovery, enrichment or adoption. */
  async readPublishedProjectRows(
    projectId: UrlProjectId,
  ): Promise<readonly Readonly<SessionCatalogRow>[]> {
    this.assertReadable();
    await this.initialize();
    this.assertReadable();
    const accepted = await this.catalog.readProjectRows(
      getProjectIdentityKey(fromUrlProjectId(projectId)),
    );
    this.assertReadable();
    return accepted.rows;
  }

  async readState() {
    await this.initialize();
    this.assertReadable();
    this.schedule();
    return this.getState();
  }

  async read() {
    await this.initialize();
    this.assertReadable();
    this.schedule();
    const result = await this.catalog.readRows();
    return {
      rows: result.rows,
      catalog: {
        ...this.getState(),
        catalogEpoch: result.snapshot.catalogEpoch,
        catalogGeneration: result.snapshot.catalogGeneration,
        complete: this.discovered || result.snapshot.catalogGeneration > 0,
      },
    };
  }

  peekProjects(): CatalogProjectsView {
    const stores = this.options.projectStores?.() ?? [];
    if (!stores.length)
      return {
        projects: [],
        complete: true,
        version: "unused",
        verified: true,
      };
    if (this.projectedStoresKey !== JSON.stringify(stores.map(catalogStoreKey)))
      return {
        projects: [],
        complete: false,
        version: "uninitialized",
        refreshing: Boolean(this.work || this.timer),
        ...this.describeError(),
      };
    return {
      ...this.projectView,
      verified: this.isVerified(),
      refreshing: Boolean(this.work || this.timer),
      ...this.describeError(),
    };
  }

  /** Whether the project view is what the provider stores hold, not older. */
  private isVerified(): boolean {
    return (
      this.projectView.complete &&
      !this.dirty &&
      !this.refreshError &&
      this.failedStores.size === 0 &&
      this.verification !== undefined &&
      this.verification.revision === this.revision &&
      this.verification.storesKey === this.projectedStoresKey &&
      sameToken(this.verification.token, this.projectedToken) &&
      sameToken(this.verification.token, this.catalog.getToken())
    );
  }

  private storesKey(): string {
    return JSON.stringify(
      (this.options.projectStores?.() ?? []).map(catalogStoreKey),
    );
  }

  /** Record what a pass that started from `revision` and `storesKey` read. */
  private verify(full: boolean, revision: number, storesKey: string): void {
    const readInFull = full || this.verification?.storesKey === storesKey;
    if (!readInFull || storesKey !== this.storesKey()) {
      // A store was enabled that no full pass has read.
      this.verification = undefined;
      this.invalidate();
      return;
    }
    this.verification = {
      storesKey,
      revision,
      token: this.catalog.getToken(),
    };
  }

  peekProject(projectId: string) {
    if (this.peekProjects().version !== this.projectView.version)
      return undefined;
    try {
      return this.projectByIdentity.get(
        getProjectIdentityKey(fromUrlProjectId(projectId as UrlProjectId)),
      );
    } catch {
      return undefined;
    }
  }

  async readProjects(refresh = false): Promise<CatalogProjectsView> {
    if (!this.options.projectStores?.().length) return this.peekProjects();
    await this.initialize();
    this.assertReadable();
    const storesKey = JSON.stringify(
      this.options.projectStores!().map(catalogStoreKey),
    );
    if (storesKey !== this.projectStoresKey) {
      this.projectStoresKey = storesKey;
      this.invalidate();
    }
    if (refresh) this.retryFailedStores();
    if (refresh && (this.work || (this.dirty && Date.now() >= this.retryAfter)))
      await this.runRefresh();
    this.assertReadable();
    this.updateProjects();
    this.schedule();
    return this.peekProjects();
  }

  /**
   * Bring the project view to the published generation from the rows that
   * changed since the generation it shows (gap item 30), rather than folding
   * every row again.
   */
  private updateProjects(): void {
    const stores = this.options.projectStores?.() ?? [];
    const storesKey = JSON.stringify(stores.map(catalogStoreKey));
    const token = this.catalog.getToken();
    const sameStores = storesKey === this.projectedStoresKey;
    if (sameStores && sameToken(token, this.projectedToken)) return;
    const startedAt = performance.now();
    const next = this.catalog.readProjects(stores);
    const durationMs = performance.now() - startedAt;
    if (durationMs >= SESSION_CATALOG_SLOW_MS)
      getLogger().warn(
        {
          event: "session_catalog_projection_slow",
          projects: next.projects.length,
          stores: stores.length,
          durationMs: Math.round(durationMs),
        },
        "SESSION_CATALOG: slow project projection",
      );
    else
      getLogger().debug(
        { projects: next.projects.length, durationMs },
        "SESSION_CATALOG: projected projects",
      );
    if (next.version !== this.projectView.version) {
      this.projectView = next;
      this.projectByIdentity = new Map(
        next.projects.map((project) => [
          getProjectIdentityKey(project.path),
          project,
        ]),
      );
    }
    this.projectedToken = {
      ...token,
    };
    this.projectedStoresKey = storesKey;
    this.projectStoresKey = storesKey;
  }

  /** Rows written and keys removed since `since`; see `SessionCatalogService.readChanges`. */
  async readChanges(
    since?: SessionCatalogToken,
    scheduleDiscovery = true,
  ): Promise<SessionCatalogChanges> {
    markSynchronizeStart();
    await this.initialize();
    this.assertReadable();
    if (scheduleDiscovery) this.schedule();
    return this.catalog.readChanges(since);
  }

  /** The published row under a `sessionCatalogRowKey`, without discovery. */
  async readRow(key: string): Promise<Readonly<SessionCatalogRow> | undefined> {
    await this.initialize();
    this.assertReadable();
    return this.catalog.readRow(key);
  }

  /**
   * Published rows carrying any of these native session ids, in the order a
   * complete read yields them, through the native-id index and without
   * discovery.
   */
  async readNativeRows(
    nativeIds: readonly string[],
  ): Promise<readonly Readonly<SessionCatalogRow>[]> {
    await this.initialize();
    this.assertReadable();
    this.schedule();
    const rows = new Map<string, Readonly<SessionCatalogRow>>();
    for (const id of new Set(nativeIds))
      for (const row of this.catalog.readNativeRows(id))
        rows.set(sessionCatalogRowKey(row), row);
    return [...rows.entries()]
      .sort(([left], [right]) => this.catalog.compareRowOrder(left, right))
      .map(([, row]) => row);
  }

  compareRowOrder(left: string, right: string): number {
    return this.catalog.compareRowOrder(left, right);
  }

  invalidate(path?: string): void {
    this.revision++;
    this.markChanged(path);
    this.schedule();
  }

  private markChanged(path?: string): void {
    this.dirty = true;
    if (path && this.changedPaths.size < 1024) this.changedPaths.add(path);
    else this.discover = true;
  }

  /** Ask again for each failed store whose own backoff has passed. */
  private retryFailedStores(): void {
    const now = Date.now();
    for (const store of this.failedStores.values())
      if (store.retryAt <= now) this.markChanged(store.storeKey);
  }

  /**
   * One scoped reconciliation when a native watcher completes its initial
   * baseline so commits between first scan and watcher activation converge.
   */
  observationReady(family: ProviderCatalogFamily): void {
    if (
      (family !== "antigravity" && family !== "copilot") ||
      this.controller.signal.aborted
    )
      return;
    for (const store of this.options.projectStores?.() ?? []) {
      if (store.catalogFamily === family) this.invalidate(store.storeKey);
    }
  }

  private nativeId(sessionId: string): string | undefined {
    return this.options.nativeSessionId
      ? this.options.nativeSessionId(sessionId)
      : sessionId;
  }

  /**
   * Session activity reaches most rows through their watched files. Stores
   * observed only internally (Grok, OpenCode) are not, so activity on one of
   * their sessions refreshes that one store rather than every provider. An
   * OpenCode database holds every session that can be active, so it is read
   * without the legacy tree. A Grok store is scanned whole, because nothing
   * else yet reports a session started outside YA.
   */
  private refreshUnwatchedStore(sessionId: string): void {
    const id = this.nativeId(sessionId);
    if (!id) return;
    if (!this.initialized) return;
    for (const row of this.catalog.readNativeRows(id))
      if (INTERNALLY_OBSERVED_FAMILIES.has(row.catalogFamily))
        this.invalidate(
          row.catalogFamily === "opencode" && row.location.kind === "database"
            ? row.location.path
            : row.storeKey,
        );
  }

  /**
   * A created session normally arrives by its own file within one refresh.
   * Discovery runs only for one still missing when its own grace period ends:
   * its file appeared before its provider's watcher started, or in a store
   * the catalog cannot classify a new file in.
   */
  private awaitCreated(sessionId: string): void {
    if (this.controller.signal.aborted) return;
    if (!this.createdSessions.has(sessionId))
      this.createdSessions.set(
        sessionId,
        Date.now() + (this.options.createdSessionGraceMs ?? 3_000),
      );
    this.armCreatedTimer();
  }

  private armCreatedTimer(): void {
    if (this.createdTimer || !this.createdSessions.size) return;
    const due = Math.min(...this.createdSessions.values());
    this.createdTimer = setTimeout(
      () => {
        this.createdTimer = undefined;
        void this.confirmCreated()
          .catch((error: unknown) => {
            this.latchBreach(error);
            // Disposed or unreadable: the next publication or reset covers it.
            if (!this.controller.signal.aborted)
              getLogger().warn(
                {
                  event: "session_catalog_created_check_failed",
                  ...boundedErrorMetadata(error),
                },
                "SESSION_CATALOG: confirming a created session failed",
              );
          })
          .finally(() => {
            if (!this.controller.signal.aborted) this.armCreatedTimer();
          });
      },
      Math.max(0, due - Date.now()),
    );
    this.createdTimer.unref?.();
  }

  private async confirmCreated(): Promise<void> {
    const now = Date.now();
    const due: string[] = [];
    for (const [sessionId, deadline] of this.createdSessions)
      if (deadline <= now) {
        due.push(sessionId);
        this.createdSessions.delete(sessionId);
      }
    // Let the refresh carrying the sessions' own files land first. A run
    // already in flight may predate them, so settle until nothing targeted
    // is pending (bounded: a busy catalog falls through to the check).
    for (let pass = 0; pass < 3; pass++) {
      if (this.work !== undefined) await this.work;
      else if (this.dirty && !this.discover && Date.now() >= this.retryAfter)
        await this.runRefresh();
      else break;
    }

    if (
      due.some((sessionId) => {
        const id = this.nativeId(sessionId);
        return !id || !this.catalog.readNativeRows(id).length;
      })
    )
      this.invalidate();
  }

  private schedule(): void {
    if (
      !this.initialization ||
      this.work ||
      this.timer ||
      this.breach ||
      this.controller.signal.aborted ||
      Date.now() < this.retryAfter
    )
      return;
    this.retryFailedStores();
    if (!this.dirty) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Rejects only for a latched breach, which the next read throws.
      this.runRefresh().catch(() => {});
    }, 300);
    this.timer.unref?.();
  }

  /**
   * Explicit refresh is also the finite operation joined by lifecycle tests.
   * A provider or storage failure resolves, reported as `refreshError` beside
   * the kept rows; a statement-ceiling breach rejects. A store that fails
   * beside others that were read holds back only itself, and is read again
   * here whatever its backoff.
   */
  refresh(): Promise<void> {
    for (const store of this.failedStores.values()) {
      store.retryAt = 0;
      this.markChanged(store.storeKey);
    }
    return this.runRefresh();
  }

  private runRefresh(): Promise<void> {
    if (this.controller.signal.aborted) return Promise.resolve();
    if (this.breach) return Promise.reject(this.breach);
    if (this.work !== undefined) return this.work;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const changedPaths = this.discover ? undefined : new Set(this.changedPaths);
    this.discover = false;
    this.changedPaths.clear();
    this.dirty = false;
    this.refreshError = undefined;
    const storesKey = this.storesKey();
    const { revision } = this;
    this.work = this.initialize()
      .then(() => this.reconcile(changedPaths))
      .then(() => this.verify(!changedPaths, revision, storesKey))
      .catch((error: unknown) => {
        this.verification = undefined;
        if (this.controller.signal.aborted) return;
        this.latchBreach(error);
        if (this.breach) throw this.breach;
        this.dirty = true;
        this.discover = true;
        this.retryAfter = Date.now() + REFRESH_RETRY_MS;
        getLogger().warn(
          {
            event: "session_catalog_refresh_failed",
            ...boundedErrorMetadata(error),
            scoped: changedPaths !== undefined,
            retryAfterMs: REFRESH_RETRY_MS,
          },
          "SESSION_CATALOG: refresh failed; keeping the published rows",
        );
        this.refreshError =
          error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.work = undefined;
        if (!this.controller.signal.aborted && this.initialized) {
          this.publish();
          this.schedule();
        }
      });
    return this.work;
  }

  private publish(): void {
    this.options.eventBus?.emit({
      type: "session-catalog-updated",
      catalog: this.getState(),
      timestamp: new Date().toISOString(),
    });
  }

  private async reconcile(changedPaths?: ReadonlySet<string>): Promise<void> {
    const before = this.catalog.getToken();
    const rows =
      changedPaths && this.options.adapters.scoped
        ? this.catalog.readFileRows(changedPaths)
        : (await this.catalog.readRows()).rows;
    const adapters = await this.options.adapters(
      rows,
      this.controller.signal,
      changedPaths,
      this.catalog.getSnapshot().providerSources,
      changedPaths && this.options.adapters.scoped
        ? {
            fileStoreProject: (family, store) =>
              this.catalog.fileStoreProject(family, store),
            newCodexSessionProject: (store, projectKey, id) =>
              this.catalog.newCodexSessionProject(store, projectKey, id),
            hasCodexSession: (store, id) =>
              this.catalog.hasCodexSession(store, id),
            readAllRows: async () => (await this.catalog.readRows()).rows,
          }
        : undefined,
    );
    this.controller.signal.throwIfAborted();
    // An unscoped factory's list may leave out a store it did not read.
    const discovery = !changedPaths || this.options.adapters.scoped === true;
    await this.publishScans(adapters, discovery);
    if (!changedPaths) this.discovered = true;

    // The first publication is usable before any optional tail is opened.
    const accepted = changedPaths
      ? this.catalog.readChanges(before)
      : { rows: this.catalog.readUnresolvedQuestions() };
    this.updateProjects();
    this.publish();
    // Questions found here are row upserts: one more generation carrying
    // just those rows, not a second publication of every row.
    const enriched: SessionCatalogRow[] = [];
    const questions = new Map(
      accepted.rows.map((row) => [
        JSON.stringify([row.catalogFamily, row.storeKey, row.sessionId]),
        row,
      ]),
    );
    for (const id of this.questionIds)
      for (const row of this.catalog.readNativeRows(id))
        questions.set(
          JSON.stringify([row.catalogFamily, row.storeKey, row.sessionId]),
          row,
        );
    this.questionIds.clear();
    for (const row of questions.values()) {
      this.controller.signal.throwIfAborted();
      // Its files cannot be read now; the store's own retry covers them.
      if (this.failedStores.has(catalogStoreKey(row))) continue;
      const readQuestions = fileQuestionReader(row.catalogFamily);
      if (
        !readQuestions ||
        row.location.kind !== "file" ||
        row.asyncQuestions !== undefined ||
        !this.options.shouldReadQuestions?.(row)
      )
        continue;
      const filePath = row.location.path;
      try {
        const before = catalogFileVersion(await stat(filePath));
        if (before !== row.sourceVersion) {
          this.invalidate(filePath);
          continue;
        }
        const asyncQuestions = await readQuestions(filePath);
        if (catalogFileVersion(await stat(filePath)) !== before) {
          this.invalidate(filePath);
          continue;
        }
        if (asyncQuestions !== undefined)
          enriched.push({ ...row, asyncQuestions });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.invalidate(filePath);
      }
    }
    if (enriched.length) {
      this.controller.signal.throwIfAborted();
      await this.catalog.upsertRows(enriched);
    }
  }

  /** Publish what could be read, and record the stores that could not be. */
  private async publishScans(
    scanned: NativeSessionCatalogAdapter[] | SessionCatalogReconcilePlan,
    discovery: boolean,
  ): Promise<void> {
    const plan = Array.isArray(scanned)
      ? { adapters: scanned, replaceAll: true }
      : scanned;
    if (plan.replaceAll) {
      const result = await this.catalog.reconcile(plan);
      const discovered = new Set(plan.adapters.map(catalogStoreKey));
      for (const key of this.failedStores.keys())
        if (discovery && !discovered.has(key)) this.failedStores.delete(key);
      this.recordStores(result);
      return;
    }
    // Changes to a failed store wait for its retry, which reads it whole.
    const now = Date.now();
    const adapters = plan.adapters.filter(
      (adapter) =>
        (this.failedStores.get(catalogStoreKey(adapter))?.retryAt ?? 0) <= now,
    );
    try {
      this.recordStores(await this.catalog.reconcile({ ...plan, adapters }));
    } catch (error) {
      // Only the changed stores were read here. That all of those failed says
      // nothing about the others, so it must not hold them back either.
      if (!(error instanceof SessionCatalogScanError)) throw error;
      this.recordStores({ completeStores: [], failures: error.failures });
    }
  }

  private recordStores({
    completeStores,
    failures,
  }: Pick<SessionCatalogReconcileResult, "completeStores" | "failures">): void {
    for (const store of completeStores)
      this.failedStores.delete(catalogStoreKey(store));
    for (const failure of failures) {
      const key = catalogStoreKey(failure);
      const attempts = (this.failedStores.get(key)?.attempts ?? 0) + 1;
      const retryAfterMs = Math.min(
        STORE_RETRY_MAX_MS,
        REFRESH_RETRY_MS * 2 ** (attempts - 1),
      );
      this.failedStores.set(key, {
        ...failure,
        attempts,
        retryAt: Date.now() + retryAfterMs,
      });
      getLogger().warn(
        {
          event: "session_catalog_store_failed",
          ...boundedErrorMetadata(failure.error),
          catalogFamily: failure.catalogFamily,
          attempts,
          retryAfterMs,
        },
        "SESSION_CATALOG: a store could not be read; keeping its published rows",
      );
    }
  }

  async dispose(): Promise<void> {
    this.controller.abort();
    this.unsubscribe?.();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.createdTimer) clearTimeout(this.createdTimer);
    this.createdTimer = undefined;
    this.catalog.stop();
    await this.work?.catch(() => {});
    this.options.adapters.dispose?.();
  }
}

function sameToken(
  left: SessionCatalogToken,
  right: SessionCatalogToken | undefined,
): boolean {
  return (
    left.catalogEpoch === right?.catalogEpoch &&
    left.catalogGeneration === right.catalogGeneration
  );
}
