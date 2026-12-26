import { realpath } from "node:fs/promises";
import { getProjectIdentityKey, isAbsolutePath } from "../projects/paths.js";
import {
  getProviderSqliteWorker,
  type ProviderSqliteBatchQueryResult,
  type ProviderSqliteBatchStep,
  type ProviderSqliteWorkerHost,
} from "../storage/provider-sqlite-worker-host.js";
import type {
  OpenCodeMessage,
  OpenCodeSessionEntry,
  OpenCodeStoredPart,
} from "@yep-anywhere/shared";

/**
 * Direct reader for OpenCode's SQLite transcript store (`opencode.db`, 1.16+).
 *
 * OpenCode 1.16+ persists every session in a single SQLite database; the legacy
 * JSON file tree (`storage/{session,message,part}/…`) is frozen and the
 * `opencode export` CLI is truncation-prone for large sessions (a Bun-binary
 * piped-stdout cap). Reading the DB directly is the authoritative, subprocess-free
 * durable source. See `topics/opencode-backend.md` § "Durable Storage Format".
 *
 * Contract: open **read-only**, never write/checkpoint/PRAGMA-mutate; tolerate a
 * concurrent `opencode serve` writer (WAL readers see the latest committed
 * snapshot per statement); and **never throw** out of a public method — any
 * absence/lock/old-schema returns null so callers fall through to the export and
 * file-tree readers.
 *
 * Mechanism: queries run read-only inside the dedicated provider SQLite worker
 * thread so network filesystem locks never block the request event loop.
 * SQL statements are reused per handle and released on replacement or close.
 * No transcript-store write, checkpoint, or fallback file creation is allowed.
 */

/**
 * Global opt-out for the direct opencode.db reader (default **on**). Set
 * `OPENCODE_DB_READER=0` (or `false`/`off`/`no`) to disable it: the reader then
 * never opens the DB or loads a SQLite driver, and the OpenCode session
 * paths fall back to the CLI export / legacy file tree exactly as before. This
 * retains the direct-reader opt-out independently of YA's required own database.
 * Checked at the single `ensureDb` choke point, so one guard covers every query.
 */
export function openCodeDbReaderEnabled(): boolean {
  const v = process.env.OPENCODE_DB_READER?.trim().toLowerCase();
  return v !== "0" && v !== "false" && v !== "off" && v !== "no";
}

/** Native directory membership, distinct from OpenCode's shared project ids. */
export interface OpenCodeProjectScope {
  readonly directory: string;
  readonly canonicalDirectory?: string;
  /** Operation-scoped native spellings; never retained across enumerations. */
  readonly directorySpellings?: ReadonlySet<string>;
}

/** Session-level metadata read straight from the `session` table row. */
export interface OpenCodeDbSessionRow {
  id: string;
  title: string | null;
  /** Parsed `session.model` JSON; carries both providerID and the model id. */
  model: { id?: string; providerID?: string; modelID?: string } | null;
  timeCreated: number | null;
  timeUpdated: number | null;
  /** Number of `message` rows for the session (full count, not a page). */
  messageCount: number;
}

/** One install-wide session row, already joined to its project's worktree. */
export interface OpenCodeDbCatalogRow {
  id: string;
  worktree: string;
  directory: string;
  title: string | null;
  timeCreated: number | null;
  timeUpdated: number;
}

/** Every session id in the store: null for a child, or one with no place. */
export type OpenCodeDbCatalog =
  | {
      state: "read";
      sessions: ReadonlyMap<string, OpenCodeDbCatalogRow | null>;
    }
  | { state: "unreadable" };

/** Child session keyed by `session.parent_id` (OpenCode task / subagent). */
export interface OpenCodeDbChildSessionRow {
  id: string;
  parentId: string;
  title: string | null;
  agent: string | null;
  timeUpdated: number | null;
}

/** Raw compact native rows; the relationship adapter owns identity/scope proof. */
export interface OpenCodeRelationshipSnapshot {
  rows: Array<Record<string, unknown>>;
  hasParentIds: boolean;
}

interface DbRow {
  [column: string]: unknown;
}

