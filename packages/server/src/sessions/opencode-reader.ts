import { spawn } from "node:child_process";
import {
  type FileHandle,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  NativeSessionId,
  NativeSessionRef,
  OpenCodeSessionEntry,
  ProviderChildSessionSummary,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { getProjectIdentityKey, encodeProjectId } from "../projects/paths.js";
import type { SessionSummary } from "../supervisor/types.js";
import { resolveNativeSessionRef } from "./SessionIdentityStore.js";
import { normalizeSession } from "./normalization.js";
import {
  OpenCodeDbReader,
  type OpenCodeDbSessionRow,
  type OpenCodeProjectScope,
} from "./opencode-db-reader.js";
import {
  childSessionIdFromStoredTaskPart,
  childSummaryFromDbRow,
  childSummaryFromFileSession,
} from "./opencode-child-summary.js";
import {
  type OpenCodeCliListSession,
  type OpenCodeExport,
  cliListSessionBelongsToProject,
  cliListSessionParentId,
  exportBelongsToProject,
  exportMessagesToEntries,
  parseJsonOutput,
  summaryFromCliListSession,
  summaryFromExport,
} from "./opencode-export-conversion.js";
import {
  type OpenCodeSessionJson,
  findOpenCodeProjectId,
  getFileSessionSummary,
  loadSessionMessages,
  readFileSessionJson,
} from "./opencode-file-storage.js";
import {
  canonicalModelId,
  contextUsageFromTokens,
  dateFromMillis,
  numberField,
  stringField,
  truncateTitle,
} from "./opencode-summary-fields.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
} from "./types.js";
import { sortProviderChildSessions } from "./types.js";
import { OpenCodeChildSourceOwner } from "./opencode-child-source.js";
import type { ProviderChildSource } from "./ProviderChildRelationshipService.js";

/** OpenCode's legacy file store, which `XDG_DATA_HOME` does not move. */
export const OPENCODE_STORAGE_DIR =
  process.env.OPENCODE_STORAGE_DIR ||
  join(homedir(), ".local", "share", "opencode", "storage");

const OPENCODE_DATA_DIR =
  process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
export const OPENCODE_DB_PATH = join(
  OPENCODE_DATA_DIR,
  "opencode",
  "opencode.db",
);
const OPENCODE_CLI_TIMEOUT_MS = 10_000;
const OPENCODE_CLI_MAX_SESSIONS = 200;
// `opencode session list` output is global (not scoped to the spawn cwd), so
// one spawn can serve every project's reader. Index validations for several
// legacy (pre-1.16, no-DB) projects land in one burst; without sharing, each
// scope paid its own 1-2s subprocess. TTL only bounds staleness between
// bursts — the periodic index revalidation re-runs it anyway.
const OPENCODE_CLI_LIST_CACHE_TTL_MS = 10_000;

export interface OpenCodeSessionReaderOptions {
  /** Base storage directory (e.g., ~/.local/share/opencode/storage) */
  storageDir?: string;
  /** OpenCode SQLite database path, used only as an index stat anchor. */
  databasePath?: string;
  /** OpenCode executable used for 1.15+ CLI export/list fallbacks. */
  opencodePath?: string;
  /** Project path (used to look up the OpenCode project ID) */
  projectPath: string;
  /** Bound readers may export only from this exact configured native store. */
  nativeStorageScope?: string;
}

// Shared across reader instances (one per project): the CLI list output is
// global, so any project's spawn serves them all. Keyed by the opencode
// binary path; holds the in-flight promise so concurrent validations
// coalesce onto one subprocess. Bounded by the opencode binaries in use.
const cliSessionListCache = new Map<
  string,
  { atMs: number; promise: Promise<OpenCodeCliListSession[]> }
>();

/**
 * OpenCode-specific session reader for OpenCode's file-based storage.
 *
 * OpenCode stores sessions in a directory structure rather than JSONL files:
 * - Project info in project/{id}.json
 * - Sessions in session/{projectId}/{sessionId}.json
 * - Messages in message/{sessionId}/{messageId}.json
 * - Parts (content) in part/{messageId}/{partId}.json
 */
export class OpenCodeSessionReader implements ISessionReader {
  private storageDir: string;
  private databasePath: string;
  private opencodePath: string;
  private projectPath: string;
  private openCodeProjectIdCache: string | null | undefined = undefined;
  private dbReader: OpenCodeDbReader;
  private closed = false;
  private readonly nativeStorageScope?: string;
  private readonly projectScope: Promise<OpenCodeProjectScope>;
  private readonly retireListeners = new Set<() => void>();
  private readonly childSourceOwner: OpenCodeChildSourceOwner;

