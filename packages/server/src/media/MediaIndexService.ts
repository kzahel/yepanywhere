import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  DEFAULT_MEDIA_GALLERY_SETTINGS,
  type MediaGalleryPage,
  type MediaGalleryQuery,
  type MediaGallerySettings,
} from "@yep-anywhere/shared/media-gallery";
import type { ToolResultMediaStore } from "./ToolResultMediaStore.js";
import { getLogger } from "../logging/logger.js";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import type { SessionCatalogToken } from "../services/SessionCatalogService.js";
import type { ProjectedCatalogRow } from "../sessions/catalog-identity.js";
import {
  readAppendSourceBatch,
  type AppendSourceSegment,
} from "../sessions/transcript-append-source.js";
import { TRANSCRIPT_FENCE_MAX_BYTES } from "../sessions/transcript-ingestion.js";
import type {
  GallerySession,
  MediaIndexCheckpoint,
  MediaIndexPosition,
  MediaIndexStore,
} from "./MediaIndexStore.js";
import {
  extractLiveMedia,
  extractNativeMedia,
  MAX_MEDIA_RECORD_BYTES,
  type AntigravityMediaState,
} from "./media-index-extraction.js";

export interface MediaCatalogRow extends GallerySession {
  source?: ProjectedCatalogRow;
  owner?: string;
}

interface MediaCatalogChanges {
  mark: SessionCatalogToken;
  full: boolean;
  rows: readonly (readonly [key: string, row: MediaCatalogRow])[];
  removed: readonly string[];
}

interface MediaIndexDependencies {
  changes(
    since: SessionCatalogToken | undefined,
    signal: AbortSignal,
  ): Promise<MediaCatalogChanges>;
  discovering(): boolean;
  live(): readonly MediaCatalogRow[];
  liveSession?(id: string): MediaCatalogRow | undefined;
  current?(ids: string[]):
    | ReadonlyMap<
        string,
        | {
            workingProjectId?: string;
            createdByUser?: string;
          }
        | undefined
      >
    | undefined;
  /** Files a worktree's sessions under the project that owns it. */
  listedProjectId?(projectId: string): string;
  segments(
    row: ProjectedCatalogRow,
    signal: AbortSignal,
    budget: MediaAppendBudget,
  ): Promise<MediaAppendSegment[] | undefined>;
  getSettings?: () => MediaGallerySettings;
  batchesPerPass?: number;
  maxBytesPerPass?: number;
  maxDurationMsPerPass?: number;
  transient?: ToolResultMediaStore;
}

export interface MediaAppendSegment extends AppendSourceSegment {
  ordinal?: boolean;
}

export interface MediaAppendBudget {
  bytesLeft: number;
  deadline: number;
}

type CanViewSession = (session: MediaCatalogRow) => boolean;
type ToolPaths = NonNullable<Parameters<typeof extractNativeMedia>[4]>;
type Work = {
  row: ProjectedCatalogRow;
  session: GallerySession;
  version: string;
};

const IDLE_INDEXING: MediaGalleryPage["indexing"] = {
  inProgress: false,
  indexedSessions: 0,
  totalSessions: 0,
};
const EMPTY_PAGE: MediaGalleryPage = {
  items: [],
  nextCursor: null,
  indexing: IDLE_INDEXING,
};
const MAX_PROBE_BYTES_PER_BATCH = 2 * TRANSCRIPT_FENCE_MAX_BYTES;

export class MediaIndexService {
  private readonly lifetime = new AbortController();
  private readonly catalog = new Map<string, MediaCatalogRow>();
  private readonly sessions = new Map<string, Map<string, MediaCatalogRow>>();
  private readonly attempted = new Map<string, number>();
  private attempt = 0;
  private readonly liveTools = new WeakMap<object, ToolPaths>();
  private checkpoints?: Map<string, MediaIndexCheckpoint>;
  private mark?: SessionCatalogToken;
  private sync?: Promise<void>;
  private pass?: Promise<void>;
  private backfillAbort?: AbortController;
  private clearing = false;
  private clearInFlight?: Promise<number>;
  private readonly getSettings: () => MediaGallerySettings;

  constructor(
    readonly store: MediaIndexStore,
    private readonly deps: MediaIndexDependencies,
  ) {
    this.getSettings =
      deps.getSettings ?? (() => DEFAULT_MEDIA_GALLERY_SETTINGS);
  }