function parseCatalogRow(id: string, row: DbRow): OpenCodeDbCatalogRow | null {
  if (
    row.parent_id ||
    typeof row.worktree !== "string" ||
    typeof row.directory !== "string" ||
    !isAbsolutePath(row.directory)
  )
    return null;
  const timeCreated = numberOrNull(row.time_created);
  const timeUpdated = numberOrNull(row.time_updated) ?? timeCreated;
  if (timeUpdated === null) return null;
  return {
    id,
    worktree: row.worktree,
    directory: row.directory,
    title: typeof row.title === "string" ? row.title : null,
    timeCreated,
    timeUpdated,
  };
}

export class OpenCodeDbReader {
  /** inode+mtime of the db file at last query, to invalidate local caches if replaced. */
  private dbStamp: string | undefined;
  private closed = false;
  /** Positive project ids only, valid until this native handle is replaced. */
  private projectIdCache = new Map<string, string>();
  private sessionColumns: Set<string> | undefined;

  private readonly workerHost: ProviderSqliteWorkerHost;

  constructor(
    private databasePath: string,
    options: { workerHost?: ProviderSqliteWorkerHost } = {},
  ) {
    this.workerHost = options.workerHost ?? getProviderSqliteWorker();
  }

  private resetCaches(): void {
    this.projectIdCache.clear();
    this.sessionColumns = undefined;
    this.dbStamp = undefined;
  }

  /** None when there is no database; throws when it cannot be read. */
  private async query(
    steps: readonly ProviderSqliteBatchStep[],
    transactional?: boolean,
  ): Promise<unknown[] | undefined> {
    if (this.closed) throw new Error("OpenCode database reader is closed");
    if (!openCodeDbReaderEnabled()) return undefined;
    try {
      const reply = await this.workerHost.run<ProviderSqliteBatchQueryResult>({
        op: "batchQuery",
        path: this.databasePath,
        steps,
        transactional,
        keepOpen: true,
      });
      if (reply.unavailable || !reply.results) {
        this.resetCaches();
        return undefined;
      }
      if (this.dbStamp !== reply.stamp) {
        this.projectIdCache.clear();
        this.sessionColumns = undefined;
        this.dbStamp = reply.stamp;
      }
      return reply.results;
    } catch (error) {
      this.resetCaches();
      throw error;
    }
  }

  private async batch(
    steps: readonly ProviderSqliteBatchStep[],
    options: { transactional?: boolean; strict?: boolean } = {},
  ): Promise<unknown[] | null> {
    try {
      const results = await this.query(steps, options.transactional);
      if (results) return results;
    } catch (error) {
      if (options.strict) throw error;
      return null;
    }
    if (options.strict)
      throw new Error("OpenCode native relationship store unavailable");
    return null;
  }

  private async getSessionColumns(
    options: { fresh?: boolean; strict?: boolean } = {},
  ): Promise<Set<string> | null> {
    if (!options.fresh && this.sessionColumns) return this.sessionColumns;
    const results = await this.batch(
      [{ sql: "PRAGMA table_info(session)", mode: "all" }],
      { strict: options.strict },
    );
    if (!results) return null;
    const rows = (results[0] as DbRow[] | undefined) ?? [];
    const columns = new Set(
      rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
    );
    this.sessionColumns = columns;
    return columns;
  }

  private directoryExpressionFor(columns: ReadonlySet<unknown>): string {
    return columns.has("directory")
      ? "COALESCE(NULLIF(s.directory, ''), p.worktree)"
      : "p.worktree";
  }

  /** project.id for a worktree path, cached. Null when no DB / no such project. */
  async getProjectId(worktree: string): Promise<string | null> {
    if (this.closed || !openCodeDbReaderEnabled()) return null;
    const cached = this.projectIdCache.get(worktree);
    if (cached !== undefined) return cached;
    const results = await this.batch([
      {
        sql: "SELECT id FROM project WHERE worktree = ?",
        params: [worktree],
        mode: "get",
      },
    ]);
    const row = results?.[0] as DbRow | undefined;
    const id = row?.id;
    if (typeof id !== "string") return null;
    this.projectIdCache.set(worktree, id);
    return id;
  }

