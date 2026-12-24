import {
  reportRetainedQueryFallback,
  reportRetainedQueryTiming,
  type RetainedQueryOperation,
} from "./retained-query-diagnostics.js";
import {
  projectCardMembership,
  type ProjectCardGroup,
  savedProjectCardGroups,
} from "./project-card-counts.js";
import {
  SIDEBAR_SESSION_FEEDS,
  type SidebarSessionLimits,
  type SidebarSessionSnapshot,
} from "@yep-anywhere/shared/sidebar-snapshot";
import { realpathSync } from "node:fs";
import { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { NotificationService } from "../notifications/NotificationService.js";
import { resolveInboxLineage } from "./inbox-lineage.js";
import { SessionQueryCheckpoint } from "./session-query-checkpoint.js";
import type { SessionMetadata } from "../metadata/SessionMetadataService.js";
import {
  isYaSessionId,
  truncateSessionTitle,
  type NativeSessionRef,
  type ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import { getProjectName, isDetachedProjectPath } from "../projects/paths.js";
import {
  projectCatalogIdentities,
  projectCatalogIdentityResult,
  catalogWithIdentityConflicts,
  nativeCatalogSessionRef,
} from "../sessions/catalog-identity.js";
import {
  sessionCatalogRowKey,
  type SessionCatalogRow,
} from "../sessions/catalog-types.js";
import { mergeCreationGlobalItems } from "../routes/creation-session-collections.js";
import { NAMED_SIDEBAR_SESSION_RULE } from "./sidebar-named-section.js";
import {
  compareProjectOptions,
  retainedNativeItem,
} from "../routes/retained-session-item.js";
import type { RetainedItemsDeps } from "../routes/retained-session-collections.js";
import { getActiveSessionIndexOptions } from "../routes/session-list-options.js";
import type { GlobalSessionItem } from "../routes/global-sessions.js";
import {
  inboxModelConfig,
  type InboxModelConfig,
} from "../sessions/inbox-model-config.js";
import type { SessionCatalogToken } from "./SessionCatalogService.js";
import type { RetainedSessionCollections } from "./RetainedSessionCollections.js";
import {
  SessionCollectionSql,
  type CollectionPageQuery,
  type CollectionStoredRow,
} from "./session-collection-sql.js";
import { sessionOwnershipFromProcess } from "../sessions/session-runtime-overlay.js";
import { overlayProviderChildStatuses } from "../sessions/provider-child-status.js";
import type { ApiSession } from "../core-api/contracts.js";
import {
  apiTimestamp,
  type SessionApiIndexRow,
  type SessionApiPageQuery,
} from "./session-api-collection.js";

/** A single weakly owned query projection per retained collection, never per tab.
 * Different dependency owners replace the projection, rather than sharing facts.
 */
const owners = new WeakMap<
  RetainedSessionCollections,
  { deps: RetainedItemsDeps; index: RetainedSessionQuery }
>();
const INPUTS = [
  "signal",
  "sessionMetadataService",
  "supervisor",
  "notificationService",
  "externalTracker",
  "sessionAutoArchiveDays",
  "projectDisplayName",
] as const;
export function retainedSessionQuery(
  service: RetainedSessionCollections,
  deps: RetainedItemsDeps,
): RetainedSessionQuery {
  const known = owners.get(service);
  if (known && INPUTS.every((key) => known.deps[key] === deps[key]))
    return known.index;
  owners.delete(service);
  known?.index.dispose();
  const index = new RetainedSessionQuery(service, deps);
  owners.set(service, { deps, index });
  return index;
}

export async function readProjectCardGroups(
  service: RetainedSessionCollections | undefined,
  deps: RetainedItemsDeps,
  projectId?: string,
): Promise<Map<string, ProjectCardGroup>> {
  const metadata = deps.sessionMetadataService;
  if (!service || deps.signal?.aborted || !metadata?.creations)
    return new Map();
  try {
    if (!metadata.creations.hasRecords) return new Map();
    return await retainedSessionQuery(service, deps).projectCards(projectId);
  } catch (err) {
    if (deps.signal?.aborted || service.querySignal.aborted) return new Map();
    reportRetainedQueryFallback("project_cards_from_saved_creations", err);
    return savedProjectCardGroups(metadata, projectId);
  }
}

/**
 * Waiting Inbox reads share a run only within one clock bucket, evaluated at
 * the latest caller's time. It divides a UTC day, so no run spans two archive
 * cutoffs, and a caller with a distant clock always gets its own run.
 */
const INBOX_CLOCK_BUCKET_MS = 60_000;

/** Private projection data is stripped before ordinary session lists leave. */
type StoredCollectionItem = GlobalSessionItem & {
  inboxModelConfig?: InboxModelConfig;
};

export class RetainedSessionQuery {
  private readonly sql: SessionCollectionSql;
  private checkpoint?: SessionQueryCheckpoint;
  private checkpointSignature = "";
  private needsRestoreIndexes = false;
  private token?: SessionCatalogToken;
  private nextOrdinal = 0;
  private nextControlOrdinal = 1_000_000_000;
  private overflow = false;
  /** Pending overlays observed before their eventual commit or cancellation. */
  private pendingIds = new Set<string>();
  /** Project names are response-sized, not one entry per session. */
  private names = new Map<string, string>();
  /** The working index's project rows, read again only after they change. */
  private projectRows?: ReturnType<SessionCollectionSql["sourceProjects"]>;
  private chain: Promise<void> = Promise.resolve();
  /** Identical list reads still waiting their turn on `chain`, by request. */
  private readonly waitingReads = new Map<
    string,
    { task?: Promise<unknown>; relationships: unknown; now: number }
  >();
  /** The running query's synchronization cost; runs never overlap. */
  private synchronizeMs = 0;
  private rebuilt = false;
  /** Whether every committed creator fact is in the index. */
  private creatorsCurrent = false;
  private disposed = false;
  private readonly unsubscribers: Array<() => void> = [];
  constructor(
    private readonly service: RetainedSessionCollections,
    private readonly deps: RetainedItemsDeps,
  ) {
    this.sql = new SessionCollectionSql(service.queryDatabase);
    try {
      const metadata = deps.sessionMetadataService,
        seen = deps.notificationService;
      const file = service.queryDatabase.prepare("PRAGMA database_list");
      let databaseFile: string | undefined;
      try {
        databaseFile = file
          .all<{ name: string; file: string }>()
          .find((r) => r.name === "main")?.file;
      } finally {
        file.finalize();
      }
      const sameFile = (path: string) =>
        !!databaseFile && realpathSync(path) === realpathSync(databaseFile);
      if (
        (!metadata ||
          (metadata instanceof SessionMetadataService &&
            sameFile(metadata.getFilePath()))) &&
        (!seen ||
          (seen instanceof NotificationService && sameFile(seen.getFilePath())))
      ) {
        this.checkpointSignature = JSON.stringify([
          Boolean(metadata),
          Boolean(seen),
          NAMED_SIDEBAR_SESSION_RULE,
          "inbox-visibility-v1",
        ]);
        this.checkpoint = new SessionQueryCheckpoint(
          this.sql.db,
          this.sql.prefix,
        );
        const restored = this.checkpoint.claim(
          this.checkpointSignature,
          Boolean(metadata),
        );
        if (restored) {
          this.token = restored.token;
          this.nextOrdinal = restored.nextOrdinal;
          this.nextControlOrdinal = restored.nextControlOrdinal;
          this.names = new Map(restored.names);
          this.sql.creators.revision = restored.creatorRevision ?? undefined;
          this.needsRestoreIndexes = true;
        }
      }
      const dirty = (id: string) => {
        try {
          this.sql.markDirty(id);
        } catch (error) {
          if (!this.overflow)
            reportRetainedQueryFallback("dirty_mark_failed", error);
          this.overflow = true;
        }
      };
      const unsubscribeMetadata = deps.sessionMetadataService
        ?.collectionState?.()
        .subscribe(dirty);
      if (unsubscribeMetadata) this.unsubscribers.push(unsubscribeMetadata);
      const notification = deps.notificationService?.subscribeChanges?.(dirty);
      const creation =
        deps.sessionMetadataService?.creations?.subscribeChanges?.(dirty);
      if (notification) this.unsubscribers.push(notification);
      if (creation) this.unsubscribers.push(creation);
      const dispose = () => this.dispose();
      service.querySignal.addEventListener("abort", dispose, { once: true });
      this.unsubscribers.push(() =>
        service.querySignal.removeEventListener("abort", dispose),
      );
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  private run<T>(
    operation: RetainedQueryOperation,
    read: () => Promise<T>,
  ): Promise<T> {
    const queuedAt = performance.now();
    const task = this.chain.then(async () => {
      this.service.querySignal.throwIfAborted();
      this.deps.signal?.throwIfAborted();
      if (this.disposed) throw new Error("Collection query owner retired");
      const startedAt = performance.now();
      let failed = false;
      this.synchronizeMs = 0;
      this.rebuilt = false;
      try {
        return await read();
      } catch (error) {
        failed = true;
        this.token = undefined;
        this.projectRows = undefined;
        throw error;
      } finally {
        reportRetainedQueryTiming({
          operation,
          durationMs: performance.now() - startedAt,
          queuedMs: startedAt - queuedAt,
          synchronizeMs: this.synchronizeMs,
          rebuilt: this.rebuilt,
          failed,
        });
      }
    });
    this.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
  /**
   * Share one run among identical list reads that are waiting their turn, so
   * a reconnect herd asking for the same view computes it once. A read leaves
   * the waiting set when it starts: every caller's answer is computed after
   * that caller asked, and nothing is retained once it is delivered. A herd
   * that keeps arriving during a run therefore costs that run and one more.
   * `read` receives the latest `now` among the callers it answers.
   */
  private runShared<T>(
    operation: RetainedQueryOperation,
    request: string,
    relationships: unknown,
    read: (now: number) => Promise<T>,
    now = 0,
  ): Promise<T> {
    const waiting = this.waitingReads.get(request);
    if (waiting?.task && waiting.relationships === relationships) {
      waiting.now = Math.max(waiting.now, now);
      return waiting.task as Promise<T>;
    }
    const entry: { task?: Promise<T>; relationships: unknown; now: number } = {
      relationships,
      now,
    };
    const started = () => {
      if (this.waitingReads.get(request) === entry)
        this.waitingReads.delete(request);
    };
    const task = this.run(operation, () => {
      started();
      return read(entry.now);
    });
    entry.task = task;
    this.waitingReads.set(request, entry);
    // A retired or aborted owner rejects before the read starts.
    task.catch(started);
    return task;
  }
  private cutoff(now: number) {
    const value = getActiveSessionIndexOptions(
      this.deps.sessionAutoArchiveDays,
      now,
    )?.activeAfterMs;
    return value !== undefined && Number.isFinite(value) ? value : undefined;
  }
  private async synchronize(now: number, scheduleDiscovery = true) {
    const startedAt = performance.now();
    try {
      await this.synchronizeIndex(now, scheduleDiscovery);
    } finally {
      this.synchronizeMs += performance.now() - startedAt;
    }
  }
  private async synchronizeIndex(now: number, scheduleDiscovery: boolean) {
    if (this.needsRestoreIndexes) {
      this.needsRestoreIndexes = false;
      await this.sql.finishReplacement(this.service.querySignal);
    }
    const revision = this.checkpoint?.revision();
    const overlayRevision =
      this.deps.sessionMetadataService?.collectionState?.().overlayRevision;
    const changes = await this.service.readChanges(
      this.overflow ? undefined : this.token,
      scheduleDiscovery,
    );
    this.service.querySignal.throwIfAborted();
    const full = changes.full;
    if (full) this.rebuilt = true;
    const affected = new Set<string>();
    this.overflow = false;
    for (const id of this.sql.dirty()) affected.add(id);
    for (const id of this.pendingIds) affected.add(id);
    this.pendingIds = new Set(
      this.deps.sessionMetadataService?.collectionState?.().pending.keys() ??
        [],
    );
    for (const id of this.pendingIds) affected.add(id);
    for (const id of this.sql.liveIds()) affected.add(id);
    for (const process of this.deps.supervisor?.getAllProcesses?.() ?? [])
      affected.add(process.sessionId);
    const sourceProjects = new Set<string>();
    if (full) {
      this.checkpoint?.beginReplacement();
      this.sql.beginReplacement();
      this.names.clear();
      this.nextOrdinal = 0;
      this.nextControlOrdinal = 1_000_000_000;
      for (const row of this.deps.sessionMetadataService?.creations?.listProjections() ??
        [])
        affected.add(row.sessionId);
    }
    for (const key of changes.removed) {
      const k = sessionCatalogRowKey(key);
      const old = this.sql.source(k);
      if (old?.public_id) affected.add(old.public_id);
      if (old?.project_id) sourceProjects.add(old.project_id);
      this.sql.removeSource(k);
    }
    const native = new Map<string, Readonly<SessionCatalogRow>>(
      changes.rows.map((row) => [sessionCatalogRowKey(row), row]),
    );
    for (const { key } of this.sql.unstableSources())
      if (!native.has(key)) {
        const row = await this.service.readRow(key);
        if (row) native.set(key, row);
      }
    const originals = [...native.values()];
    const projection = await projectCatalogIdentityResult(
      originals,
      this.deps.sessionMetadataService,
      this.service.querySignal,
    );
    const projected = projection.rows;
    const conflicts = new Set(projection.conflicts.map(sessionCatalogRowKey));
    const projectedByKey = new Map(
      projected.map((row) => [
        sessionCatalogRowKey({ ...row, sessionId: row.nativeSessionId }),
        row,
      ]),
    );
    for (let offset = 0; offset < originals.length; offset += 256) {
      this.service.querySignal.throwIfAborted();
      this.sql.db.transaction(() => {
        for (const row of originals.slice(offset, offset + 256)) {
          const key = sessionCatalogRowKey(row);
          const previous = this.sql.source(key);
          const publicRow = projectedByKey.get(key);
          if (previous?.public_id) affected.add(previous.public_id);
          if (previous?.project_id) sourceProjects.add(previous.project_id);
          if (publicRow) {
            affected.add(publicRow.sessionId);
            sourceProjects.add(publicRow.projectId);
          }
          this.sql.putSource({
            key,
            public_id: publicRow?.sessionId ?? null,
            recent_title_json:
              publicRow?.title === undefined
                ? null
                : JSON.stringify(
                    publicRow.title === null
                      ? null
                      : truncateSessionTitle(publicRow.title),
                  ),
            card_provider: publicRow
              ? (publicRow.provider ?? publicRow.catalogFamily)
              : null,
            project_id: publicRow?.projectId ?? null,
            project_path: publicRow?.projectPath ?? null,
            ordinal: previous?.ordinal ?? ++this.nextOrdinal,
            // 2 is a withheld identity conflict; 1 is ordinary revalidation.
            unstable: conflicts.has(key)
              ? 2
              : Number(
                  Boolean(
                    this.deps.sessionMetadataService &&
                      (!row.nativeStorageScope ||
                        !publicRow ||
                        (row.catalogFamily === "claude" &&
                          publicRow.projectId !== row.projectId) ||
                        (row.catalogFamily === "opencode" &&
                          row.nativeDirectoryProjectId)),
                  ),
                ),
          });
        }
      });
      if (offset + 256 < originals.length)
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Most reads follow a write that changed no project: skip the write
    // transaction, and reuse the project rows it would have left unchanged.
    if (sourceProjects.size)
      this.sql.db.transaction(() => {
        for (const id of sourceProjects) this.sql.refreshProject(id);
      });
    if (full || sourceProjects.size || !this.projectRows)
      this.projectRows = this.sql.sourceProjects();
    const names = new Map(
      this.projectRows.map((row) => [
        row.project_id,
        (this.deps.projectDisplayName ?? getProjectName)(row.project_path),
      ]),
    );
    for (const id of new Set([...this.names.keys(), ...names.keys()]))
      if (this.names.get(id) !== names.get(id))
        for (const sessionId of this.sql.idsForProject(id))
          affected.add(sessionId);
    this.names = names;
    const updates: Array<{
      cards: ReturnType<typeof projectCardMembership>;
      api?: SessionApiIndexRow;
      item?: StoredCollectionItem;
      id: string;
      key: string | null;
      ordinal: number;
      parent: string | null;
      automatic: boolean;
      live: boolean;
      attention: boolean;
    }> = [];
    const metadata = this.deps.sessionMetadataService;
    const cutoff = this.cutoff(now);
    const affectedIds = [...affected];
    let metadataBatch: ReadonlyMap<string, SessionMetadata | undefined> =
      new Map();
    const sourcesById = new Map<
      string,
      ReturnType<SessionCollectionSql["sourcesFor"]>
    >();
    const prefetchSources = async (chunkIds: readonly string[]) => {
      const missingKeys = new Set<string>();
      for (const id of chunkIds) {
        const sources = this.sql
          .sourcesFor(id)
          .sort((a, b) => this.service.compareRowOrder(a.key, b.key));
        sourcesById.set(id, sources);
        const primary = sources[0];
        if (primary && !projectedByKey.has(primary.key))
          missingKeys.add(primary.key);
        if (
          !sources.some((other) => other.project_id !== primary?.project_id)
        ) {
          const selected = sources
            .filter(
              (candidate) =>
                candidate.project_path !== null &&
                !isDetachedProjectPath(JSON.parse(candidate.project_path)),
            )
            .at(-1);
          if (selected && !projectedByKey.has(selected.key))
            missingKeys.add(selected.key);
        }
      }
      if (!missingKeys.size) return;
      const toRead: string[] = [];
      const toProject: Readonly<SessionCatalogRow>[] = [];
      for (const key of missingKeys) {
        const cached = native.get(key);
        if (cached) toProject.push(cached);
        else toRead.push(key);
      }
      if (toRead.length) {
        const fetched = await Promise.all(
          toRead.map((key) => this.service.readRow(key)),
        );
        for (const original of fetched) {
          if (original) toProject.push(original);
        }
      }
      if (!toProject.length) return;
      const projectedChunk = await projectCatalogIdentities(
        toProject,
        metadata,
        this.service.querySignal,
      );
      for (const row of projectedChunk) {
        projectedByKey.set(
          sessionCatalogRowKey({ ...row, sessionId: row.nativeSessionId }),
          row,
        );
      }
    };
    for (const [position, id] of affectedIds.entries()) {
      if (position % 256 === 0) {
        if (position > 0)
          await new Promise<void>((resolve) => setImmediate(resolve));
        this.service.querySignal.throwIfAborted();
        const chunkIds = affectedIds.slice(position, position + 256);
        await prefetchSources(chunkIds);
        metadataBatch = metadata?.getMetadataBatch?.(chunkIds) ?? new Map();
      }
      const stored = metadataBatch.has(id)
        ? metadataBatch.get(id)
        : metadata?.getMetadata(id);
      const sources = sourcesById.get(id) ?? [];
      const source = sources[0];
      const row = source ? projectedByKey.get(source.key) : undefined;
      const control = metadata?.creations?.projectionForSession(id);
      let item: StoredCollectionItem | undefined,
        parent: NativeSessionRef | undefined;
      if (row?.sessionId === id) {
        item = retainedNativeItem(
          row,
          this.deps,
          (projectId, path) =>
            names.get(projectId) ??
            (this.deps.projectDisplayName ?? getProjectName)(path),
          cutoff,
          stored,
        );
        parent = nativeCatalogSessionRef({
          ...row,
          sessionId: row.nativeSessionId,
        });
      }
      let api: SessionApiIndexRow | undefined;
      if (sources.some((other) => other.project_id !== source?.project_id)) {
        api = {
          id,
          project_id: null,
          native_key: null,
          creator: null,
          updated_ms: 0,
          labels_json: null,
        };
      } else {
        // V0 omits detached rows and chooses the last same-project source in
        // catalog order. The browser projection above chooses the first.
        const selected = sources
          .filter(
            (candidate) =>
              candidate.project_path !== null &&
              !isDetachedProjectPath(JSON.parse(candidate.project_path)),
          )
          .at(-1);
        const apiRow =
          selected?.key === source?.key
            ? row
            : selected
              ? projectedByKey.get(selected.key)
              : undefined;
        if (selected && apiRow?.sessionId === id) {
          api = {
            id,
            project_id: stored?.workingProjectId ?? apiRow.projectId,
            native_key: selected.key,
            creator: stored?.createdByUser ?? null,
            updated_ms: apiTimestamp(apiRow.updatedAt),
            labels_json: stored?.labels?.length
              ? JSON.stringify(stored.labels)
              : null,
          };
        }
      }
      if (metadata)
        item = mergeCreationGlobalItems(item ? [item] : [], metadata, {
          ...this.deps,
          controlRows: control ? [control] : [],
          metadataReader: {
            getMetadata: (key) =>
              key === id ? stored : metadata.getMetadata(key),
          },
        })[0];
      if (!source && isYaSessionId(id))
        parent = metadata?.identities.resolveYa(id)?.native ?? undefined;
      if (item)
        item = {
          ...item,
          inboxModelConfig: inboxModelConfig(
            item.provider,
            this.deps.supervisor?.getProcessForSession(id),
            stored,
          ),
        };
      const old = this.sql.get(id);
      updates.push({
        api,
        cards: projectCardMembership(
          sources,
          control,
          stored?.workingProjectId,
        ),
        id,
        item,
        key: source?.key ?? null,
        ordinal: source?.ordinal ?? old?.ordinal ?? ++this.nextControlOrdinal,
        parent: parent ? JSON.stringify(parent) : null,
        automatic: stored?.isArchived == null,
        attention: Boolean(item?.pendingInputType),
        live: Boolean(source && this.deps.supervisor?.getProcessForSession(id)),
      });
    }
    this.service.querySignal.throwIfAborted();
    if (this.disposed) throw new Error("Collection query owner retired");
    // Filter out unchanged live-session updates before opening a write
    // transaction so read-only polls take no write lock and fire no mirror
    // triggers when nothing changed.
    const pendingWrites = full
      ? updates
      : updates.filter(
          (update) =>
            !this.sql.cards.matches(update.id, update.cards) ||
            !this.sql.api.matches(update.api, update.id) ||
            !this.sql.matchesRow(
              update.id,
              update.item,
              update.key,
              update.ordinal,
              update.automatic,
              update.live,
              cutoff,
              update.parent,
              update.attention,
            ),
        );
    // Only this owner reads these TEMP tables. Chunk initial replacement so
    // unrelated API input can run; a failed partial build resets before reuse.
    for (let offset = 0; offset < pendingWrites.length; offset += 256) {
      this.service.querySignal.throwIfAborted();
      this.sql.db.transaction(() => {
        for (const update of pendingWrites.slice(offset, offset + 256)) {
          this.sql.cards.replace(update.id, update.cards);
          if (update.api) this.sql.api.set(update.api);
          else this.sql.api.remove(update.id);
          if (update.item)
            this.sql.put(
              update.item,
              update.key,
              update.ordinal,
              update.automatic,
              update.live,
              cutoff,
              update.parent,
              update.attention,
            );
          else this.sql.remove(update.id);
        }
      });
      if (offset + 256 < pendingWrites.length)
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (full) {
      await this.sql.finishReplacement(this.service.querySignal);
      this.checkpoint?.finishReplacement();
    }
    const expired = await this.sql.expire(cutoff, this.service.querySignal);
    const creatorsChanged = await this.synchronizeCreators();
    const mutated =
      full ||
      changes.removed.length > 0 ||
      originals.length > 0 ||
      sourceProjects.size > 0 ||
      pendingWrites.length > 0 ||
      expired ||
      creatorsChanged;
    this.token = {
      catalogEpoch: changes.catalogEpoch,
      catalogGeneration: changes.catalogGeneration,
    };
    if (this.checkpoint && revision !== undefined)
      this.checkpoint.save(
        {
          format: 7,
          signature: this.checkpointSignature,
          revision,
          token: this.token,
          nextOrdinal: this.nextOrdinal,
          nextControlOrdinal: this.nextControlOrdinal,
          names: [...this.names],
          creatorRevision: this.sql.creators.revision ?? null,
        },
        !this.overflow &&
          overlayRevision === metadata?.collectionState?.().overlayRevision &&
          revision === this.checkpoint.revision() &&
          !this.pendingIds.size &&
          !this.sql.hasDirty() &&
          !metadata?.collectionState?.().pending.size,
        mutated,
      );
  }
  /** A failed creator read withholds lineage and is retried; rows stay usable. */
  private async synchronizeCreators() {
    try {
      const changed = await this.sql.creators.synchronize(
        this.service.querySignal,
      );
      this.creatorsCurrent = true;
      return changed;
    } catch (err) {
      this.service.querySignal.throwIfAborted();
      this.creatorsCurrent = false;
      reportRetainedQueryFallback("lineage_withheld", err);
      return true;
    }
  }
  projectCards(projectId?: string) {
    return this.run("project_cards", async () => {
      // Card membership has no live-process, unread or archive-clock overlay.
      const token = this.token;
      if (
        !token ||
        this.needsRestoreIndexes ||
        this.overflow ||
        this.pendingIds.size ||
        this.service.getVersion() !==
          `${token.catalogEpoch}:${token.catalogGeneration}` ||
        this.sql.hasDirty() ||
        this.sql.hasUnstableSources()
      )
        await this.synchronize(Date.now(), false);
      return this.sql.cards.read(projectId);
    });
  }
  private hydrate(
    row: CollectionStoredRow,
    children:
      | ReadonlyMap<string, ProviderChildSessionSummary[] | undefined>
      | undefined,
    forInbox = false,
    creators?: ReadonlyMap<string, string>,
  ): GlobalSessionItem & { modelConfig?: InboxModelConfig } {
    const item = JSON.parse(row.item) as StoredCollectionItem;
    const modelConfig = item.inboxModelConfig;
    delete item.inboxModelConfig;
    if (row.automatic) item.isArchived = Boolean(row.archived);
    if (row.native_key)
      item.ownership = sessionOwnershipFromProcess(
        this.deps.supervisor?.getProcessForSession(item.id),
        { isExternal: this.deps.externalTracker?.isExternal(item.id) },
      );
    const accepted = children?.get(item.id);
    if (accepted !== undefined)
      item.providerChildren = overlayProviderChildStatuses(
        accepted,
        this.deps.supervisor?.getProcessForSession(item.id),
      );
    const creator = creators?.get(item.id);
    if (creator) item.createdBySessionId = creator;
    return forInbox && modelConfig ? { ...item, modelConfig } : item;
  }
  /** `includeCreators` is the caller's principal decision; rows never store it. */
  private hydrateRows(
    rows: readonly CollectionStoredRow[],
    relationships?: RetainedItemsDeps["providerChildRelationships"],
    forInbox = false,
    includeCreators = false,
  ) {
    const creators = includeCreators
      ? relationships?.createdSessionParents(rows.map((row) => row.id))
      : undefined;
    const children = relationships?.acceptedMany(
      rows.flatMap((row) =>
        row.parent_json
          ? [
              {
                sessionId: row.id,
                native: JSON.parse(row.parent_json) as NativeSessionRef,
              },
            ]
          : [],
      ),
    );
    return rows.map((row) => this.hydrate(row, children, forInbox, creators));
  }
  private async synchronizeSources(includeMetadata = false) {
    const state = await this.service.readState();
    if (
      !this.token ||
      this.overflow ||
      this.needsRestoreIndexes ||
      state.catalogEpoch !== this.token.catalogEpoch ||
      state.catalogGeneration !== this.token.catalogGeneration ||
      this.sql.hasUnstableSources() ||
      (includeMetadata &&
        (this.pendingIds.size ||
          this.sql.hasDirty() ||
          this.deps.sessionMetadataService?.collectionState?.().pending.size))
    ) {
      await this.synchronize(Date.now());
    }
  }
  recentVisits(ids: readonly string[]) {
    return this.run("recent_visits", async () => {
      // Visit metadata is read directly.
      await this.synchronizeSources();
      return {
        sources: this.sql.recentSources(ids),
        catalog: this.catalog(true),
      };
    });
  }
  apiStatus() {
    return this.run("api_status", async () => {
      await this.synchronizeSources();
      return this.catalog(true);
    });
  }
  apiPage(
    query: SessionApiPageQuery,
    owned: () => readonly ApiSession[],
    signal?: AbortSignal,
  ) {
    return this.run("api_page", async () => {
      signal?.throwIfAborted();
      await this.synchronizeSources(true);
      signal?.throwIfAborted();
      const selected = this.sql.api.select(query, owned());
      const native = await Promise.all(
        selected.rows.map((entry) =>
          entry.native_key ? this.service.readRow(entry.native_key) : undefined,
        ),
      );
      return { ...selected, native, catalog: this.catalog(true) };
    });
  }
  private catalog(includeDiscoveredEmpty = false) {
    const state = this.service.getState();
    return catalogWithIdentityConflicts(
      {
        ...state,
        ...this.token,
        complete:
          !!this.token &&
          (this.token.catalogGeneration > 0 ||
            (includeDiscoveredEmpty &&
              state.catalogGeneration === 0 &&
              state.complete)),
      },
      this.sql.hasIdentityConflicts(),
    );
  }
  private pageResult(
    query: CollectionPageQuery,
    relationships?: RetainedItemsDeps["providerChildRelationships"],
    includeCreators = false,
  ) {
    const rows = this.sql.select({ ...query, limit: query.limit + 1 });
    const projects = new Map(this.names);
    for (const row of this.sql.itemProjects()) {
      projects.set(row.project_id, JSON.parse(row.name_json) as string);
    }
    return {
      sessions: this.hydrateRows(
        rows.slice(0, query.limit),
        relationships,
        false,
        includeCreators,
      ),
      hasMore: rows.length > query.limit,
      stats: this.sql.stats(query.accessibleProjectIds),
      projects: [...projects]
        .filter(
          ([id]) =>
            !query.accessibleProjectIds ||
            query.accessibleProjectIds.includes(id),
        )
        .map(([id, name]) => ({ id, name }))
        .sort(compareProjectOptions),
      catalog: this.catalog(),
      nextTransitionAt: this.archiveTransition(query.accessibleProjectIds),
    };
  }
  private deadlineProjects(
    query: Pick<
      CollectionPageQuery,
      "accessibleProjectIds" | "filterProjectId"
    >,
  ) {
    return query.filterProjectId === undefined
      ? query.accessibleProjectIds
      : !query.accessibleProjectIds ||
          query.accessibleProjectIds.includes(query.filterProjectId)
        ? [query.filterProjectId]
        : [];
  }
  private archiveTransition(projects?: readonly string[]) {
    const days = this.deps.sessionAutoArchiveDays;
    if (!days || !Number.isFinite(days) || days <= 0) return undefined;
    const oldest = this.sql.oldestAutomatic(projects);
    // The existing archive cutoff floors (now - days) to UTC midnight and
    // excludes equality. Rolling updatedAt+days would miss that boundary.
    return oldest === undefined
      ? undefined
      : (Math.floor(oldest / 86_400_000) + 1 + days) * 86_400_000;
  }
  page(
    query: CollectionPageQuery,
    relationships?: RetainedItemsDeps["providerChildRelationships"],
    includeCreators = false,
  ) {
    return this.runShared(
      "page",
      JSON.stringify(["page", query, includeCreators]),
      relationships,
      async () => {
        await this.synchronize(Date.now());
        return this.pageResult(query, relationships, includeCreators);
      },
    );
  }
  /** One fresh SQL read boundary; no per-session membership patches or result cache. */
  sidebar(
    limits: SidebarSessionLimits,
    accessibleProjectIds?: readonly string[],
    relationships?: RetainedItemsDeps["providerChildRelationships"],
    includeCreators = false,
  ) {
    const request = JSON.stringify([
      "sidebar",
      limits,
      accessibleProjectIds,
      includeCreators,
    ]);
    return this.runShared("sidebar", request, relationships, async () => {
      const start = performance.now();
      await this.synchronize(Date.now());
      const synchronized = performance.now();
      const selected = new Map<string, CollectionStoredRow>();
      const windows =
        {} as SidebarSessionSnapshot<GlobalSessionItem>["windows"];
      for (const feed of SIDEBAR_SESSION_FEEDS) {
        const found = this.sql.select({
          limit: limits[feed] + 1,
          accessibleProjectIds,
          starredOnly: feed === "starred",
          categorizedOnly: feed === "categorized",
        });
        const rows = found.slice(0, limits[feed]);
        windows[feed] = {
          ids: rows.map((row) => row.id),
          hasMore: found.length > limits[feed],
        };
        for (const row of rows) selected.set(row.id, row);
      }
      const selectedAt = performance.now();
      const snapshot: SidebarSessionSnapshot<GlobalSessionItem> = {
        rows: this.hydrateRows(
          [...selected.values()],
          relationships,
          false,
          includeCreators,
        ),
        windows,
        catalog: this.catalog(),
        nextTransitionAt: this.archiveTransition(accessibleProjectIds),
      };
      return {
        snapshot,
        timings: {
          synchronizeMs: synchronized - start,
          selectMs: selectedAt - synchronized,
          hydrateMs: performance.now() - selectedAt,
        },
      };
    });
  }
  /** Explicit complete read for internal consumers; HTTP pages always pass a limit. */
  all(
    selectParents?: (
      items: readonly GlobalSessionItem[],
    ) => readonly GlobalSessionItem[],
  ) {
    return this.run("all", async () => {
      await this.synchronize(Date.now());
      const result = this.pageResult({
        limit: Number.MAX_SAFE_INTEGER - 1,
        includeArchived: true,
      });
      const selected = new Set(
        selectParents?.(result.sessions).map((item) => item.id) ?? [],
      );
      const enriched = new Map(
        this.hydrateRows(
          this.sql.select({
            sessionIds: [...selected],
            limit: selected.size,
            includeArchived: true,
          }),
          this.deps.providerChildRelationships,
        ).map((item) => [item.id, item]),
      );
      result.sessions = result.sessions.map(
        (item) => enriched.get(item.id) ?? item,
      );
      return result;
    });
  }
  /** Tiers are selected at the returned `now`, never before the caller's own. */
  inbox(options: {
    projectId?: string;
    accessibleProjectIds?: readonly string[];
    queueIds: readonly string[];
    now: number;
    includeHidden?: boolean;
    /** The caller's principal decision; the index itself holds every creator. */
    includeCreators?: boolean;
  }) {
    // Everything that selects or shapes rows, so no two grants, queues or
    // visibility choices can meet in one run.
    const request = JSON.stringify([
      "inbox",
      options.projectId,
      options.accessibleProjectIds,
      options.queueIds,
      Boolean(options.includeHidden),
      Boolean(options.includeCreators),
      Math.floor(options.now / INBOX_CLOCK_BUCKET_MS),
    ]);
    const read = async (now: number) => {
      await this.synchronize(now);
      const query = {
        filterProjectId: options.projectId,
        accessibleProjectIds: options.accessibleProjectIds,
        limit: 20,
      };
      const queue = JSON.stringify(options.queueIds);
      const activeVisibility = options.includeHidden
        ? ""
        : " AND inbox_visibility != 'attention-only'";
      const recentVisibility = options.includeHidden
        ? ""
        : " AND inbox_visibility = 'default'";
      const none = `attention=0 AND active=0 AND id NOT IN (SELECT value FROM json_each(?))${recentVisibility}`;
      const active = new Map<string, CollectionStoredRow>();
      for (const row of [
        ...this.sql.select(
          query,
          `attention=0 AND active=1${activeVisibility}`,
        ),
        ...this.sql.select(
          { ...query, sessionIds: options.queueIds },
          `attention=0${activeVisibility}`,
        ),
      ])
        active.set(row.id, row);
      const activeRows = [...active.values()]
        .sort((a, b) => b.updated_ms - a.updated_ms || a.id.localeCompare(b.id))
        .slice(0, 20);
      const rows = [
        ...this.sql.select(query, "attention=1"),
        ...activeRows,
        ...this.sql.select(query, `${none} AND updated_ms>=?`, [
          queue,
          now - 30 * 60_000,
        ]),
        ...this.sql.select(
          query,
          `${none} AND unread=1 AND updated_ms<? AND updated_ms>=?`,
          [queue, now - 30 * 60_000, now - 8 * 60 * 60_000],
        ),
        ...this.sql.select(
          query,
          `${none} AND unread=1 AND updated_ms<? AND updated_ms>=?`,
          [queue, now - 8 * 60 * 60_000, now - 24 * 60 * 60_000],
        ),
      ];
      // These rows are the route's final tiers: selection already applied its
      // clock, visibility and caps.
      const lineage =
        options.includeCreators && this.creatorsCurrent
          ? resolveInboxLineage(
              rows.map((row) => row.id),
              {
                creatorsOf: (ids) => this.sql.creators.creatorsOf(ids),
                eligible: (ids) => this.sql.eligibleIds(ids, query),
                childTotals: (ids) => this.sql.creators.childTotals(ids, query),
              },
            )
          : undefined;
      const parents = lineage
        ? this.sql.select({
            ...query,
            sessionIds: lineage.ancestorIds,
            limit: lineage.ancestorIds.length,
          })
        : [];
      return {
        sessions: this.hydrateRows(rows, undefined, true),
        parents: this.hydrateRows(parents, undefined, true),
        lineage,
        catalog: this.catalog(),
        nextTransitionAt: (() => {
          const projects = this.deadlineProjects({
            filterProjectId: options.projectId,
            accessibleProjectIds: options.accessibleProjectIds,
          });
          const tier = this.sql.nextTransition(
            now,
            [1_800_000, 28_800_000, 86_400_000],
            projects,
          );
          const archive = this.archiveTransition(projects);
          return tier === undefined
            ? archive
            : archive === undefined
              ? tier
              : Math.min(tier, archive);
        })(),
        now,
      };
    };
    return this.runShared("inbox", request, undefined, read, options.now);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (owners.get(this.service)?.index === this) owners.delete(this.service);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.sql.dispose();
  }
}