  constructor(options: OpenCodeSessionReaderOptions) {
    this.storageDir = options.storageDir ?? OPENCODE_STORAGE_DIR;
    this.databasePath = options.databasePath ?? OPENCODE_DB_PATH;
    this.opencodePath = options.opencodePath ?? "opencode";
    this.projectPath = options.projectPath;
    this.nativeStorageScope = options.nativeStorageScope;
    this.projectScope = realpath(this.projectPath)
      .catch(() => this.projectPath)
      .then((canonicalDirectory) => ({
        directory: this.projectPath,
        canonicalDirectory,
      }));
    this.dbReader = new OpenCodeDbReader(this.databasePath);
    this.childSourceOwner = new OpenCodeChildSourceOwner({
      owner: this,
      databasePath: this.databasePath,
      storageDir: this.storageDir,
      projectPath: this.projectPath,
      database: this.dbReader,
      isRetired: () => this.closed,
      onRetire: (listener) => {
        this.retireListeners.add(listener);
        return () => {
          this.retireListeners.delete(listener);
        };
      },
    });
  }

  close(): void {
    this.closed = true;
    for (const listener of this.retireListeners) listener();
    this.retireListeners.clear();
    this.dbReader.close();
  }

  getProviderChildSource(
    parent: NativeSessionRef,
  ): ProviderChildSource | undefined {
    if (
      this.closed ||
      parent.family !== "opencode" ||
      (this.nativeStorageScope &&
        this.nativeStorageScope !== parent.storageScope)
    )
      return undefined;
    return this.childSourceOwner.source(parent);
  }

  /**
   * Get the OpenCode project ID, looking it up lazily from storage.
   * Returns null if no OpenCode project exists for this path.
   */
  private async getOpenCodeProjectId(): Promise<string | null> {
    if (this.closed) return null;
    if (this.openCodeProjectIdCache !== undefined) {
      return this.openCodeProjectIdCache;
    }
    this.openCodeProjectIdCache = await findOpenCodeProjectId(
      this.projectPath,
      this.storageDir,
    );
    return this.openCodeProjectIdCache;
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    if (this.closed) return [];
    const summaries: SessionSummary[] = [];
    const seen = new Set<string>();

    // OpenCode 1.16+: the DB is authoritative and the CLI `session list` reads
    // the same store, so when the DB has this project we enumerate from it and
    // skip the subprocess. The CLI stays a legacy fallback for pre-1.16 / no-DB.
    const dbScope = await this.dbReader.resolveProjectScope(
      await this.projectScope,
    );
    const hasDbProject = await this.dbReader.hasProject(dbScope);
    if (this.closed) return [];

    if (hasDbProject) {
      for (const summary of await this.listDbSessions(projectId, dbScope)) {
        summaries.push(summary);
        seen.add(summary.id);
      }
    }

    if (this.closed) return [];
    for (const summary of await this.listFileSessions(projectId)) {
      if (seen.has(summary.id)) continue;
      summaries.push(summary);
      seen.add(summary.id);
    }

    if (!hasDbProject && !this.closed) {
      for (const summary of await this.listCliSessions(projectId)) {
        if (seen.has(summary.id)) continue;
        summaries.push(summary);
        seen.add(summary.id);
      }
    }

    // Sort by updatedAt descending
    summaries.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );

    return summaries;
  }

  async getSharedStoreSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null | undefined> {
    if (this.closed) return null;
    const row = await this.dbReader.getSessionRow(
      sessionId,
      await this.projectScope,
    );
    if (this.closed) return null;
    if (row)
      return row.messageCount ? this.buildDbSummary(row, projectId) : null;
    // A known foreign row cannot borrow a file-cache entry or export either.
    return (await this.mayUseFallback(sessionId)) ? undefined : null;
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    if (this.closed) return null;
    const database = await this.getDbSessionSummary(sessionId, projectId);
    if (database || this.closed) return database;
    if (!(await this.mayUseFallback(sessionId))) return null;
    const file = await this.getFileSessionSummary(sessionId, projectId);
    if (file || this.closed) return file;
    return this.getCliSessionSummary(sessionId, projectId);
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    const loaded = await this.loadSessionFromSources(
      sessionId,
      projectId,
      afterMessageId,
    );
    return loaded && options?.ownedTurnInProgress
      ? withoutUnfinishedAssistantTail(loaded)
      : loaded;
  }

  private async loadSessionFromSources(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
  ): Promise<LoadedSession | null> {
    if (this.closed) return null;
    const fromDb = await this.loadDbSession(
      sessionId,
      projectId,
      afterMessageId,
    );
    if (fromDb || this.closed) return fromDb;
    return this.loadSessionOutsideDb(sessionId, projectId, { afterMessageId });
  }

  /** With `childOf`, only when the source read records that parent. */
  private async loadSessionOutsideDb(
    sessionId: string,
    projectId: UrlProjectId,
    { afterMessageId, childOf }: { afterMessageId?: string; childOf?: string },
  ): Promise<LoadedSession | null> {
    if (!(await this.mayUseFallback(sessionId))) return null;

    const fileSummary = await this.getFileSessionSummary(sessionId, projectId);
    if (this.closed) return null;
    if (fileSummary) {
      if (childOf) {
        const stored = await this.readFileSessionJson(sessionId);
        if (stored?.parentID !== childOf) return null;
      }
      const messages = await this.loadSessionMessages(
        sessionId,
        afterMessageId,
      );
      return {
        summary: fileSummary,
        transcriptSnapshotUpdatedAt: fileSummary.updatedAt,
        data: {
          provider: "opencode",
          session: {
            messages,
          },
        },
      };
    }

    const exported = await this.loadCliExport(sessionId);
    if (!exported || !exportBelongsToProject(exported, this.projectPath))
      return null;
    if (childOf && exported.info?.parentID !== childOf) return null;
    const entries = exportMessagesToEntries(exported, afterMessageId);
    if (entries.length === 0) return null;
    const summary = summaryFromExport(exported, entries, projectId);
    if (!summary) return null;

    return {
      summary,
      transcriptSnapshotUpdatedAt: summary.updatedAt,
      data: {
        provider: "opencode",
        session: {
          messages: entries,
        },
      },
    };
  }

  private async mayUseFallback(sessionId: string): Promise<boolean> {
    if (this.closed) return false;
    const projects = await this.dbReader.getSessionProjects(sessionId);
    if (!projects) return !this.closed;
    const scope = await this.projectScope;
    const expected = getProjectIdentityKey(
      scope.canonicalDirectory ?? scope.directory,
    );
    const paths = [projects.directory, projects.worktree];
    if (paths.some((path) => getProjectIdentityKey(path) === expected))
      return !this.closed;
    const physical = await Promise.all(
      paths.map((path) => realpath(path).catch(() => path)),
    );
    return (
      !this.closed &&
      physical.some((path) => getProjectIdentityKey(path) === expected)
    );
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    if (this.closed) return null;
    const dbChanged = await this.getDbSessionSummaryIfChanged(
      sessionId,
      projectId,
      cachedMtime,
      cachedSize,
    );
    if (this.closed) return null;
    if (dbChanged === "unchanged") {
      // The session exists in the DB and its row matches the cache. Without
      // this terminal, an unchanged DB session fell through to the file-tree
      // check (no json file for DB sessions) and then a per-session CLI
      // spawn — on every index validation.
      return null;
    }
    if (dbChanged) {
      return dbChanged;
    }
    if (!(await this.mayUseFallback(sessionId))) return null;

    const fileChanged = await this.getFileSessionSummaryIfChanged(
      sessionId,
      projectId,
      cachedMtime,
      cachedSize,
    );
    if (this.closed) return null;
    if (fileChanged) {
      return fileChanged;
    }

    // Legacy CLI sessions: probe freshness from the (shared, cached) session
    // list rather than a per-session `opencode export` spawn — the list row's
    // updated-time is the same signal at 1/Nth the subprocesses. The stored
    // summary matches what listCliSessions builds from the same row.
    const cliSessions = await this.loadCliSessionList();
    const cliRow = cliSessions.find(
      (session) =>
        stringField(session.id) === sessionId &&
        cliListSessionBelongsToProject(session, this.projectPath),
    );
    if (!cliRow) return null;

    const summary = summaryFromCliListSession(cliRow, projectId);
    if (!summary) return null;

    const mtime = Date.parse(summary.updatedAt);
    const size = summary.messageCount;
    if (mtime === cachedMtime && size === cachedSize) {
      return null;
    }

    return { summary, mtime, size };
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    if (this.closed) return null;
    if (await this.dbReader.getSessionRow(sessionId, await this.projectScope))
      return this.closed ? null : this.databasePath;
    if (!(await this.mayUseFallback(sessionId))) return null;
    const stored = await this.readFileSessionJson(sessionId);
    const project = await this.getOpenCodeProjectId();
    return !this.closed && stored?.id === sessionId && project
      ? join(this.storageDir, "session", project, `${sessionId}.json`)
      : null;
  }

  async getNativeSessionRef(
    sessionId: NativeSessionId,
  ): Promise<NativeSessionRef | null> {
    if (this.closed) return null;
    let root: string;
    if (await this.dbReader.getSessionRow(sessionId, await this.projectScope)) {
      root = dirname(this.databasePath);
    } else {
      if (!(await this.mayUseFallback(sessionId))) return null;
      const stored = await this.readFileSessionJson(sessionId);
      if (stored?.id === sessionId) root = dirname(this.storageDir);
      else {
        const exported = await this.loadCliExport(sessionId);
        const id = stringField(exported?.info?.id);
        if (
          !exported ||
          id !== sessionId ||
          !exportBelongsToProject(exported, this.projectPath)
        )
          return null;
        root = dirname(OPENCODE_DB_PATH);
      }
    }
    if (this.closed) return null;
    const native = await resolveNativeSessionRef(
      "opencode",
      root,
      sessionId,
    ).catch(() => null);
    return this.closed ? null : native;
  }

  private async mayUseCli(): Promise<boolean> {
    if (this.closed) return false;
    if (!this.nativeStorageScope) return true;
    const root = await realpath(dirname(OPENCODE_DB_PATH)).catch(() => null);
    return !this.closed && root === this.nativeStorageScope;
  }

  async listSessionFiles(
    _sessionDir: string,
    options?: { activeAfterMs?: number },
  ): Promise<
    { sessionId: string; filePath: string; sharedFilePath?: boolean }[]
  > {
    if (this.closed) return [];
    const out: {
      sessionId: string;
      filePath: string;
      sharedFilePath?: boolean;
    }[] = [];
    const seen = new Set<string>();

    // DB sessions (OpenCode 1.16+) are the primary durable source. Enumerate
    // them straight from the `session` table rather than the CLI `session list`,
    // using the db path as the index anchor (the index then stats nothing
    // per-session; change detection runs through getSessionSummaryIfChanged,
    // which compares the row's time_updated + message count).
    const dbScope = await this.dbReader.resolveProjectScope(
      await this.projectScope,
    );
    const hasDbProject = await this.dbReader.hasProject(dbScope);
    const childIds = await this.collectProviderChildIds(dbScope);
    if (hasDbProject) {
      for (const { id, timeUpdated } of await this.dbReader.listSessionRows(
        dbScope,
      )) {
        if (seen.has(id) || childIds.has(id)) continue;
        if (
          options?.activeAfterMs !== undefined &&
          timeUpdated < options.activeAfterMs
        ) {
          continue;
        }
        out.push({
          sessionId: id,
          filePath: this.databasePath,
          sharedFilePath: true,
        });
        seen.add(id);
      }
    }

    // File-storage sessions: storage/session/{openCodeProjectId}/*.json.
    // These are the bulk of OpenCode sessions. The session index enumerates via
    // this method (not listSessions), so omitting file sessions here meant they
    // never appeared in project listings even though listSessions returns them.
    // Use the session json path as filePath so the index gets per-session mtime.
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (openCodeProjectId) {
      const sessionDir = join(this.storageDir, "session", openCodeProjectId);
      try {
        for (const file of await readdir(sessionDir)) {
          if (!file.endsWith(".json")) continue;
          const sessionId = file.replace(".json", "");
          if (seen.has(sessionId) || childIds.has(sessionId)) continue;
          const stored = await this.readFileSessionJson(sessionId);
          if (stored?.parentID) continue;
          out.push({ sessionId, filePath: join(sessionDir, file) });
          seen.add(sessionId);
        }
      } catch {
        // Session dir missing/unreadable — fall through to CLI sessions.
      }
    }

    // CLI-listed sessions: legacy fallback only. With a 1.16+ DB present the
    // CLI `session list` reads the same store, so enumerating it would just
    // re-spawn the subprocess for rows the DB already returned. Run it only when
    // the DB has no project for this worktree (pre-1.16 / no DB).
    if (!hasDbProject) {
      const cliSessions = await this.loadCliSessionList();
      for (const session of cliSessions) {
        if (!cliListSessionBelongsToProject(session, this.projectPath))
          continue;
        const sessionId = String(session.id);
        if (seen.has(sessionId) || cliListSessionParentId(session)) {
          continue;
        }
        if (options?.activeAfterMs !== undefined) {
          const updatedAt = numberField(session.updated);
          if (updatedAt !== undefined && updatedAt < options.activeAfterMs) {
            continue;
          }
        }
        out.push({
          sessionId,
          filePath: this.databasePath,
          sharedFilePath: true,
        });
        seen.add(sessionId);
      }
    }

    return out;
  }

  getIndexScopeKey(_sessionDir: string): string {
    return JSON.stringify([
      "opencode",
      this.databasePath,
      this.storageDir,
      getProjectIdentityKey(this.projectPath),
    ]);
  }

  private async collectProviderChildIds(
    scope?: OpenCodeProjectScope,
  ): Promise<Set<string>> {
    const ids = new Set(await this.dbReader.listChildSessionIds(scope));
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) return ids;
    const sessionDir = join(this.storageDir, "session", openCodeProjectId);
    try {
      for (const file of await readdir(sessionDir)) {
        if (!file.endsWith(".json")) continue;
        const sessionId = file.replace(/\.json$/, "");
        const stored = await this.readFileSessionJson(sessionId);
        if (stored?.parentID) ids.add(sessionId);
      }
    } catch {
      // Session dir missing/unreadable — DB ids still apply.
    }
    return ids;
  }

  private async listFileProviderChildSessions(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) return [];
    const sessionDir = join(this.storageDir, "session", openCodeProjectId);
    const children: ProviderChildSessionSummary[] = [];
    try {
      for (const file of await readdir(sessionDir)) {
        if (!file.endsWith(".json")) continue;
        const sessionId = file.replace(/\.json$/, "");
        const stored = await this.readFileSessionJson(sessionId);
        if (!stored || stored.parentID !== parentSessionId) continue;
        children.push(
          childSummaryFromFileSession(parentSessionId, sessionId, stored),
        );
      }
    } catch {
      return [];
    }
    return children;
  }

  private async listFileTaskChildMappings(
    parentSessionId: string,
  ): Promise<{ toolUseId: string; agentId: string }[]> {
    const entries = await this.loadSessionMessages(parentSessionId);
    const mappings: { toolUseId: string; agentId: string }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      for (const part of entry.parts) {
        if (part.tool !== "task") continue;
        const agentId = childSessionIdFromStoredTaskPart(part);
        if (!agentId) continue;
        const toolUseIds = [part.callID, part.id].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        );
        for (const toolUseId of toolUseIds) {
          const key = `${toolUseId}\0${agentId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          mappings.push({ toolUseId, agentId });
        }
      }
    }
    return mappings;
  }

  private async readFileSessionJson(
    sessionId: string,
  ): Promise<OpenCodeSessionJson | null> {
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) return null;
    return readFileSessionJson(this.storageDir, openCodeProjectId, sessionId);
  }

  private async listFileSessions(
    projectId: UrlProjectId,
  ): Promise<SessionSummary[]> {
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) {
      return [];
    }

    const summaries: SessionSummary[] = [];
    const sessionDir = join(this.storageDir, "session", openCodeProjectId);

    try {
      const files = await readdir(sessionDir);
      const jsonFiles = files.filter((f) => f.endsWith(".json"));

      for (const file of jsonFiles) {
        const sessionId = file.replace(".json", "");
        const stored = await this.readFileSessionJson(sessionId);
        if (stored?.parentID) continue;
        const summary = await this.getFileSessionSummary(sessionId, projectId);
        if (summary) {
          summaries.push(summary);
        }
      }
    } catch {
      // Directory doesn't exist or not readable
      return [];
    }

    // Sort by updatedAt descending
    summaries.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );

    return summaries;
  }

  private async getFileSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) {
      return null;
    }
    return getFileSessionSummary(
      this.storageDir,
      openCodeProjectId,
      sessionId,
      projectId,
    );
  }

  private async getFileSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const openCodeProjectId = await this.getOpenCodeProjectId();
    if (!openCodeProjectId) {
      return null;
    }

    const sessionPath = join(
      this.storageDir,
      "session",
      openCodeProjectId,
      `${sessionId}.json`,
    );

    try {
      const stats = await stat(sessionPath);
      const mtime = stats.mtimeMs;
      const size = stats.size;

      // If mtime and size match cached values, return null (no change)
      if (mtime === cachedMtime && size === cachedSize) {
        return null;
      }

      // Otherwise parse the file and return { summary, mtime, size }
      const summary = await this.getFileSessionSummary(sessionId, projectId);
      if (!summary) return null;

      return { summary, mtime, size };
    } catch {
      return null;
    }
  }

  /**
   * Load a session straight from `opencode.db` — the authoritative durable
   * source for OpenCode 1.16+ and the only one that does not spawn a subprocess
   * or depend on the (frozen) JSON file tree. Returns null when the DB is
   * absent, the session is not in this project, or sqlite is unavailable
   * (Node < 22.5), so callers fall through to the file-tree and CLI-export
   * readers. The summary always reflects the whole session even when
   * `afterMessageId` pages the returned messages.
   */
  private async loadDbSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
  ): Promise<LoadedSession | null> {
    const row = await this.dbReader.getSessionRow(
      sessionId,
      await this.projectScope,
    );
    // Skip empty sessions (0 messages) so an unstarted session falls through to
    // the same null the file path returns, rather than rendering blank.
    if (!row || row.messageCount === 0) return null;

    const entries = await this.dbReader.loadEntries(sessionId, afterMessageId);
    if (entries === null) return null;

    const summary = await this.buildDbSummary(row, projectId);

    return {
      summary,
      transcriptSnapshotUpdatedAt: dateFromMillis(row.timeUpdated ?? undefined),
      data: {
        provider: "opencode",
        session: { messages: entries },
      },
    };
  }

  private async getDbSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
    scope?: OpenCodeProjectScope,
  ): Promise<SessionSummary | null> {
    const row = await this.dbReader.getSessionRow(
      sessionId,
      scope ?? (await this.projectScope),
    );
    if (!row || row.messageCount === 0) return null;
    return this.buildDbSummary(row, projectId);
  }

  /**
   * Change detection for DB sessions. Unlike the file path (which stats one
   * per-session JSON file), every DB session shares a single `opencode.db`, so
   * the db-file mtime over-triggers. Compare the session row's `time_updated`
   * and message count instead — carried as the index's (mtime, size) pair, the
   * same convention the CLI fallback uses.
   */
  /**
   * DB-row change check. Returns "unchanged" as a terminal answer (the
   * session is in the DB and needs no re-summarize), a changed summary, or
   * null only when the DB cannot answer for this session at all — only then
   * may callers fall through to the file-tree / CLI readers.
   */
  private async getDbSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<
    | { summary: SessionSummary; mtime: number; size: number }
    | "unchanged"
    | null
  > {
    const meta = await this.dbReader.getSessionMeta(
      sessionId,
      await this.projectScope,
    );
    if (!meta) return null;
    // An empty DB session summarizes to nothing; treat it as unchanged
    // rather than "not in the DB" so it never triggers the CLI fallback.
    if (meta.messageCount === 0) return "unchanged";

    if (meta.timeUpdated === cachedMtime && meta.messageCount === cachedSize) {
      return "unchanged";
    }

    const summary = await this.getDbSessionSummary(sessionId, projectId);
    // The row exists but yielded no summary (e.g. deleted mid-read): the DB
    // is still authoritative for this session, so stay terminal.
    if (!summary) return "unchanged";

    return { summary, mtime: meta.timeUpdated, size: meta.messageCount };
  }

  /**
   * Build a SessionSummary from a DB session row plus cheap targeted lookups
   * (first user text for the title fallback; last assistant tokens for context
   * usage), so a summary never loads the full part list.
   */
  private async buildDbSummary(
    row: OpenCodeDbSessionRow,
    projectId: UrlProjectId,
  ): Promise<SessionSummary> {
    const model = canonicalModelId(
      row.model?.providerID,
      row.model?.id ?? row.model?.modelID,
    );

    const dbTitle = row.title?.trim() || null;
    const firstUserText =
      !dbTitle || dbTitle === "Yep Anywhere Session"
        ? await this.dbReader.loadFirstUserText(row.id)
        : null;
    const fullTitle =
      dbTitle && dbTitle !== "Yep Anywhere Session"
        ? dbTitle
        : (firstUserText ?? dbTitle);

    const tokens = await this.dbReader.loadLastAssistantTokens(row.id);

    return {
      id: row.id,
      projectId,
      title: truncateTitle(fullTitle),
      fullTitle,
      createdAt: dateFromMillis(row.timeCreated ?? undefined),
      updatedAt: dateFromMillis(row.timeUpdated ?? undefined),
      messageCount: row.messageCount,
      ownership: { owner: "none" },
      contextUsage: contextUsageFromTokens(tokens ?? undefined, model),
      provider: "opencode",
      model,
    };
  }

  private async listDbSessions(
    projectId: UrlProjectId,
    scope: OpenCodeProjectScope,
  ): Promise<SessionSummary[]> {
    const hasDbProject = await this.dbReader.hasProject(scope);
    if (!hasDbProject) return [];

    const rows = await this.dbReader.listSessionRows(scope);
    const childIds = new Set(await this.dbReader.listChildSessionIds(scope));
    const summaries: SessionSummary[] = [];
    for (const { id } of rows) {
      if (childIds.has(id)) continue;
      const summary = await this.getDbSessionSummary(id, projectId, scope);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  private async listCliSessions(
    projectId: UrlProjectId,
  ): Promise<SessionSummary[]> {
    const sessions = await this.loadCliSessionList();
    const summaries: SessionSummary[] = [];

    for (const session of sessions) {
      if (!cliListSessionBelongsToProject(session, this.projectPath)) continue;
      if (cliListSessionParentId(session)) continue;
      const summary = summaryFromCliListSession(session, projectId);
      if (summary) summaries.push(summary);
    }

    return summaries;
  }

  private async getCliSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const exported = await this.loadCliExport(sessionId);
    if (!exported || !exportBelongsToProject(exported, this.projectPath))
      return null;

    const entries = exportMessagesToEntries(exported);
    if (entries.length === 0) return null;

    return summaryFromExport(exported, entries, projectId);
  }

  private async loadCliSessionList(): Promise<OpenCodeCliListSession[]> {
    if (!(await this.mayUseCli())) return [];
    const cached = cliSessionListCache.get(this.opencodePath);
    if (cached && Date.now() - cached.atMs < OPENCODE_CLI_LIST_CACHE_TTL_MS) {
      return cached.promise;
    }
    const promise = this.spawnCliSessionList();
    cliSessionListCache.set(this.opencodePath, {
      atMs: Date.now(),
      promise,
    });
    return promise;
  }

  private async spawnCliSessionList(): Promise<OpenCodeCliListSession[]> {
    const output = await this.runOpenCodeCli([
      "session",
      "list",
      "--format",
      "json",
      "--max-count",
      String(OPENCODE_CLI_MAX_SESSIONS),
    ]);
    if (!output) return [];

    const parsed = parseJsonOutput(output);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter((value): value is OpenCodeCliListSession => {
      if (!value || typeof value !== "object") return false;
      return Boolean(stringField((value as OpenCodeCliListSession).id));
    });
  }

  private async loadCliExport(
    sessionId: string,
  ): Promise<OpenCodeExport | null> {
    // Only `ses_*` ids export; others would spawn the CLI on each lookup miss.
    if (!sessionId.startsWith("ses_")) return null;
    const output = await this.runOpenCodeCli(["export", sessionId]);
    if (!output) return null;
    const parsed = parseJsonOutput(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as OpenCodeExport;
  }

  private async runOpenCodeCli(args: string[]): Promise<string | null> {
    if (!(await this.mayUseCli())) return null;
    // Capture stdout into a real file fd, not a pipe. `opencode` is a Bun
    // binary that drops buffered piped stdout on process.exit() once it
    // exceeds the kernel pipe buffer, so large `export` JSON was truncated
    // mid-string (execFile) and failed to parse — blanking session reload.
    // A regular file fd is lossless. See topics/opencode-backend.md
    // "Durable Storage Format".
    const tmpFile = join(
      tmpdir(),
      `ya-opencode-${process.pid}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}.json`,
    );
    let handle: FileHandle | undefined;
    try {
      handle = await open(tmpFile, "w");
    } catch {
      return null;
    }

    try {
      if (this.closed) return null;
      const fd = handle.fd;
      const exitedOk = await new Promise<boolean>((resolve) => {
        const child = spawn(this.opencodePath, args, {
          cwd: this.projectPath,
          stdio: ["ignore", fd, "ignore"],
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(false);
        }, OPENCODE_CLI_TIMEOUT_MS);
        child.on("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
      });

      await handle.close();
      handle = undefined;

      if (!exitedOk) return null;
      return await readFile(tmpFile, "utf8");
    } catch {
      return null;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await unlink(tmpFile).catch(() => {});
    }
  }

  async listProviderChildSessions(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    if (this.closed || !(await this.mayUseFallback(parentSessionId))) return [];
    const children = await this.listDbChildren(parentSessionId);
    const listed = new Set(children.map((child) => child.id));
    const scope = await this.projectScope;
    for (const child of await this.listFileProviderChildSessions(
      parentSessionId,
    )) {
      if (listed.has(child.id)) continue;
      // Its transcript would come from the database, which says otherwise.
      const row = await this.dbReader.getSessionRow(child.id, scope);
      if (!row?.messageCount) children.push(child);
    }
    return sortProviderChildSessions(children);
  }

  private async listDbChildren(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    const scope = await this.dbReader.resolveProjectScope(
      await this.projectScope,
    );
    if (!(await this.dbReader.hasProject(scope))) return [];
    const rows = await this.dbReader.listChildSessionRows(
      scope,
      parentSessionId,
    );
    return rows.map((row) => childSummaryFromDbRow(parentSessionId, row));
  }

  async getAgentMappings(
    parentSessionId?: string,
  ): Promise<{ toolUseId: string; agentId: string }[]> {
    if (
      this.closed ||
      !parentSessionId ||
      !(await this.mayUseFallback(parentSessionId))
    )
      return [];
    const byToolUseId = new Map<string, string>();
    for (const mapping of await this.dbReader.listTaskChildMappings(
      parentSessionId,
    )) {
      byToolUseId.set(mapping.toolUseId, mapping.agentId);
    }
    for (const mapping of await this.listFileTaskChildMappings(
      parentSessionId,
    )) {
      if (!byToolUseId.has(mapping.toolUseId)) {
        byToolUseId.set(mapping.toolUseId, mapping.agentId);
      }
    }
    return [...byToolUseId.entries()].map(([toolUseId, agentId]) => ({
      toolUseId,
      agentId,
    }));
  }

  async getAgentSession(
    agentId: string,
    parentSessionId?: string,
  ): ReturnType<ISessionReader["getAgentSession"]> {
    if (this.closed) return null;
    const projectId = encodeProjectId(this.projectPath);
    const fromDb = await this.loadDbSession(agentId, projectId);
    if (parentSessionId) {
      if (!(await this.mayUseFallback(parentSessionId))) return null;
      // Parentage is judged in the store the transcript is read from: the
      // database, the older JSON files and a CLI export can disagree.
      if (
        fromDb &&
        !(await this.listDbChildren(parentSessionId)).some(
          (child) => child.id === agentId,
        )
      )
        return null;
    }
    const loaded =
      fromDb ??
      (await this.loadSessionOutsideDb(agentId, projectId, {
        childOf: parentSessionId,
      }));
    if (!loaded) return null;
    const session = normalizeSession(loaded);
    return {
      messages: session.messages.map((message) => ({
        ...message,
        isSubagent: true,
      })),
      status: session.messages.length > 0 ? "completed" : "pending",
    };
  }

  /**
   * Load all messages for a session, optionally after a specific message ID.
   */
  private async loadSessionMessages(
    sessionId: string,
    afterMessageId?: string,
  ): Promise<OpenCodeSessionEntry[]> {
    if (this.closed) return [];
    return loadSessionMessages(this.storageDir, sessionId, afterMessageId);
  }
}

/**
 * OpenCode fills an assistant row in place until it records `time.completed`.
 * While YA's own turn streams that row live, the partial durable copy would
 * shadow the stream, and an `afterMessageId` catch-up never returns it again.
 * Only the trailing row is omitted: a killed turn leaves its row unfinished
 * for good, and it reappears once no owned turn is in progress.
 */
function withoutUnfinishedAssistantTail(loaded: LoadedSession): LoadedSession {
  if (loaded.data.provider !== "opencode") return loaded;
  const entries = loaded.data.session.messages;
  const tail = entries.at(-1)?.message;
  if (tail?.role !== "assistant" || tail.time?.completed !== undefined) {
    return loaded;
  }
  return {
    ...loaded,
    data: {
      ...loaded.data,
      session: { ...loaded.data.session, messages: entries.slice(0, -1) },
    },
  };
}