  async hasProject(scope: OpenCodeProjectScope): Promise<boolean> {
    if (await this.getProjectId(scope.directory)) return true;
    if (
      scope.canonicalDirectory &&
      scope.canonicalDirectory !== scope.directory &&
      (await this.getProjectId(scope.canonicalDirectory))
    )
      return true;
    const aliases = JSON.stringify([...(await this.directoryAliases(scope))]);
    const columns = await this.getSessionColumns();
    if (!columns) return false;
    const results = await this.batch([
      {
        sql: `SELECT 1 AS found FROM session s JOIN project p ON p.id = s.project_id WHERE (${this.directoryExpressionFor(columns)} IN (SELECT value FROM json_each(?)) OR p.worktree IN (SELECT value FROM json_each(?))) LIMIT 1`,
        params: [aliases, aliases],
        mode: "get",
      },
    ]);
    return Boolean(results?.[0]);
  }

  /**
   * Resolve unique native directory spellings, rather than realpath per session.
   * This compact metadata query reads no messages/parts and bounds filesystem
   * concurrency. Keep the proof request-local: aliases may be retargeted while
   * an unchanged native database remains open.
   */
  async resolveProjectScope(
    scope: OpenCodeProjectScope,
  ): Promise<OpenCodeProjectScope> {
    return { ...scope, directorySpellings: await this.directoryAliases(scope) };
  }

  private async directoryAliases(
    scope: OpenCodeProjectScope,
  ): Promise<ReadonlySet<string>> {
    if (scope.directorySpellings !== undefined) return scope.directorySpellings;
    const columns = await this.getSessionColumns();
    const results = columns
      ? await this.batch([
          {
            sql: columns.has("directory")
              ? "SELECT directory AS path FROM session WHERE directory IS NOT NULL AND directory != '' GROUP BY directory UNION SELECT worktree AS path FROM project"
              : "SELECT DISTINCT worktree AS path FROM project",
            mode: "all",
          },
        ])
      : null;
    const paths = (results?.[0] as DbRow[] | undefined) ?? [];
    const matches = new Set([
      scope.directory,
      scope.canonicalDirectory ?? scope.directory,
    ]);
    for (let offset = 0; offset < paths.length && !this.closed; offset += 5) {
      const batch = paths.slice(offset, offset + 5);
      const matched = await Promise.all(
        batch.map(async (row) =>
          typeof row.path === "string" &&
          (await this.belongsToDirectory(row.path, scope))
            ? row.path
            : null,
        ),
      );
      for (const path of matched) if (path) matches.add(path);
    }
    return matches;
  }

  private async belongsToDirectory(
    directory: unknown,
    scope: OpenCodeProjectScope,
  ): Promise<boolean> {
    if (typeof directory !== "string" || !isAbsolutePath(directory))
      return false;
    if (scope.directorySpellings)
      return !this.closed && scope.directorySpellings.has(directory);
    if (
      getProjectIdentityKey(directory) ===
      getProjectIdentityKey(scope.canonicalDirectory ?? scope.directory)
    )
      return !this.closed;
    const physical = await realpath(directory).catch(() => directory);
    const expected =
      scope.canonicalDirectory ??
      (await realpath(scope.directory).catch(() => scope.directory));
    return (
      !this.closed &&
      getProjectIdentityKey(physical) === getProjectIdentityKey(expected)
    );
  }

  /**
   * Session row scoped to its project (mirrors the export path's
   * project-belonging check). Null when the session isn't in this project, the
   * DB is unusable, or the schema predates the SQLite store.
   */
  async getSessionRow(
    sessionId: string,
    scope: OpenCodeProjectScope,
  ): Promise<OpenCodeDbSessionRow | null> {
    const columns = await this.getSessionColumns();
    if (!columns) return null;
    const results = await this.batch(
      [
        {
          sql: `SELECT s.id, s.title, s.model, s.time_created, s.time_updated, ${this.directoryExpressionFor(columns)} AS directory, p.worktree AS worktree FROM session s JOIN project p ON p.id = s.project_id WHERE s.id = ?`,
          params: [sessionId],
          mode: "get",
        },
        {
          sql: "SELECT count(*) AS c FROM message WHERE session_id = ?",
          params: [sessionId],
          mode: "get",
        },
      ],
      { transactional: true },
    );
    const row = results?.[0] as DbRow | undefined;
    if (!row || typeof row.id !== "string") return null;
    const count = results?.[1] as DbRow | undefined;
    const result = {
      directory: row.directory,
      worktree: row.worktree,
      row: {
        id: row.id,
        title: typeof row.title === "string" ? row.title : null,
        model: parseModel(row.model),
        timeCreated: numberOrNull(row.time_created),
        timeUpdated: numberOrNull(row.time_updated),
        messageCount: numberOrNull(count?.c) ?? 0,
      },
    };
    return (await this.belongsToDirectory(result.directory, scope)) ||
      (await this.belongsToDirectory(result.worktree, scope))
      ? result.row
      : null;
  }