  applySettings(settings: MediaGallerySettings): void {
    if (!settings.enabled || settings.backfill !== "recent") {
      this.backfillAbort?.abort();
    }
  }

  count(): number {
    return this.store.count();
  }

  clear(): Promise<number> {
    this.clearInFlight ??= this.performClear().finally(() => {
      this.clearInFlight = undefined;
    });
    return this.clearInFlight;
  }

  private async performClear(): Promise<number> {
    this.clearing = true;
    try {
      while (this.pass !== undefined) {
        this.backfillAbort?.abort();
        await this.pass.catch(() => undefined);
      }
      this.checkpoints?.clear();
      this.checkpoints = undefined;
      this.attempted.clear();
      return this.store.clear();
    } finally {
      this.clearing = false;
    }
  }

  observe(process: object, session: GallerySession, message: unknown): void {
    if (this.lifetime.signal.aborted || !this.getSettings().enabled) return;
    let tools = this.liveTools.get(process);
    if (!tools) {
      tools = new Map();
      this.liveTools.set(process, tools);
    }
    this.store.writeLive(
      extractLiveMedia(message, session, tools, this.deps.transient),
    );
  }

  private removeCatalogRow(key: string): void {
    const previous = this.catalog.get(key);
    if (!previous) return;
    this.catalog.delete(key);
    const entries = this.sessions.get(previous.sessionId);
    entries?.delete(key);
    if (!entries?.size) this.sessions.delete(previous.sessionId);
  }

  private synchronize(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    this.sync ??= this.deps
      .changes(this.mark, this.lifetime.signal)
      .then((changes) => {
        this.lifetime.signal.throwIfAborted();
        if (changes.full) {
          this.catalog.clear();
          this.sessions.clear();
        }
        for (const key of changes.removed) this.removeCatalogRow(key);
        for (const [key, row] of changes.rows) {
          this.removeCatalogRow(key);
          this.catalog.set(key, row);
          const entries =
            this.sessions.get(row.sessionId) ??
            new Map<string, MediaCatalogRow>();
          entries.set(key, row);
          this.sessions.set(row.sessionId, entries);
        }
        this.mark = changes.mark;
      })
      .finally(() => {
        this.sync = undefined;
      });
    return this.sync;
  }

  private session(
    id: string,
    live?: MediaCatalogRow,
  ): MediaCatalogRow | undefined {
    const entries = this.sessions.get(id);
    if (!entries?.size) return live;
    // Ambiguous native bindings must not share a public media index.
    if (entries.size !== 1) return undefined;
    const retained = entries.values().next().value;
    return live && retained
      ? { ...retained, ...live, source: retained.source }
      : retained;
  }

  async findSession(sessionId: string): Promise<MediaCatalogRow | undefined> {
    await this.synchronize();
    const live = this.deps.liveSession
      ? this.deps.liveSession(sessionId)
      : this.deps.live().find((row) => row.sessionId === sessionId);
    return this.withMetadata(
      this.session(sessionId, live),
      this.deps.current?.([sessionId])?.get(sessionId),
    );
  }

  private withMetadata(
    row: MediaCatalogRow | undefined,
    metadata: { workingProjectId?: string; createdByUser?: string } | undefined,
  ): MediaCatalogRow | undefined {
    if (!row) return row;
    const projectId = metadata?.workingProjectId ?? row.projectId;
    return {
      ...row,
      ...(metadata && { owner: metadata.createdByUser }),
      projectId: this.deps.listedProjectId?.(projectId) ?? projectId,
    };
  }

