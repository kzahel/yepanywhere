import type {
  MediaGalleryItem,
  MediaGalleryQuery,
} from "@yep-anywhere/shared/media-gallery";
import type { SqliteDatabase, SqliteValue } from "../storage/sqlite.js";

export interface MediaSourceLocator {
  path: string;
  offset: number;
  byteLength: number;
  inline?: { toolCallId?: string; index: number; contentHash: string };
}

export interface MediaIndexItem extends MediaGalleryItem {
  sourceLocator?: MediaSourceLocator;
  dedupKey: string;
}

export interface GallerySession {
  sessionId: string;
  projectId: string;
  provider: MediaGalleryItem["provider"];
  sessionTitle?: string;
  projectName?: string;
}

export interface MediaIndexCheckpoint {
  sourceVersion: string;
  cursor: string;
  done: boolean;
}

export interface MediaIndexPosition {
  timestampMs: number;
  id: string;
}

type ItemRow = Omit<MediaIndexItem, "sourceLocator"> & {
  sourceLocator?: string;
};

const ITEM_FIELDS = `
 id, session_id AS sessionId, project_id AS projectId, provider,
 timestamp_ms AS timestampMs, media_kind AS mediaKind, source_kind AS sourceKind,
 role, label, mime_type AS mimeType, width, height, byte_length AS byteLength,
 file_path AS filePath, media_id AS mediaId, source_locator AS sourceLocator,
 message_id AS messageId, dedup_key AS dedupKey`;

export class MediaIndexStore {
  constructor(private readonly database: SqliteDatabase) {}

  checkpoints(): Map<string, MediaIndexCheckpoint> {
    const rows = this.database
      .cached(
        "SELECT session_id AS sessionId, source_version AS sourceVersion, cursor FROM media_index_checkpoints",
      )
      .all<{ sessionId: string; sourceVersion: string; cursor: string }>();
    return new Map(
      rows.map((row) => {
        const [cursor, done] = JSON.parse(row.cursor) as [string, boolean];
        return [
          row.sessionId,
          { sourceVersion: row.sourceVersion, cursor, done },
        ];
      }),
    );
  }

  writeBatch(
    sessionId: string,
    checkpoint: MediaIndexCheckpoint,
    items: readonly MediaIndexItem[],
    reset: boolean,
  ): void {
    this.database.transaction(() => {
      if (reset)
        this.database
          .cached(
            "DELETE FROM media_index_items WHERE session_id = ? AND source_locator IS NOT NULL",
          )
          .run(sessionId);
      this.upsert(items);
      this.database
        .cached(`
        INSERT INTO media_index_checkpoints(session_id, source_version, cursor, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET source_version = excluded.source_version,
          cursor = excluded.cursor, updated_at = excluded.updated_at
      `)
        .run(
          sessionId,
          checkpoint.sourceVersion,
          JSON.stringify([checkpoint.cursor, checkpoint.done]),
          Date.now(),
        );
    });
  }

  writeLive(items: readonly MediaIndexItem[]): void {
    if (items.length) this.database.transaction(() => this.upsert(items));
  }

  count(): number {
    const row = this.database
      .cached("SELECT COUNT(*) AS count FROM media_index_items")
      .get<{ count: number }>();
    return row?.count ?? 0;
  }

  clear(): number {
    return this.database.transaction(() => {
      const deleted = this.database
        .cached("DELETE FROM media_index_items")
        .run();
      this.database.cached("DELETE FROM media_index_checkpoints").run();
      return Number(deleted.changes ?? 0);
    });
  }