  /** Native directory and legacy umbrella used to fence fallback acquisition. */
  async getSessionProjects(
    sessionId: string,
  ): Promise<{ directory: string; worktree: string } | null> {
    const columns = await this.getSessionColumns();
    if (!columns) return null;
    const results = await this.batch([
      {
        sql: `SELECT ${this.directoryExpressionFor(columns)} AS directory, p.worktree AS worktree FROM session s JOIN project p ON p.id = s.project_id WHERE s.id = ?`,
        params: [sessionId],
        mode: "get",
      },
    ]);
    const row = results?.[0] as DbRow | undefined;
    return typeof row?.directory === "string" &&
      typeof row.worktree === "string"
      ? { directory: row.directory, worktree: row.worktree }
      : null;
  }

  /** Lightweight freshness probe: latest `time_updated` + message count. */
  async getSessionMeta(
    sessionId: string,
    scope: OpenCodeProjectScope,
  ): Promise<{ timeUpdated: number; messageCount: number } | null> {
    const row = await this.getSessionRow(sessionId, scope);
    if (!row) return null;
    return {
      timeUpdated: row.timeUpdated ?? 0,
      messageCount: row.messageCount,
    };
  }

  /** All sessions for a project (id + updated time), for enumeration. */
  async listSessionRows(
    scope: OpenCodeProjectScope,
  ): Promise<{ id: string; timeUpdated: number }[]> {
    const aliases = JSON.stringify([...(await this.directoryAliases(scope))]);
    const columns = await this.getSessionColumns();
    if (!columns) return [];
    const results = await this.batch([
      {
        sql: `SELECT s.id, s.time_updated FROM session s JOIN project p ON p.id = s.project_id WHERE (${this.directoryExpressionFor(columns)} IN (SELECT value FROM json_each(?)) OR p.worktree IN (SELECT value FROM json_each(?))) ORDER BY s.time_updated DESC`,
        params: [aliases, aliases],
        mode: "all",
      },
    ]);
    const rows = (results?.[0] as DbRow[] | undefined) ?? [];
    const out: { id: string; timeUpdated: number }[] = [];
    for (const row of rows) {
      if (typeof row.id === "string") {
        out.push({
          id: row.id,
          timeUpdated: numberOrNull(row.time_updated) ?? 0,
        });
      }
    }
    return out;
  }

  /**
   * Every session in the store with its project's worktree and its parentage,
   * as one statement sees them. This is the install-wide catalog primitive:
   * `listSessionRows` and `getProjectId` answer "this project's sessions",
   * which a per-project caller multiplies by the project count. Unlike the
   * other reads it tells a store that holds nothing from one it cannot read,
   * because a catalog removes sessions on the first and keeps them on the
   * second.
   */
  async readCatalog(): Promise<OpenCodeDbCatalog> {
    try {
      // A new read of the columns: these rows are not retried without them.
      const table = await this.query([
        { sql: "PRAGMA table_info(session)", mode: "all" },
      ]);
      const columns = new Set(
        ((table?.[0] as DbRow[] | undefined) ?? []).map((row) => row.name),
      );
      const sessions = new Map<string, OpenCodeDbCatalogRow | null>();
      if (!columns.size) return { state: "read", sessions };
      const directory = this.directoryExpressionFor(columns);
      const results = await this.query([
        {
          sql: `SELECT s.id AS id, ${columns.has("parent_id") ? "s.parent_id" : "NULL"} AS parent_id, s.title AS title, s.time_created AS time_created, s.time_updated AS time_updated, ${directory} AS directory, CASE WHEN p.id = 'global' THEN ${directory} ELSE p.worktree END AS worktree FROM session s LEFT JOIN project p ON p.id = s.project_id`,
          mode: "all",
        },
      ]);
      for (const row of (results?.[0] as DbRow[] | undefined) ?? [])
        if (typeof row.id === "string")
          sessions.set(row.id, parseCatalogRow(row.id, row));
      return { state: "read", sessions };
    } catch {
      return { state: "unreadable" };
    }
  }