  async list(
    query: MediaGalleryQuery,
    canView: CanViewSession,
    after: MediaIndexPosition | undefined,
    requestSignal: AbortSignal,
  ): Promise<MediaGalleryPage> {
    if (!this.getSettings().enabled) return EMPTY_PAGE;
    const signal = AbortSignal.any([requestSignal, this.lifetime.signal]);
    await this.synchronize();
    signal.throwIfAborted();
    const live = new Map(this.deps.live().map((row) => [row.sessionId, row]));
    const ids = query.sessionId
      ? [query.sessionId]
      : new Set([...this.sessions.keys(), ...live.keys()]);
    const idList = [...ids];
    const metadata = new Map<
      string,
      { workingProjectId?: string; createdByUser?: string } | undefined
    >();
    for (let offset = 0; offset < idList.length; offset += 256) {
      signal.throwIfAborted();
      for (const [id, row] of this.deps.current?.(
        idList.slice(offset, offset + 256),
      ) ?? [])
        metadata.set(id, row);
      if (offset + 256 < idList.length)
        await yieldToEventLoop(undefined, { signal });
    }
    const settings = this.getSettings();
    if (!settings.enabled) return EMPTY_PAGE;
    const backfill = settings.backfill === "recent";
    const cutoff = Date.now() - settings.recentDays * 86_400_000;
    const sessions: GallerySession[] = [];
    const pending: Work[] = [];
    let indexedSessions = 0;
    let totalSessions = 0;
    if (backfill) this.checkpoints ??= this.store.checkpoints();
    for (const id of ids) {
      const session = this.withMetadata(
        this.session(id, live.get(id)),
        metadata.get(id),
      );
      if (
        !session ||
        (query.projectId && query.projectId !== session.projectId) ||
        !canView(session)
      )
        continue;
      sessions.push(session);
      const row = session.source;
      if (
        !backfill ||
        !row ||
        !hasAppendSource(row) ||
        sourceTime(row) < cutoff
      )
        continue;
      totalSessions++;
      const version = JSON.stringify([
        row.sourceVersion,
        session.projectId,
        session.provider,
        row.nativeSessionId,
      ]);
      const checkpoint = this.checkpoints?.get(id);
      if (checkpoint?.done && checkpoint.sourceVersion === version)
        indexedSessions++;
      else pending.push({ row, session, version });
    }
    if (pending.length && !this.pass && !this.clearing) {
      pending.sort(
        (a, b) =>
          (this.attempted.get(a.session.sessionId) ?? 0) -
            (this.attempted.get(b.session.sessionId) ?? 0) ||
          sourceTime(b.row) - sourceTime(a.row),
      );
      this.backfillAbort = new AbortController();
      const backfillSignal = AbortSignal.any([
        this.backfillAbort.signal,
        this.lifetime.signal,
      ]);
      this.pass = runOutsideRequestContext(() =>
        this.catchUp(pending, backfillSignal),
      )
        .catch((error: unknown) => this.logFailure(error, backfillSignal))
        .finally(() => {
          this.pass = undefined;
          this.backfillAbort = undefined;
        });
    }

    const limit = query.limit ?? 48;
    const items = this.store.list(query, sessions, after, limit + 1);
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    const last = items.at(-1);
    return {
      items,
      nextCursor: hasMore && last ? encodeMediaCursor(last) : null,
      indexing: backfill
        ? {
            inProgress: pending.length > 0 || this.deps.discovering(),
            indexedSessions,
            totalSessions,
          }
        : IDLE_INDEXING,
    };
  }

  private async catchUp(pending: Work[], signal: AbortSignal): Promise<void> {
    // Give each source one batch before reading another window of a long
    // transcript. The persisted checkpoint carries unfinished work to the
    // next demand, and no work reschedules itself after this pass.
    const batches = this.deps.batchesPerPass ?? 8;
    const maxBytes = this.deps.maxBytesPerPass ?? 8 * 1024 * 1024;
    const budget = {
      deadline: performance.now() + (this.deps.maxDurationMsPerPass ?? 200),
      bytesLeft: maxBytes,
    };
    for (let i = 0; i < batches && i < pending.length; i++) {
      await yieldToEventLoop(undefined, { signal });
      if (
        budget.bytesLeft <= MAX_PROBE_BYTES_PER_BATCH ||
        performance.now() >= budget.deadline
      )
        break;
      const work = pending[i]!;
      const settings = this.getSettings();
      if (!settings.enabled || settings.backfill !== "recent") break;
      if (sourceTime(work.row) < Date.now() - settings.recentDays * 86_400_000)
        continue;
      try {
        this.attempted.delete(work.session.sessionId);
        this.attempted.set(work.session.sessionId, ++this.attempt);
        if (this.attempted.size > 4096)
          this.attempted.delete(this.attempted.keys().next().value!);
        const done = await this.advance(work, signal, budget, maxBytes);
        if (done === undefined) continue;
        if (!done) pending.push(work);
        else this.attempted.delete(work.session.sessionId);
      } catch (error) {
        if (
          performance.now() < budget.deadline &&
          budget.bytesLeft > MAX_PROBE_BYTES_PER_BATCH
        )
          this.logFailure(error, signal, work.session.sessionId);
        // A failed append read may already have consumed some of the byte budget.
        break;
      }
    }
  }

