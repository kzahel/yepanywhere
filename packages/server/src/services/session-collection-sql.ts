import { markSynchronizeStart, measureSelect } from "./session-list-phases.js";
import { ProjectCardCounts } from "./project-card-counts.js";
import { SessionApiCollection } from "./session-api-collection.js";
import { SessionCreatorIndex } from "./session-creator-index.js";
import {
  fromUrlProjectId,
  isUrlProjectId,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { isDetachedProjectPath } from "../projects/paths.js";
import { isNamedSidebarSession } from "./sidebar-named-section.js";
import type {
  GlobalSessionItem,
  GlobalSessionStats,
} from "./global-session-types.js";
import type {
  SqliteDatabase,
  SqliteCachedStatement,
  SqliteValue,
} from "../storage/sqlite.js";

export interface CollectionPageQuery {
  /** Drive sparse candidates through primary-key seeks before applying policy/order. */
  sessionIds?: readonly string[];
  filterProjectId?: string;
  searchQuery?: string;
  afterCursor?: string;
  afterSessionId?: string;
  includeArchived?: boolean;
  starredOnly?: boolean;
  categorizedOnly?: boolean;
  accessibleProjectIds?: readonly string[];
  limit: number;
}
export interface CollectionStoredRow {
  id: string;
  item: string;
  archived: number;
  automatic: number;
  updated_ms: number;
  attention: number;
  native_key: string | null;
  ordinal: number;
  parent_json: string | null;
}
export interface CollectionSource {
  recent_title_json: string | null;
  card_provider: import("@yep-anywhere/shared").ProviderName | null;
  key: string;
  public_id: string | null;
  project_id: string | null;
  project_path: string | null;
  ordinal: number;
  unstable: number;
  /** The folder's own project; `project_id` is the one it is listed under. */
  folder_project_id: string | null;
}
let nextOwner = 0;

/** Rebuildable SQL working index. Its tables and statements die with the owner.
 * Only the fixed SQL vocabulary/boolean query shapes are prepared, through
 * the connection's statement cache.
 * Heavy row/search JSON is outside covering page indexes and decoded on-page.
 */
export class SessionCollectionSql {
  readonly cards: ProjectCardCounts;
  readonly api: SessionApiCollection;
  readonly creators: SessionCreatorIndex;
  readonly prefix = `collection_query_${++nextOwner}`;
  constructor(readonly db: SqliteDatabase) {
    const p = this.prefix;
    this.cards = db.transaction(() => {
      db.exec(`CREATE TEMP TABLE ${p}_rows (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_ms REAL NOT NULL,
      archived INTEGER NOT NULL, automatic INTEGER NOT NULL, starred INTEGER NOT NULL,
      categorized INTEGER NOT NULL, unread INTEGER NOT NULL, attention INTEGER NOT NULL,
      active INTEGER NOT NULL, live INTEGER NOT NULL, provider TEXT NOT NULL,
      executor TEXT NOT NULL, ordinal INTEGER NOT NULL, native_key TEXT,
      parent_json TEXT, name_json TEXT NOT NULL, option_visible INTEGER NOT NULL, search_json TEXT NOT NULL, item TEXT NOT NULL,
      inbox_visibility TEXT NOT NULL);
      CREATE TEMP TABLE ${p}_options(project_id TEXT PRIMARY KEY,name_json TEXT NOT NULL);
      CREATE TEMP TABLE ${p}_projects(project_id TEXT PRIMARY KEY,project_path TEXT NOT NULL);
      CREATE TEMP TABLE ${p}_counts (project_id TEXT, provider TEXT, executor TEXT,
        total INTEGER NOT NULL, archived INTEGER NOT NULL, starred INTEGER NOT NULL,
        unread INTEGER NOT NULL, PRIMARY KEY(project_id,provider,executor));
      CREATE TEMP TABLE ${p}_sources (key TEXT PRIMARY KEY,public_id TEXT,
        project_id TEXT,project_path TEXT,ordinal INTEGER NOT NULL,unstable INTEGER NOT NULL,card_provider TEXT,recent_title_json TEXT,folder_project_id TEXT);
      CREATE INDEX ${p}_source_id ON ${p}_sources(public_id,ordinal);
      CREATE INDEX ${p}_source_project ON ${p}_sources(project_id,ordinal DESC);
      CREATE INDEX ${p}_unstable ON ${p}_sources(unstable);
      CREATE TEMP TABLE ${p}_dirty (id TEXT PRIMARY KEY);
      CREATE TEMP TABLE ${p}_api (id TEXT PRIMARY KEY,project_id TEXT,native_key TEXT,creator TEXT,updated_ms REAL NOT NULL,labels_json TEXT);
      CREATE INDEX ${p}_api_time ON ${p}_api(updated_ms DESC,id) WHERE project_id IS NOT NULL;
      CREATE INDEX ${p}_api_project ON ${p}_api(project_id,updated_ms DESC,id) WHERE project_id IS NOT NULL;
      CREATE INDEX ${p}_api_creator ON ${p}_api(creator,updated_ms DESC,id) WHERE project_id IS NOT NULL;
`);
      return new ProjectCardCounts(p, db, (sql) => this.prepare(sql));
    });
    this.api = new SessionApiCollection(`${p}_api`, (sql) => this.prepare(sql));
    this.creators = new SessionCreatorIndex(p, db, (sql) => this.prepare(sql));
  }
  private building = false;
  beginReplacement() {
    this.building = true;
    for (const suffix of ["insert", "delete", "archive"])
      this.db.exec(`DROP TRIGGER IF EXISTS ${this.prefix}_${suffix}`);
    this.creators.beginReplacement();
    for (const [suffix] of ROW_INDEXES)
      this.db.exec(`DROP INDEX IF EXISTS ${this.prefix}_${suffix}`);
    this.reset();
  }
  async finishReplacement(signal: AbortSignal) {
    markSynchronizeStart();
    for (const [suffix, columns] of ROW_INDEXES) {
      signal.throwIfAborted();
      this.db.exec(
        `CREATE INDEX ${this.prefix}_${suffix} ON ${this.prefix}_rows(${columns})`,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    signal.throwIfAborted();
    const p = this.prefix;
    this.db.transaction(() => {
      this.db.exec(`INSERT INTO ${p}_counts SELECT project_id,provider,executor,
        SUM(1-archived),SUM(archived),SUM(starred),SUM(unread*(1-archived))
        FROM ${p}_rows GROUP BY project_id,provider,executor;
        INSERT INTO ${p}_options SELECT project_id,name_json FROM
        (SELECT project_id,name_json,MAX(ordinal) FROM ${p}_rows WHERE option_visible=1 GROUP BY project_id);
      CREATE TEMP TRIGGER ${p}_insert AFTER INSERT ON ${p}_rows BEGIN
        INSERT OR REPLACE INTO ${p}_options SELECT project_id,name_json FROM ${p}_rows
          WHERE project_id=NEW.project_id AND option_visible=1 ORDER BY ordinal DESC LIMIT 1;
        INSERT INTO ${p}_counts VALUES (NEW.project_id,NEW.provider,NEW.executor,
          1-NEW.archived,NEW.archived,NEW.starred,NEW.unread*(1-NEW.archived))
        ON CONFLICT(project_id,provider,executor) DO UPDATE SET
          total=total+excluded.total,archived=archived+excluded.archived,
          starred=starred+excluded.starred,unread=unread+excluded.unread;
      END;
      CREATE TEMP TRIGGER ${p}_archive AFTER UPDATE OF archived ON ${p}_rows BEGIN
        UPDATE ${p}_counts SET total=total+OLD.archived-NEW.archived,
          archived=archived+NEW.archived-OLD.archived,
          unread=unread+OLD.unread*(OLD.archived-NEW.archived)
          WHERE project_id=OLD.project_id AND provider=OLD.provider AND executor=OLD.executor;
      END;
      CREATE TEMP TRIGGER ${p}_delete AFTER DELETE ON ${p}_rows BEGIN
        DELETE FROM ${p}_options WHERE project_id=OLD.project_id;
        INSERT INTO ${p}_options SELECT project_id,name_json FROM ${p}_rows
          WHERE project_id=OLD.project_id AND option_visible=1 ORDER BY ordinal DESC LIMIT 1;
        UPDATE ${p}_counts SET total=total-(1-OLD.archived),archived=archived-OLD.archived,
          starred=starred-OLD.starred,unread=unread-OLD.unread*(1-OLD.archived)
          WHERE project_id=OLD.project_id AND provider=OLD.provider AND executor=OLD.executor;
        DELETE FROM ${p}_counts WHERE total=0 AND archived=0 AND starred=0 AND unread=0;
      END;
`);
      this.creators.finishReplacement();
    });
    this.building = false;
  }
  private prepare(sql: string): SqliteCachedStatement {
    return this.db.cached(sql);
  }
  source(key: string) {
    return this.prepare(
      `SELECT public_id,project_id,ordinal FROM ${this.prefix}_sources WHERE key=?`,
    ).get<Pick<CollectionSource, "public_id" | "project_id" | "ordinal">>(key);
  }
  sourcesFor(id: string) {
    return this.prepare(
      `SELECT key,project_id,project_path,card_provider,ordinal,folder_project_id FROM ${this.prefix}_sources WHERE public_id=? ORDER BY ordinal`,
    ).all<
      Pick<
        CollectionSource,
        | "key"
        | "project_id"
        | "project_path"
        | "card_provider"
        | "ordinal"
        | "folder_project_id"
      >
    >(id);
  }
  /** Leaves out an id that names transcripts of more than one folder. */
  recentSources(ids: readonly string[]) {
    if (!ids.length) return [];
    return this.prepare(
      `SELECT public_id,project_id,project_path,card_provider,recent_title_json FROM ${this.prefix}_sources AS source WHERE public_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM ${this.prefix}_sources AS other WHERE other.public_id=source.public_id AND other.folder_project_id IS NOT source.folder_project_id)`,
    )
      .all<{
        public_id: string;
        project_id: UrlProjectId;
        project_path: string;
        card_provider: NonNullable<CollectionSource["card_provider"]>;
        recent_title_json: string | null;
      }>(JSON.stringify(ids))
      .map((row) => ({
        sessionId: row.public_id,
        projectId: row.project_id,
        projectPath: JSON.parse(row.project_path) as string,
        provider: row.card_provider,
        ...(row.recent_title_json === null
          ? {}
          : { title: JSON.parse(row.recent_title_json) as string | null }),
      }));
  }
  sourceProjects() {
    return this.prepare(
      `SELECT project_id,project_path FROM ${this.prefix}_projects`,
    )
      .all<{ project_id: string; project_path: string }>()
      .map((row) => ({
        ...row,
        project_path: JSON.parse(row.project_path) as string,
      }));
  }
  hasUnstableSources() {
    return Boolean(
      this.prepare(
        `SELECT 1 FROM ${this.prefix}_sources WHERE unstable>0 LIMIT 1`,
      ).get(),
    );
  }
  hasIdentityConflicts() {
    return !!this.prepare(
      `SELECT 1 FROM ${this.prefix}_sources WHERE unstable=2 LIMIT 1`,
    ).get();
  }
  unstableSources() {
    return this.prepare(
      `SELECT key,unstable FROM ${this.prefix}_sources WHERE unstable>0`,
    ).all<{ key: string; unstable: number }>();
  }
  putSource(row: CollectionSource) {
    this.prepare(
      `INSERT INTO ${this.prefix}_sources VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET public_id=excluded.public_id,project_id=excluded.project_id,project_path=excluded.project_path,unstable=excluded.unstable,card_provider=excluded.card_provider,recent_title_json=excluded.recent_title_json,folder_project_id=excluded.folder_project_id`,
    ).run(
      row.key,
      row.public_id,
      row.project_id,
      row.project_path === null ? null : JSON.stringify(row.project_path),
      row.ordinal,
      row.unstable,
      row.card_provider,
      row.recent_title_json,
      row.folder_project_id,
    );
  }
  refreshProject(id: string) {
    this.prepare(`DELETE FROM ${this.prefix}_projects WHERE project_id=?`).run(
      id,
    );
    this.prepare(
      `INSERT INTO ${this.prefix}_projects SELECT project_id,project_path FROM ${this.prefix}_sources WHERE project_id=? ORDER BY ordinal DESC LIMIT 1`,
    ).run(id);
  }
  removeSource(key: string) {
    this.prepare(`DELETE FROM ${this.prefix}_sources WHERE key=?`).run(key);
  }
  markDirty(id: string) {
    this.prepare(`INSERT OR IGNORE INTO ${this.prefix}_dirty VALUES(?)`).run(
      id,
    );
  }
  hasDirty() {
    return !!this.prepare(`SELECT id FROM ${this.prefix}_dirty LIMIT 1`).get();
  }
  dirty() {
    const ids = this.prepare(`SELECT id FROM ${this.prefix}_dirty`).all<{
      id: string;
    }>();
    // Most reads find nothing queued, and even an empty DELETE is a write
    // transaction on the temp store, journal and all.
    if (ids.length) this.prepare(`DELETE FROM ${this.prefix}_dirty`).run();
    return ids.map((row) => row.id);
  }
  liveIds() {
    return this.prepare(`SELECT id FROM ${this.prefix}_rows WHERE live=1`)
      .all<{ id: string }>()
      .map((r) => r.id);
  }
  sourceKeysOf(projectId: string) {
    return this.prepare(
      `SELECT key FROM ${this.prefix}_sources WHERE project_id=?`,
    )
      .all<{ key: string }>(projectId)
      .map(({ key }) => key);
  }
  /** Includes a deleted creation, which only the card facts still name. */
  idsForProject(id: string) {
    return this.prepare(
      `SELECT id FROM ${this.prefix}_rows WHERE project_id=? UNION SELECT public_id AS id FROM ${this.prefix}_sources WHERE project_id=? AND public_id IS NOT NULL UNION SELECT session_id AS id FROM ${this.prefix}_cards WHERE project_id=?`,
    )
      .all<{ id: string }>(id, id, id)
      .map((r) => r.id);
  }
  get(id: string) {
    return this.prepare(
      `SELECT id,item,archived,automatic,updated_ms,attention,native_key,ordinal,parent_json FROM ${this.prefix}_rows WHERE id=?`,
    ).get<CollectionStoredRow>(id);
  }
  remove(id: string) {
    this.prepare(`DELETE FROM ${this.prefix}_rows WHERE id=?`).run(id);
  }
  matchesRow(
    id: string,
    item: GlobalSessionItem | undefined,
    nativeKey: string | null,
    ordinal: number,
    automatic: boolean,
    live: boolean,
    cutoff?: number,
    parentJson: string | null = null,
    attention?: boolean,
  ): boolean {
    if (this.building) return false;
    const stored = this.prepare(
      `SELECT item,archived,automatic,attention,live,native_key,ordinal,parent_json FROM ${this.prefix}_rows WHERE id=?`,
    ).get<{
      item: string;
      archived: number;
      automatic: number;
      attention: number;
      live: number;
      native_key: string | null;
      ordinal: number;
      parent_json: string | null;
    }>(id);
    if (!item) return !stored;
    if (!stored) return false;
    const ms = Date.parse(item.updatedAt);
    const archived = automatic
      ? cutoff !== undefined && Number.isFinite(ms) && ms < cutoff
      : Boolean(item.isArchived);
    return (
      stored.archived === Number(archived) &&
      stored.automatic === Number(automatic) &&
      stored.attention ===
        Number(attention ?? Boolean(item.pendingInputType)) &&
      stored.live === Number(live) &&
      stored.native_key === nativeKey &&
      stored.ordinal === ordinal &&
      stored.parent_json === parentJson &&
      stored.item === JSON.stringify(item)
    );
  }
  put(
    item: GlobalSessionItem,
    nativeKey: string | null,
    ordinal: number,
    automatic: boolean,
    live: boolean,
    cutoff?: number,
    parentJson: string | null = null,
    attention?: boolean,
  ) {
    const ms = Date.parse(item.updatedAt);
    const archived = automatic
      ? cutoff !== undefined && Number.isFinite(ms) && ms < cutoff
      : Boolean(item.isArchived);
    const flags = {
      archived: Number(archived),
      automatic: Number(automatic),
      attention: Number(attention ?? Boolean(item.pendingInputType)),
      live: Number(live),
    };
    const json = JSON.stringify(item);
    // Callers write only rows `matchesRow` reported as changed.
    if (!this.building) this.remove(item.id);
    this.prepare(
      `INSERT INTO ${this.prefix}_rows VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      item.id,
      item.projectId,
      Number.isFinite(ms) ? ms : 0,
      flags.archived,
      flags.automatic,
      Number(Boolean(item.isStarred)),
      Number(isNamedSidebarSession(item)),
      Number(Boolean(item.hasUnread)),
      flags.attention,
      Number(item.activity === "in-turn"),
      flags.live,
      JSON.stringify(item.provider),
      JSON.stringify(item.executor ?? "local"),
      ordinal,
      nativeKey,
      parentJson,
      JSON.stringify(item.projectName),
      Number(
        !item.creation ||
          (isUrlProjectId(item.projectId) &&
            !isDetachedProjectPath(fromUrlProjectId(item.projectId))),
      ),
      JSON.stringify(
        [
          item.title,
          item.customTitle,
          item.projectName,
          item.initialPrompt,
        ].map((s) => (typeof s === "string" ? s.toLowerCase() : null)),
      ),
      json,
      item.inboxVisibility ?? "default",
    );
  }
  /** Time changes only rows crossing an archive boundary, never a timer per row. */
  async expire(
    cutoff: number | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    let changed = false;
    for (const archived of [0, 1]) {
      const op = archived ? " >=" : " <";
      for (;;) {
        signal.throwIfAborted();
        const rows = this.prepare(
          `SELECT id FROM ${this.prefix}_rows WHERE automatic=1 AND archived=? ${cutoff === undefined ? (archived ? "" : "AND 0") : `AND updated_ms ${op} ?`} LIMIT 256`,
        ).all<{ id: string }>(
          archived,
          ...(cutoff === undefined ? [] : [cutoff]),
        );
        if (!rows.length) break;
        changed = true;
        // Hydration overlays the flag. Heavy response/search JSON never moves.
        this.db.transaction(() =>
          this.prepare(
            `UPDATE ${this.prefix}_rows SET archived=? WHERE id IN (SELECT value FROM json_each(?))`,
          ).run(1 - archived, JSON.stringify(rows.map((row) => row.id))),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return changed;
  }
  stats(accessible?: readonly string[]): GlobalSessionStats {
    // Grouped in SQL: the table holds a row per project, and every list read
    // asks for these totals.
    const rows = this.prepare(
      `SELECT provider,executor,SUM(total) AS total,SUM(archived) AS archived,SUM(starred) AS starred,SUM(unread) AS unread FROM ${this.prefix}_counts ${accessible ? "WHERE project_id IN (SELECT value FROM json_each(?))" : ""} GROUP BY provider,executor`,
    ).all<{
      provider: string;
      executor: string;
      total: number;
      archived: number;
      starred: number;
      unread: number;
    }>(...(accessible ? [JSON.stringify(accessible)] : []));
    const stats: GlobalSessionStats = {
      totalCount: 0,
      unreadCount: 0,
      starredCount: 0,
      archivedCount: 0,
      providerCounts: {},
      executorCounts: {},
    };
    for (const row of rows) {
      stats.totalCount += row.total;
      stats.unreadCount += row.unread;
      stats.archivedCount += row.archived;
      stats.starredCount += row.starred;
      if (row.total) {
        const provider = JSON.parse(
          row.provider,
        ) as GlobalSessionItem["provider"];
        const executor = JSON.parse(row.executor) as string;
        stats.providerCounts[provider] =
          (stats.providerCounts[provider] ?? 0) + row.total;
        stats.executorCounts[executor] =
          (stats.executorCounts[executor] ?? 0) + row.total;
      }
    }
    return stats;
  }
  /** Indexed next clock boundary, including rows outside the visible tiers.
   * Granted projects seek their own index ranges, never scan other projects.
   */
  nextTransition(
    now: number,
    windows: readonly number[],
    projects?: readonly string[],
  ) {
    let next: number | undefined;
    const scopes = projects ?? [undefined];
    for (const window of windows)
      for (const project of scopes) {
        const scoped = project !== undefined;
        const row = this.prepare(
          `SELECT updated_ms FROM ${this.prefix}_rows INDEXED BY ${this.prefix}_${scoped ? "project" : "time"} WHERE ${scoped ? "project_id=? AND " : ""}archived=0 AND updated_ms>=? ORDER BY updated_ms ASC LIMIT 1`,
        ).get<{ updated_ms: number }>(
          ...(scoped ? [project] : []),
          now - window,
        );
        if (row) next = Math.min(next ?? Infinity, row.updated_ms + window + 1);
      }
    return next;
  }
  oldestAutomatic(projects?: readonly string[]) {
    let oldest: number | undefined;
    for (const project of projects ?? [undefined]) {
      const scoped = project !== undefined;
      const row = this.prepare(
        `SELECT updated_ms FROM ${this.prefix}_rows INDEXED BY ${this.prefix}_${scoped ? "project_expiry" : "expiry"} WHERE ${scoped ? "project_id=? AND " : ""}automatic=1 AND archived=0 ORDER BY updated_ms ASC LIMIT 1`,
      ).get<{ updated_ms: number }>(...(scoped ? [project] : []));
      if (row) oldest = Math.min(oldest ?? Infinity, row.updated_ms);
    }
    return oldest;
  }
  /** The given ids that are unarchived and in scope; primary-key seeks, no row JSON. */
  eligibleIds(
    ids: readonly string[],
    scope: Pick<
      CollectionPageQuery,
      "accessibleProjectIds" | "filterProjectId"
    >,
  ): Set<string> {
    const { accessibleProjectIds, filterProjectId } = scope;
    return new Set(
      this.prepare(
        `SELECT id FROM (SELECT DISTINCT value AS selected_id FROM json_each(?)) AS selected CROSS JOIN ${this.prefix}_rows ON id=selected_id WHERE archived=0${filterProjectId === undefined ? "" : " AND project_id=?"}${accessibleProjectIds ? " AND project_id IN (SELECT value FROM json_each(?))" : ""}`,
      )
        .all<{ id: string }>(
          JSON.stringify(ids),
          ...(filterProjectId === undefined ? [] : [filterProjectId]),
          ...(accessibleProjectIds
            ? [JSON.stringify(accessibleProjectIds)]
            : []),
        )
        .map((row) => row.id),
    );
  }
  itemProjects() {
    return this.prepare(
      `SELECT project_id,name_json FROM ${this.prefix}_options`,
    ).all<{ project_id: string; name_json: string }>();
  }
  /** Only keys from the boundary timestamp expand; cold JSON hydration stays paged.
   * Sorting tie ids in JS preserves localeCompare on both portable backends.
   */
  select(
    query: CollectionPageQuery,
    extra = "",
    extraArgs: SqliteValue[] = [],
  ): CollectionStoredRow[] {
    return measureSelect(() => this.selectRows(query, extra, extraArgs));
  }
  private selectRows(
    query: CollectionPageQuery,
    extra: string,
    extraArgs: SqliteValue[],
  ): CollectionStoredRow[] {
    if (query.sessionIds?.length === 0) return [];
    if (
      query.afterCursor?.startsWith("[") &&
      query.afterSessionId === undefined
    ) {
      let value: unknown;
      try {
        value = JSON.parse(query.afterCursor);
      } catch {
        /* Invalid cursors preserve the empty-page behavior. */
      }
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === "string" &&
        Number.isFinite(Date.parse(value[0])) &&
        typeof value[1] === "string"
      ) {
        const tied = this.selectRows(
          { ...query, afterCursor: undefined, afterSessionId: value[1] },
          `${extra ? `(${extra}) AND ` : ""}updated_ms=?`,
          [...extraArgs, Date.parse(value[0])],
        );
        if (tied.length < query.limit)
          tied.push(
            ...this.selectRows(
              {
                ...query,
                afterCursor: value[0],
                afterSessionId: undefined,
                limit: query.limit - tied.length,
              },
              extra,
              extraArgs,
            ),
          );
        return tied;
      }
    }
    const where: string[] = ["1"];
    const args: SqliteValue[] =
      query.sessionIds === undefined ? [] : [JSON.stringify(query.sessionIds)];
    const from =
      query.sessionIds === undefined
        ? `${this.prefix}_rows`
        : `(SELECT DISTINCT value AS selected_id FROM json_each(?)) AS selected CROSS JOIN ${this.prefix}_rows ON id=selected_id`;
    if (!query.includeArchived) where.push("archived=0");
    if (query.starredOnly) where.push("starred=1");
    if (query.categorizedOnly) where.push("categorized=1");
    if (query.filterProjectId !== undefined) {
      where.push("project_id=?");
      args.push(query.filterProjectId);
    }
    if (query.accessibleProjectIds) {
      where.push("project_id IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(query.accessibleProjectIds));
    }
    if (query.afterCursor) {
      where.push("updated_ms < ?");
      args.push(
        Number.isFinite(Date.parse(query.afterCursor))
          ? Date.parse(query.afterCursor)
          : -1e300,
      );
    }
    if (query.searchQuery) {
      where.push(
        "EXISTS(SELECT 1 FROM json_each(search_json) WHERE instr(value,json_extract(?,'$'))>0)",
      );
      args.push(JSON.stringify(query.searchQuery));
    }
    if (extra) {
      where.push(extra);
      args.push(...extraArgs);
    }
    const condition = where.join(" AND ");
    const keys = this.prepare(
      `SELECT id,updated_ms FROM ${from} WHERE ${condition} ORDER BY updated_ms DESC,id LIMIT ?`,
    ).all<{ id: string; updated_ms: number }>(...args, query.limit);
    if (!keys.length) return [];
    const boundary = keys.at(-1)!.updated_ms;
    const ties = this.prepare(
      `SELECT id,updated_ms FROM ${from} WHERE ${condition} AND updated_ms=?`,
    ).all<{ id: string; updated_ms: number }>(...args, boundary);
    const selected = [...keys.filter((r) => r.updated_ms !== boundary), ...ties]
      .sort((a, b) => b.updated_ms - a.updated_ms || a.id.localeCompare(b.id))
      .filter(
        (row) =>
          query.afterSessionId === undefined ||
          row.id.localeCompare(query.afterSessionId) > 0,
      )
      .slice(0, query.limit);
    const rows = new Map<string, CollectionStoredRow>();
    // Complete internal reads keep bounded batches; public pages hydrate only
    // selected keys, never the unselected timestamp-boundary group.
    for (let offset = 0; offset < selected.length; offset += 256) {
      const batch = this.prepare(
        `SELECT id,item,archived,automatic,updated_ms,attention,native_key,ordinal,parent_json FROM ${this.prefix}_rows WHERE id IN (SELECT value FROM json_each(?))`,
      ).all<CollectionStoredRow>(
        JSON.stringify(
          selected.slice(offset, offset + 256).map((row) => row.id),
        ),
      );
      for (const row of batch) rows.set(row.id, row);
    }
    return selected.map(({ id }) => rows.get(id)!);
  }
  reset() {
    for (const table of [
      "rows",
      "sources",
      "dirty",
      "projects",
      "options",
      "cards",
      "counts",
      "api",
    ])
      this.prepare(`DELETE FROM ${this.prefix}_${table}`).run();
  }
  dispose() {
    for (const suffix of [
      "rows",
      "sources",
      "cards",
      "card_totals",
      "counts",
      "dirty",
      "projects",
      "options",
      "api",
      "creators",
      "child_counts",
      "child_totals",
    ])
      this.db.exec(`DROP TABLE IF EXISTS ${this.prefix}_${suffix}`);
  }
}

const ROW_INDEXES = [
  ["time", "archived, updated_ms DESC, id"],
  ["all_time", "updated_ms DESC, id"],
  ["project", "project_id, archived, updated_ms DESC, id"],
  ["starred", "starred, archived, updated_ms DESC, id"],
  ["category", "categorized, archived, updated_ms DESC, id"],
  ["attention", "archived, attention, updated_ms DESC, id"],
  ["active", "archived, active, updated_ms DESC, id"],
  ["unread", "archived, unread, updated_ms DESC, id"],
  ["expiry", "automatic, archived, updated_ms"],
  ["project_expiry", "project_id, automatic, archived, updated_ms"],
  ["live", "live, id"],
  ["item_options", "project_id, ordinal DESC"],
] as const;