  /**
   * Child `ses_*` rows for one parent. Empty when the schema predates
   * `parent_id` or the parent has no children. Does not read message/part rows.
   */
  async listChildSessionRows(
    scope: OpenCodeProjectScope,
    parentSessionId: string,
  ): Promise<OpenCodeDbChildSessionRow[]> {
    const aliases = JSON.stringify([...(await this.directoryAliases(scope))]);
    const columns = await this.getSessionColumns();
    if (!columns?.has("parent_id")) return [];
    const results = await this.batch([
      {
        sql: `SELECT s.id, s.parent_id, s.title, s.agent, s.time_updated FROM session s JOIN project p ON p.id = s.project_id WHERE (${this.directoryExpressionFor(columns)} IN (SELECT value FROM json_each(?)) OR p.worktree IN (SELECT value FROM json_each(?))) AND s.parent_id = ?`,
        params: [aliases, aliases, parentSessionId],
        mode: "all",
      },
    ]);
    const rows = (results?.[0] as DbRow[] | undefined) ?? [];
    return parseChildSessionRows(rows);
  }

  /**
   * Strict acquisition boundary: failure is never an authoritative empty set.
   * One statement reads descendants and the ancestors of selected legacy ids
   * from one committed WAL snapshot. No messages, parts, writes or checkpoints.
   * Unlike the tolerant replay methods, this method deliberately throws.
   */
  async readRelationshipSnapshot(
    parentSessionId: string,
    relatedSessionIds: readonly string[] = [],
    additionalParentIds: readonly string[] = [],
  ): Promise<OpenCodeRelationshipSnapshot> {
    const columns = await this.getSessionColumns({ fresh: true, strict: true });
    if (!columns?.has("id") || !columns.has("project_id")) {
      throw new Error("OpenCode native relationship schema unavailable");
    }
    const hasParentIds = columns.has("parent_id");
    const optional = (column: string, limit: number) =>
      columns.has(column)
        ? `CASE WHEN length(s.${column}) <= ${limit} THEN s.${column} ELSE NULL END`
        : "NULL";
    const rawDirectory = columns.has("directory")
      ? "COALESCE(NULLIF(s.directory, ''), p.worktree)"
      : "p.worktree";
    const directory = `CASE WHEN length(${rawDirectory}) <= 4096 THEN ${rawDirectory} ELSE NULL END`;
    const updated = columns.has("time_updated")
      ? "CASE WHEN s.time_updated BETWEEN 0 AND 8640000000000000 THEN s.time_updated ELSE NULL END"
      : "NULL";
    const wanted = hasParentIds
      ? `WITH RECURSIVE descendants(id) AS (
      SELECT value FROM json_each(?) UNION SELECT s.id FROM session s JOIN descendants d ON s.parent_id = d.id
    ), targets(id) AS (
      SELECT id FROM descendants UNION SELECT value FROM json_each(?)
    ), lineage(id) AS (
      SELECT id FROM targets UNION SELECT s.parent_id FROM session s JOIN lineage l ON s.id = l.id WHERE s.parent_id IS NOT NULL AND s.parent_id != ''
    )`
      : `WITH lineage(id) AS (SELECT value FROM json_each(?) UNION SELECT value FROM json_each(?))`;
    const sql = `${wanted}
      SELECT ${optional("id", 1024)} AS id,
        ${optional("parent_id", 1024)} AS parent_id,
        ${columns.has("title") ? "substr(s.title, 1, 256)" : "NULL"} AS title,
        ${columns.has("agent") ? "substr(s.agent, 1, 256)" : "NULL"} AS agent,
        ${directory} AS directory, CASE WHEN length(p.worktree) <= 4096 THEN p.worktree ELSE NULL END AS worktree,
        ${updated} AS time_updated
      FROM session s LEFT JOIN project p ON p.id = s.project_id
      WHERE s.id IN (SELECT id FROM lineage)`;
    const results = await this.batch(
      [
        {
          sql,
          params: [
            JSON.stringify([
              ...new Set([parentSessionId, ...additionalParentIds]),
            ]),
            JSON.stringify(relatedSessionIds),
          ],
          mode: "all",
        },
      ],
      { strict: true },
    );
    return {
      rows: (results?.[0] as DbRow[] | undefined) ?? [],
      hasParentIds,
    };
  }