  private upsert(items: readonly MediaIndexItem[]): void {
    const insert = this.database.cached(`
      INSERT INTO media_index_items (
        id, session_id, project_id, provider, timestamp_ms, media_kind,
        source_kind, role, label, mime_type, width, height, byte_length,
        file_path, media_id, source_locator, message_id, dedup_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id,
        timestamp_ms = CASE WHEN excluded.source_locator IS NOT NULL
          THEN excluded.timestamp_ms ELSE media_index_items.timestamp_ms END,
        width = coalesce(excluded.width, media_index_items.width),
        height = coalesce(excluded.height, media_index_items.height),
        byte_length = coalesce(excluded.byte_length, media_index_items.byte_length),
        file_path = coalesce(excluded.file_path, media_index_items.file_path),
        media_id = coalesce(excluded.media_id, media_index_items.media_id),
        source_locator = coalesce(excluded.source_locator, media_index_items.source_locator),
        dedup_key = CASE WHEN excluded.source_locator IS NOT NULL
          THEN excluded.dedup_key ELSE media_index_items.dedup_key END
    `);
    for (const item of items)
      insert.run(
        item.id,
        item.sessionId,
        item.projectId,
        item.provider,
        item.timestampMs,
        item.mediaKind,
        item.sourceKind,
        item.role,
        item.label,
        item.mimeType,
        item.width ?? null,
        item.height ?? null,
        item.byteLength ?? null,
        item.filePath ?? null,
        item.mediaId ?? null,
        item.sourceLocator ? JSON.stringify(item.sourceLocator) : null,
        item.messageId,
        item.dedupKey,
      );
  }

  get(id: string): MediaIndexItem | undefined {
    const row = this.database
      .cached(`SELECT ${ITEM_FIELDS} FROM media_index_items WHERE id = ?`)
      .get<ItemRow>(id);
    if (!row) return undefined;
    return {
      ...publicItem(row),
      dedupKey: row.dedupKey,
      sourceLocator: row.sourceLocator
        ? JSON.parse(row.sourceLocator)
        : undefined,
    };
  }

  list(
    query: MediaGalleryQuery,
    sessions: readonly GallerySession[],
    after: MediaIndexPosition | undefined,
    limit: number,
  ): MediaGalleryItem[] {
    if (!sessions.length) return [];
    const where: string[] = [];
    const args: SqliteValue[] = [
      JSON.stringify(
        sessions.map((session) => [
          session.sessionId,
          session.projectId,
          session.provider,
          session.sessionTitle ?? null,
          session.projectName ?? null,
        ]),
      ),
    ];
    for (const [column, value] of [
      ["project_id", query.projectId],
      ["session_id", query.sessionId],
      [
        "source_kind",
        query.sourceKind === "all" ? undefined : query.sourceKind,
      ],
      ["media_kind", query.mediaKind === "all" ? undefined : query.mediaKind],
    ]) {
      if (value) {
        where.push(`m.${column} = ?`);
        args.push(value);
      }
    }
    if (query.search) {
      where.push(`(instr(lower(m.label), ?) OR instr(lower(m.file_path), ?)
        OR instr(lower(s.value ->> 3), ?))`);
      const search = query.search.toLowerCase();
      args.push(search, search, search);
    }
    const filters = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const order = "timestamp_ms DESC, id ASC";
    const cursor = after
      ? "timestamp_ms <= ? AND (timestamp_ms < ? OR id > ?)"
      : "";
    if (after) args.push(after.timestampMs, after.timestampMs, after.id);
    args.push(limit);
    const selection = `
      SELECT m.*, s.value ->> 3 AS sessionTitle, s.value ->> 4 AS projectName
      FROM media_index_items m
      JOIN json_each(?) s ON m.session_id = s.value ->> 0
        AND m.project_id = s.value ->> 1 AND m.provider = s.value ->> 2
      ${filters}
    `;
    const rows = this.database
      .cached(`
      WITH matching AS (${selection})
      ${
        query.dedup
          ? `, ranked AS (
        SELECT *, row_number() OVER (PARTITION BY dedup_key ORDER BY timestamp_ms DESC, id ASC) AS rank
        FROM matching
      )`
          : ""
      }
      SELECT ${ITEM_FIELDS}, sessionTitle, projectName
      FROM ${query.dedup ? "ranked WHERE rank = 1" : "matching"}
      ${cursor ? `${query.dedup ? "AND" : "WHERE"} ${cursor}` : ""}
      ORDER BY ${order} LIMIT ?
    `)
      .all<ItemRow>(...args);
    return rows.map(publicItem);
  }
}

function publicItem(row: ItemRow): MediaGalleryItem {
  const { sourceLocator: _locator, dedupKey: _dedup, ...item } = row;
  for (const key of [
    "width",
    "height",
    "byteLength",
    "filePath",
    "mediaId",
    "sessionTitle",
    "projectName",
  ] as const)
    if (item[key] === null) delete item[key];
  return item;
}