  private async advance(
    { row, session, version }: Work,
    signal: AbortSignal,
    budget: MediaAppendBudget,
    maxBytes: number,
  ): Promise<boolean | undefined> {
    const beforeSegmentReads = budget.bytesLeft;
    const segments = await this.deps.segments(row, signal, budget);
    signal.throwIfAborted();
    const deadlineMs = budget.deadline - performance.now();
    if (
      !segments ||
      deadlineMs <= 0 ||
      budget.bytesLeft <= MAX_PROBE_BYTES_PER_BATCH
    )
      return;
    const previous = this.checkpoints?.get(session.sessionId);
    const scopeChanged =
      previous &&
      (JSON.parse(previous.sourceVersion) as string[]).slice(1).join("\0") !==
        (JSON.parse(version) as string[]).slice(1).join("\0");
    const [cursor, savedTools, savedPlanner] =
      previous && !scopeChanged
        ? (JSON.parse(previous.cursor) as [
            string,
            [string, { path: string; name: string }][],
            AntigravityMediaState["planner"]?,
          ])
        : ([undefined, [], undefined] as const);
    const batch = await readAppendSourceBatch(segments, {
      cursor,
      signal,
      budget: {
        maxReadBytes: budget.bytesLeft,
        deadlineMs,
        recordBytes: Math.min(
          MAX_MEDIA_RECORD_BYTES,
          maxBytes -
            (beforeSegmentReads - budget.bytesLeft) -
            MAX_PROBE_BYTES_PER_BATCH -
            1,
        ),
        records: 128,
      },
      decode: (value) => value,
    });
    signal.throwIfAborted();
    budget.bytesLeft -= batch.bytesRead;
    const tools: ToolPaths = new Map(batch.reset ? [] : savedTools);
    const antigravity: AntigravityMediaState | undefined =
      row.catalogFamily === "antigravity"
        ? {
            conversationId: row.nativeSessionId,
            planner: batch.reset ? undefined : (savedPlanner ?? undefined),
          }
        : undefined;
    const fallbackTime = Date.parse(row.createdAt ?? row.updatedAt) || 0;
    const items = batch.records.flatMap(
      ({ segment, offset, byteLength, entry }) =>
        extractNativeMedia(
          entry,
          session,
          { path: segments[segment]!.path, offset, byteLength },
          fallbackTime,
          tools,
          segments[segment]?.ordinal,
          row.worktreePath ?? row.projectPath,
          antigravity,
        ),
    );
    signal.throwIfAborted();
    const checkpoint = {
      sourceVersion: version,
      done: batch.done,
      cursor: JSON.stringify([batch.cursor, [...tools], antigravity?.planner]),
    };
    this.store.writeBatch(
      session.sessionId,
      checkpoint,
      items,
      batch.reset || !!scopeChanged,
    );
    this.checkpoints?.set(session.sessionId, checkpoint);
    return batch.done;
  }

  private logFailure(
    error: unknown,
    signal: AbortSignal,
    sessionId?: string,
  ): void {
    if (!signal.aborted)
      getLogger().warn(
        { err: error, sessionId },
        "Media gallery catch-up failed",
      );
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    await Promise.allSettled([this.sync, this.pass]);
  }
}

function sourceTime(row: ProjectedCatalogRow): number {
  return Date.parse(row.updatedAt) || Date.parse(row.createdAt ?? "") || 0;
}

function hasAppendSource(row: ProjectedCatalogRow): boolean {
  return (
    row.location.kind === "file" &&
    ((row.location.path.endsWith(".jsonl") &&
      ["claude", "codex", "pi"].includes(row.catalogFamily)) ||
      (row.catalogFamily === "antigravity" &&
        row.location.path.endsWith(".db")) ||
      (row.catalogFamily === "grok" &&
        row.location.path.endsWith("summary.json")))
  );
}

function encodeMediaCursor({ timestampMs, id }: MediaIndexPosition): string {
  return Buffer.from(JSON.stringify([timestampMs, id])).toString("base64url");
}

export function decodeMediaCursor(
  cursor: string,
): MediaIndexPosition | undefined {
  if (cursor.length > 256 || !/^[\w-]+$/.test(cursor)) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const [timestampMs, id] = parsed;
    if (
      Number.isSafeInteger(timestampMs) &&
      typeof id === "string" &&
      /^[a-f\d]{64}$/.test(id)
    )
      return { timestampMs, id };
  } catch {
    return undefined;
  }
  return undefined;
}
