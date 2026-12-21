import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type {
  MediaGalleryPage,
  MediaGalleryQuery,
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
} from "./media-index-extraction.js";

export interface MediaCatalogRow extends GallerySession {
  source?: ProjectedCatalogRow;
  owner?: string;
}

export interface MediaCatalogChanges {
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
  segments(
    row: ProjectedCatalogRow,
    signal: AbortSignal,
  ): Promise<MediaAppendSegment[]>;
  batchesPerPass?: number;
  transient?: ToolResultMediaStore;
}

export interface MediaAppendSegment extends AppendSourceSegment {
  ordinal?: boolean;
}

type CanViewSession = (session: MediaCatalogRow) => boolean;
type ToolPaths = NonNullable<Parameters<typeof extractNativeMedia>[4]>;
type Work = {
  row: ProjectedCatalogRow;
  session: GallerySession;
  version: string;
};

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

  constructor(
    readonly store: MediaIndexStore,
    private readonly deps: MediaIndexDependencies,
  ) {}

  observe(
    process: object,
    session: GallerySession,
    message: unknown,
    localPaths = true,
  ): void {
    if (this.lifetime.signal.aborted) return;
    let tools = this.liveTools.get(process);
    if (!tools) {
      tools = new Map();
      this.liveTools.set(process, tools);
    }
    this.store.writeLive(
      extractLiveMedia(
        message,
        session,
        tools,
        localPaths,
        this.deps.transient,
      ),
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
    if (!row || !metadata) return row;
    return {
      ...row,
      owner: metadata.createdByUser,
      projectId: metadata.workingProjectId ?? row.projectId,
    };
  }

  async list(
    query: MediaGalleryQuery,
    canView: CanViewSession,
    after: MediaIndexPosition | undefined,
    requestSignal: AbortSignal,
  ): Promise<MediaGalleryPage> {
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
    const sessions: GallerySession[] = [];
    const pending: Work[] = [];
    let indexedSessions = 0;
    let totalSessions = 0;
    this.checkpoints ??= this.store.checkpoints();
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
      if (!row || !hasAppendSource(row)) continue;
      totalSessions++;
      const version = JSON.stringify([
        row.sourceVersion,
        session.projectId,
        session.provider,
        row.nativeSessionId,
      ]);
      const checkpoint = this.checkpoints.get(id);
      if (checkpoint?.done && checkpoint.sourceVersion === version)
        indexedSessions++;
      else pending.push({ row, session, version });
    }
    if (pending.length && !this.pass) {
      pending.sort(
        (a, b) =>
          (this.attempted.get(a.session.sessionId) ?? 0) -
            (this.attempted.get(b.session.sessionId) ?? 0) ||
          Date.parse(b.row.updatedAt) - Date.parse(a.row.updatedAt),
      );
      this.pass = runOutsideRequestContext(() => this.catchUp(pending))
        .catch((error: unknown) => this.logFailure(error))
        .finally(() => {
          this.pass = undefined;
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
      indexing: {
        inProgress: pending.length > 0 || this.deps.discovering(),
        indexedSessions,
        totalSessions,
      },
    };
  }

  private async catchUp(pending: Work[]): Promise<void> {
    const signal = this.lifetime.signal;
    // Give each source one batch before reading another window of a long
    // transcript. The persisted checkpoint carries unfinished work to the
    // next demand, and no work reschedules itself after this pass.
    const budget = this.deps.batchesPerPass ?? 24;
    let bytesRead = 0;
    for (
      let i = 0;
      i < budget && i < pending.length && bytesRead < 96 * 1024 * 1024;
      i++
    ) {
      await yieldToEventLoop(undefined, { signal });
      const work = pending[i]!;
      try {
        this.attempted.delete(work.session.sessionId);
        this.attempted.set(work.session.sessionId, ++this.attempt);
        if (this.attempted.size > 4096)
          this.attempted.delete(this.attempted.keys().next().value!);
        const batch = await this.advance(work, signal);
        bytesRead += batch.bytesRead;
        if (!batch.done) pending.push(work);
        else this.attempted.delete(work.session.sessionId);
      } catch (error) {
        this.logFailure(error, work.session.sessionId);
      }
    }
  }

  private async advance({ row, session, version }: Work, signal: AbortSignal) {
    const segments = await this.deps.segments(row, signal);
    const previous = this.checkpoints?.get(session.sessionId);
    const scopeChanged =
      previous &&
      (JSON.parse(previous.sourceVersion) as string[]).slice(1).join("\0") !==
        (JSON.parse(version) as string[]).slice(1).join("\0");
    const [cursor, savedTools] =
      previous && !scopeChanged
        ? (JSON.parse(previous.cursor) as [
            string,
            [string, { path: string; name: string }][],
          ])
        : ([undefined, []] as const);
    const batch = await readAppendSourceBatch(segments, {
      cursor,
      signal,
      budget: {
        bytes: 2 * MAX_MEDIA_RECORD_BYTES,
        recordBytes: MAX_MEDIA_RECORD_BYTES,
        records: 128,
      },
      decode: (value) => value,
    });
    const tools: ToolPaths = new Map(batch.reset ? [] : savedTools);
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
          row.projectPath,
        ),
    );
    signal.throwIfAborted();
    const checkpoint = {
      sourceVersion: version,
      done: batch.done,
      cursor: JSON.stringify([batch.cursor, [...tools]]),
    };
    this.store.writeBatch(
      session.sessionId,
      checkpoint,
      items,
      batch.reset || !!scopeChanged,
    );
    this.checkpoints?.set(session.sessionId, checkpoint);
    return { done: batch.done, bytesRead: batch.bytesRead };
  }

  private logFailure(error: unknown, sessionId?: string): void {
    if (!this.lifetime.signal.aborted)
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

function hasAppendSource(row: ProjectedCatalogRow): boolean {
  return (
    row.location.kind === "file" &&
    ((row.location.path.endsWith(".jsonl") &&
      ["claude", "codex"].includes(row.catalogFamily)) ||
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
}