  /**
   * Every child session id in the store. Used to keep `parent_id` rows out of
   * top-level catalogs. Empty when `parent_id` is absent.
   */
  async listChildSessionIds(scope?: OpenCodeProjectScope): Promise<string[]> {
    const aliases = scope
      ? JSON.stringify([...(await this.directoryAliases(scope))])
      : undefined;
    const columns = await this.getSessionColumns();
    if (!columns?.has("parent_id")) return [];
    const results = await this.batch([
      scope
        ? {
            sql: `SELECT s.id FROM session s JOIN project p ON p.id = s.project_id WHERE (${this.directoryExpressionFor(columns)} IN (SELECT value FROM json_each(?)) OR p.worktree IN (SELECT value FROM json_each(?))) AND s.parent_id IS NOT NULL AND s.parent_id != ''`,
            params: [aliases!, aliases!],
            mode: "all",
          }
        : {
            sql: "SELECT id FROM session WHERE parent_id IS NOT NULL AND parent_id != ''",
            mode: "all",
          },
    ]);
    const rows = (results?.[0] as DbRow[] | undefined) ?? [];
    const ids: string[] = [];
    for (const row of rows) {
      if (typeof row.id === "string") ids.push(row.id);
    }
    return ids;
  }

  /**
   * Parent `task` parts that name a child session. Session-detail only — list
   * attach must not call this.
   */
  async listTaskChildMappings(
    parentSessionId: string,
  ): Promise<{ toolUseId: string; agentId: string }[]> {
    let results = await this.batch([
      {
        sql: "SELECT id, data FROM part WHERE session_id = ? AND json_extract(data, '$.tool') = 'task'",
        params: [parentSessionId],
        mode: "all",
      },
    ]);
    if (!results) {
      results = await this.batch([
        {
          sql: "SELECT id, data FROM part WHERE session_id = ?",
          params: [parentSessionId],
          mode: "all",
        },
      ]);
    }
    const rows = (results?.[0] as DbRow[] | undefined) ?? [];
    const mappings: { toolUseId: string; agentId: string }[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const part = parseJson(row.data);
      if (part?.tool !== "task") continue;
      const agentId = childSessionIdFromTaskPart(part);
      if (!agentId) continue;
      const toolUseIds = [stringOrNull(part.callID), stringOrNull(row.id)];
      for (const toolUseId of toolUseIds) {
        if (!toolUseId) continue;
        const key = `${toolUseId}\0${agentId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mappings.push({ toolUseId, agentId });
      }
    }
    return mappings;
  }

  /** First user message's first text part — the title fallback. */
  async loadFirstUserText(sessionId: string): Promise<string | null> {
    const results = await this.batch([
      {
        sql: "SELECT id, data FROM message WHERE session_id = ? ORDER BY id LIMIT 10",
        params: [sessionId],
        mode: "all",
      },
    ]);
    const messages = (results?.[0] as DbRow[] | undefined) ?? [];
    for (const m of messages) {
      const info = parseJson(m.data);
      if (info?.role !== "user") continue;
      const messageId = m.id;
      if (typeof messageId !== "string") continue;
      const partResults = await this.batch([
        {
          sql: "SELECT data FROM part WHERE message_id = ? ORDER BY id",
          params: [messageId],
          mode: "all",
        },
      ]);
      const parts = (partResults?.[0] as DbRow[] | undefined) ?? [];
      for (const p of parts) {
        const part = parseJson(p.data);
        if (
          part?.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim()
        ) {
          return part.text.trim();
        }
      }
      return null; // first user message had no text part
    }
    return null;
  }

  /** Tokens from the most recent assistant message (current context fill). */
  async loadLastAssistantTokens(
    sessionId: string,
  ): Promise<OpenCodeMessage["tokens"] | null> {
    const results = await this.batch([
      {
        sql: "SELECT data FROM message WHERE session_id = ? ORDER BY id DESC LIMIT 30",
        params: [sessionId],
        mode: "all",
      },
    ]);
    const messages = (results?.[0] as DbRow[] | undefined) ?? [];
    for (const m of messages) {
      const info = parseJson(m.data);
      if (info?.role !== "assistant") continue;
      const tokens = info.tokens;
      if (tokens && typeof tokens === "object") {
        return tokens as OpenCodeMessage["tokens"];
      }
    }
    return null;
  }

  /**
   * Full `{ message, parts }` entries for a session in chronological order, with
   * column ids injected (the JSON `data` blobs omit id/sessionID/messageID —
   * those live only as columns). `afterMessageId` pages: only messages strictly
   * after that id are returned (empty array = no new messages). Null = session
   * unreadable / DB unavailable.
   */
  async loadEntries(
    sessionId: string,
    afterMessageId?: string,
  ): Promise<OpenCodeSessionEntry[] | null> {
    const results = await this.batch(
      [
        {
          sql: "SELECT id, data FROM message WHERE session_id = ? ORDER BY id",
          params: [sessionId],
          mode: "all",
        },
        {
          sql: "SELECT id, message_id, data FROM part WHERE session_id = ? ORDER BY id",
          params: [sessionId],
          mode: "all",
        },
      ],
      { transactional: true },
    );
    if (!results) return null;
    const messageRows = (results[0] as DbRow[] | undefined) ?? [];
    const partRows = (results[1] as DbRow[] | undefined) ?? [];
    const partsByMessage = new Map<string, OpenCodeStoredPart[]>();
    for (const row of partRows) {
      const messageId = row.message_id;
      const partId = row.id;
      if (typeof messageId !== "string" || typeof partId !== "string") continue;
      const part = asStoredPart(row.data, partId, sessionId, messageId);
      if (!part) continue;
      const list = partsByMessage.get(messageId);
      if (list) list.push(part);
      else partsByMessage.set(messageId, [part]);
    }

    const entries: OpenCodeSessionEntry[] = [];
    let found = !afterMessageId;
    for (const row of messageRows) {
      const messageId = row.id;
      if (typeof messageId !== "string") continue;
      if (!found) {
        if (messageId === afterMessageId) found = true;
        continue;
      }
      const message = asMessage(row.data, messageId, sessionId);
      if (!message) continue;
      entries.push({ message, parts: partsByMessage.get(messageId) ?? [] });
    }
    return entries;
  }

  close(): void {
    this.closed = true;
    this.resetCaches();
    void this.workerHost.closePath(this.databasePath);
  }
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseModel(value: unknown): OpenCodeDbSessionRow["model"] {
  const parsed = parseJson(value);
  if (!parsed) return null;
  return parsed as OpenCodeDbSessionRow["model"];
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseChildSessionRows(rows: DbRow[]): OpenCodeDbChildSessionRow[] {
  const out: OpenCodeDbChildSessionRow[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    if (typeof row.parent_id !== "string" || row.parent_id.length === 0) {
      continue;
    }
    out.push({
      id: row.id,
      parentId: row.parent_id,
      title: typeof row.title === "string" ? row.title : null,
      agent: typeof row.agent === "string" ? row.agent : null,
      timeUpdated: numberOrNull(row.time_updated),
    });
  }
  return out;
}

function childSessionIdFromTaskPart(
  part: Record<string, unknown>,
): string | null {
  const state =
    part.state && typeof part.state === "object" && !Array.isArray(part.state)
      ? (part.state as Record<string, unknown>)
      : undefined;
  const metadata =
    state?.metadata &&
    typeof state.metadata === "object" &&
    !Array.isArray(state.metadata)
      ? (state.metadata as Record<string, unknown>)
      : undefined;
  const fromMeta =
    stringOrNull(metadata?.sessionId) ?? stringOrNull(metadata?.session_id);
  if (fromMeta) return fromMeta;
  const output = typeof state?.output === "string" ? state.output : "";
  return output.match(/session_id:\s*(ses_[A-Za-z0-9]+)/)?.[1] ?? null;
}

/** Parse `message.data` and inject the column-only id/sessionID. */
function asMessage(
  data: unknown,
  id: string,
  sessionId: string,
): OpenCodeMessage | null {
  const raw = parseJson(data);
  if (!raw) return null;
  const role = raw.role;
  if (role !== "user" && role !== "assistant") return null;
  return { ...raw, id, sessionID: sessionId, role } as OpenCodeMessage;
}

/** Parse `part.data` and inject the column-only id/sessionID/messageID. */
function asStoredPart(
  data: unknown,
  id: string,
  sessionId: string,
  messageId: string,
): OpenCodeStoredPart | null {
  const raw = parseJson(data);
  if (!raw || typeof raw.type !== "string") return null;
  return {
    ...raw,
    id,
    sessionID: sessionId,
    messageID: messageId,
  } as OpenCodeStoredPart;
}
