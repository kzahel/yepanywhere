import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapConcurrent } from "../../lib/mapConcurrent.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogAdapterScan,
  SessionCatalogRow,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import {
  type OpenCodeDbCatalog,
  type OpenCodeDbCatalogRow,
  OpenCodeDbReader,
} from "../opencode-db-reader.js";
import { OPENCODE_DB_PATH, OPENCODE_STORAGE_DIR } from "../opencode-reader.js";
import {
  AcceptedStoreIndex,
  SessionFiles,
  byCodeUnit,
  claimsOf,
  firstOf,
  foldCase,
  reportedFiles,
} from "./accepted-store-index.js";
import {
  CATALOG_READ_CONCURRENCY,
  NativeStorePaths,
  nameOnDisk,
  physicalPath,
  samePath,
} from "./native-store-paths.js";
import {
  catalogProjectIdentity,
  buildCatalogRow,
  fileSourceVersion,
  isWithinScanMode,
} from "./row.js";

/**
 * OpenCode hides project membership behind an opaque project id, so a
 * per-project caller has to read every `project/*.json` (or query the DB) just
 * to learn its own id before it can list anything. This adapter reads the
 * worktree map once and enumerates both stores in one pass.
 *
 * Both stores are read because they hold different eras: 1.16+ writes the
 * SQLite database, and the frozen JSON file tree still holds pre-1.16 history.
 * The database wins on conflict — it is the authoritative store where both
 * describe the same session. The `opencode` CLI is deliberately not consulted:
 * a catalog pass must not spawn a subprocess per generation.
 */
export interface OpenCodeCatalogAdapterOptions {
  storageDir?: string;
  databasePath?: string;
}

interface OpenCodeProjectJson {
  id?: unknown;
  worktree?: unknown;
}

interface OpenCodeSessionJson {
  id?: unknown;
  title?: unknown;
  parentID?: unknown;
  time?: { created?: unknown; updated?: unknown };
}

/** What the published rows of a store were made from. */
export interface OpenCodeStoreIndex {
  /**
   * Every id the database held when last read: the digest of a listed
   * session, or null for one it hides. Either supersedes a legacy file.
   */
  database: Map<string, string | null>;
  /** The database could not be read, and is due with the next change. */
  databaseUnread: boolean;
  /** Worktrees by legacy project id. */
  worktrees: ReadonlyMap<string, string>;
  /**
   * Legacy top-level sessions by `<project>/<file>.json`, with those the
   * database supersedes: such a file is listed again once its row is gone.
   */
  files: SessionFiles;
}

interface OpenCodeFileSession {
  id: string;
  row: SessionCatalogRow;
}

/** What a set of changed paths can affect. */
interface OpenCodeChange {
  database: boolean;
  /** `<project>/<file>.json` of each changed legacy session. */
  files: Set<string>;
}

/** The database's name, given it or one of its SQLite sidecars. */
const databaseName = (path: string) =>
  path.replace(/-(?:wal|shm|journal)$/, "");

/** Compares a row with the one published, without keeping either. */
const databaseDigest = (session: OpenCodeDbCatalogRow) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        session.worktree,
        session.directory,
        session.title,
        session.timeCreated,
        session.timeUpdated,
      ]),
    )
    .digest("base64");

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asEpochMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export class OpenCodeSessionCatalogAdapter
  implements NativeSessionCatalogAdapter
{
  readonly catalogFamily = "opencode" as const;
  readonly storeKey: string;
  private readonly databasePath: string;
  private readonly paths: NativeStorePaths;
  private physicalDatabase?: Promise<string>;

  constructor(
    options: OpenCodeCatalogAdapterOptions = {},
    private readonly known = new AcceptedStoreIndex<OpenCodeStoreIndex>(),
    /** Set for a scan of only what these paths changed. */
    private readonly changedPaths?: ReadonlySet<string>,
  ) {
    this.storeKey = options.storageDir ?? OPENCODE_STORAGE_DIR;
    this.databasePath = options.databasePath ?? OPENCODE_DB_PATH;
    this.paths = new NativeStorePaths(this.storeKey);
  }

  forChangedPaths(paths: ReadonlySet<string>): OpenCodeSessionCatalogAdapter {
    return new OpenCodeSessionCatalogAdapter(
      { storageDir: this.storeKey, databasePath: this.databasePath },
      this.known,
      paths,
    );
  }

  /** The database is beside the legacy tree this store is keyed by. */
  async ownsPath(path: string): Promise<boolean> {
    return (
      (await this.isDatabaseFile(path)) ||
      (await this.paths.locate(path)) !== undefined
    );
  }

  private async isDatabaseFile(path: string): Promise<boolean> {
    const name = databaseName(path);
    if (samePath(name, this.databasePath)) return true;
    this.physicalDatabase ??= physicalPath(this.databasePath);
    const physical = await this.physicalDatabase;
    if (samePath(name, physical)) return true;
    // Every store's changes are offered here; few need resolving.
    const file = basename(name).toLowerCase();
    return (
      (file === basename(physical).toLowerCase() ||
        file === basename(this.databasePath).toLowerCase()) &&
      // A deleted file cannot say how it was spelled, and reading the
      // database for another of that name does no harm.
      samePath((await physicalPath(name)).toLowerCase(), physical.toLowerCase())
    );
  }

  /** None when a change can affect sessions it does not name. */
  private async classify(
    paths: ReadonlySet<string>,
  ): Promise<OpenCodeChange | undefined> {
    const change: OpenCodeChange = { database: false, files: new Set() };
    for (const path of paths) {
      if (await this.isDatabaseFile(path)) {
        change.database = true;
        continue;
      }
      const parts = await this.paths.locate(path);
      if (!parts) continue;
      const [, project, file] = parts;
      const kind = parts[0]?.toLowerCase();
      if (kind === undefined) return undefined;
      if (kind === "project") {
        if (project === "global.json") continue;
        if (project === undefined || project.toLowerCase().endsWith(".json"))
          return undefined;
      } else if (kind === "session") {
        if (project === undefined || file === undefined) return undefined;
        if (parts.length === 3 && file.toLowerCase().endsWith(".json"))
          change.files.add(join(project, file));
      }
      // Messages and parts are no part of a catalog row.
    }
    return change;
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const change =
      this.changedPaths && (await this.classify(this.changedPaths));
    if (change && !change.database && !change.files.size)
      return {
        sourceVersion: String(context.targetGeneration),
        partial: true,
        rows: [],
      };
    // The scope a session's own reader gives it. The tree may itself be a
    // link out of there, so the index is for where that leads as well.
    const scope = await physicalPath(dirname(this.storeKey));
    const store = JSON.stringify([
      scope,
      await physicalPath(this.storeKey),
      this.databasePath,
      await physicalPath(this.databasePath),
    ]);
    const known = this.known.get(context, store);
    return change && known && context.mode.kind === "complete"
      ? this.scanChanged(context, scope, store, known, change)
      : this.scanAll(context, scope, store, known);
  }

  private async scanChanged(
    context: SessionCatalogScanContext,
    scope: string,
    store: string,
    known: OpenCodeStoreIndex,
    change: OpenCodeChange,
  ): Promise<SessionCatalogAdapterScan> {
    const reported = await reportedFiles(
      this.listedNames(change.files, known.worktrees),
      known.files,
      async (file) => {
        const name = await nameOnDisk(join(this.storeKey, "session", file));
        // Any case can be reported, but a whole scan lists only this one.
        return name?.endsWith(".json") ? join(dirname(file), name) : undefined;
      },
      context.signal,
    );
    if (!reported) return this.scanAll(context, scope, store, known);
    const catalog =
      change.database || known.databaseUnread
        ? await this.readDatabase()
        : undefined;
    const readFiles = (files: Iterable<readonly [string, boolean]>) =>
      mapConcurrent(
        [...files],
        CATALOG_READ_CONCURRENCY,
        async ([file, exists]) => {
          const session = exists
            ? await this.readFileSession(context, scope, known.worktrees, file)
            : undefined;
          return [
            file,
            session === "outside-mode" ? undefined : session,
          ] as const;
        },
        context.signal,
      );
    const read = new Map(await readFiles(reported));

    // Ids whose row may now differ, or come from another place or none.
    const affected = new Set<string>();
    const changedFiles = new Map<string, string | undefined>();
    for (const [file, session] of read) {
      changedFiles.set(file, session?.id);
      const before = known.files.idOf(file);
      if (before !== undefined) affected.add(before);
      if (session) affected.add(session.id);
    }
    /** Changed database facts; undefined for a session it no longer holds. */
    const databaseChanges = new Map<string, string | null | undefined>();
    const databaseSessions =
      catalog?.state === "read" ? catalog.sessions : undefined;
    if (databaseSessions) {
      for (const [id, session] of databaseSessions) {
        const digest = session && databaseDigest(session);
        if (known.database.get(id) !== digest) databaseChanges.set(id, digest);
      }
      for (const id of known.database.keys())
        if (!databaseSessions.has(id)) databaseChanges.set(id, undefined);
    }
    for (const id of databaseChanges.keys()) affected.add(id);

    const changedClaims = claimsOf(changedFiles);
    const databaseRows: OpenCodeDbCatalogRow[] = [];
    const removed: string[] = [];
    /** Legacy sessions to list, by file. */
    const listedFiles = new Map<string, string>();
    for (const id of affected) {
      const databaseBefore = known.database.get(id);
      const database = databaseChanges.has(id)
        ? databaseChanges.get(id)
        : databaseBefore;
      const fileBefore =
        databaseBefore === undefined
          ? firstOf(known.files.claims.get(id))
          : undefined;
      const file =
        database === undefined
          ? firstOf(known.files.claims.after(id, changedFiles, changedClaims))
          : undefined;
      if (database) {
        const session = databaseChanges.has(id) && databaseSessions?.get(id);
        if (session) databaseRows.push(session);
      } else if (file !== undefined) {
        if (file !== fileBefore || read.has(file)) listedFiles.set(file, id);
      } else if (databaseBefore || fileBefore !== undefined) removed.push(id);
    }
    const revived = await readFiles(
      [...listedFiles.keys()]
        .filter((file) => !read.has(file))
        .map((file) => [file, true]),
    );
    for (const [file, session] of revived) {
      // It changed since the index was accepted, unreported.
      if (session?.id !== listedFiles.get(file))
        return this.scanAll(context, scope, store, known);
      read.set(file, session);
    }
    const rows = [
      ...(await this.databaseRows(context, databaseRows)).values(),
      ...[...listedFiles.keys()].flatMap((file) => read.get(file)?.row ?? []),
    ];
    context.signal.throwIfAborted();
    return {
      sourceVersion: String(context.targetGeneration),
      partial: true,
      rows,
      metrics: { fileSessionsSeen: read.size, rows: rows.length },
      removed: removed.map((sessionId) => ({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId,
      })),
      accepted: this.known.advancing(known, () => {
        if (catalog) known.databaseUnread = catalog.state === "unreadable";
        for (const [id, digest] of databaseChanges)
          if (digest === undefined) known.database.delete(id);
          else known.database.set(id, digest);
        for (const [file, id] of changedFiles) known.files.set(file, id);
      }),
    };
  }

  /** Reported files under the names a listing of their project gives them. */
  private listedNames(
    files: ReadonlySet<string>,
    worktrees: ReadonlyMap<string, string>,
  ): Set<string> {
    const names = new Set<string>();
    for (const file of files) {
      const project = dirname(file);
      // A listing goes by the descriptor's spelling of the project.
      const projects = worktrees.has(project)
        ? [project]
        : [...worktrees.keys()].filter(
            (other) => foldCase(other) === foldCase(project),
          );
      for (const other of projects) names.add(join(other, basename(file)));
    }
    return names;
  }

  private async scanAll(
    context: SessionCatalogScanContext,
    scope: string,
    store: string,
    known: OpenCodeStoreIndex | undefined,
  ): Promise<SessionCatalogAdapterScan> {
    const catalog = await this.readDatabase();
    // The published rows leave out what the database hides. Without an index,
    // as after a restart, a legacy file could be such a session's, so none is
    // listed anew until the database is read.
    if (catalog.state === "unreadable" && !known) {
      const rows = context.publishedRows?.() ?? [];
      return {
        sourceVersion: String(context.targetGeneration),
        rows: rows.map((row) => ({ ...row })),
        metrics: { databaseUnreadable: 1, rows: rows.length },
        accepted: this.known.replacing(store, undefined),
      };
    }
    const { rows, database } =
      catalog.state === "read"
        ? {
            rows: await this.databaseRows(context, catalog.sessions.values()),
            database: new Map(
              [...catalog.sessions].map(([id, session]) => [
                id,
                session && databaseDigest(session),
              ]),
            ),
          }
        : {
            rows: this.publishedDatabaseRows(context),
            database: new Map(known?.database),
          };
    let skippedByMode = 0;
    if (catalog.state === "read")
      for (const session of catalog.sessions.values())
        if (session && !rows.has(session.id)) skippedByMode += 1;

    const worktrees = await this.readProjectWorktrees(context);
    // The first of several files claiming one id is listed, so their order
    // must not be the filesystem's.
    const paths = (
      await mapConcurrent(
        [...worktrees.keys()],
        CATALOG_READ_CONCURRENCY,
        async (project) =>
          (
            await readdir(join(this.storeKey, "session", project)).catch(
              () => [],
            )
          )
            .filter((file) => file.endsWith(".json"))
            .map((file) => join(project, file)),
        context.signal,
      )
    )
      .flat()
      .sort(byCodeUnit);
    const read = await mapConcurrent(
      paths,
      CATALOG_READ_CONCURRENCY,
      (file) => this.readFileSession(context, scope, worktrees, file),
      context.signal,
    );
    const files = new SessionFiles();
    for (const [index, session] of read.entries()) {
      if (session === "outside-mode") skippedByMode += 1;
      if (!session || session === "outside-mode") continue;
      files.set(paths[index]!, session.id);
      if (!rows.has(session.id) && !database.has(session.id))
        rows.set(session.id, session.row);
    }

    let newestMs = 0;
    for (const row of rows.values())
      newestMs = Math.max(newestMs, Date.parse(row.updatedAt));
    return {
      sourceVersion: `${worktrees.size}:${rows.size}:${newestMs}`,
      rows: [...rows.values()],
      metrics: {
        projectsRead: worktrees.size,
        databaseRows: catalog.state === "read" ? catalog.sessions.size : 0,
        databaseUnreadable: catalog.state === "unreadable" ? 1 : 0,
        fileSessionsSeen: paths.length,
        skippedByMode,
        rows: rows.size,
      },
      accepted: this.known.replacing(
        store,
        context.mode.kind === "complete"
          ? {
              database,
              databaseUnread: catalog.state === "unreadable",
              worktrees,
              files,
            }
          : undefined,
      ),
    };
  }

  private async readDatabase(): Promise<OpenCodeDbCatalog> {
    const reader = new OpenCodeDbReader(this.databasePath);
    try {
      return await reader.readCatalog();
    } finally {
      // Catalogue adapters are finite publications, not native handle owners.
      reader.close();
    }
  }

  /** The database's rows as last published, for one that cannot now be read. */
  private publishedDatabaseRows(context: SessionCatalogScanContext) {
    const rows = new Map<string, SessionCatalogRow>();
    for (const row of context.publishedRows?.() ?? [])
      if (
        row.location.kind === "database" &&
        isWithinScanMode(context.mode, Date.parse(row.updatedAt))
      )
        rows.set(row.sessionId, { ...row });
    return rows;
  }

  /** Rows for the database's listed sessions that the scan mode admits. */
  private async databaseRows(
    context: SessionCatalogScanContext,
    sessions: Iterable<OpenCodeDbCatalogRow | null>,
  ): Promise<Map<string, SessionCatalogRow>> {
    const rows = new Map<string, SessionCatalogRow>();
    let scope: string | undefined;
    const directories = new Map<string, Promise<string>>();
    const physicalDirectory = (path: string) => {
      let value = directories.get(path);
      if (!value) {
        value = realpath(path).catch(() => path);
        directories.set(path, value);
      }
      return value;
    };
    for (const session of sessions) {
      context.signal.throwIfAborted();
      if (!session || !isWithinScanMode(context.mode, session.timeUpdated))
        continue;
      scope ??= await physicalPath(dirname(this.databasePath));
      rows.set(session.id, {
        ...buildCatalogRow({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId: session.id,
          projectPath: session.worktree,
          updatedAtMs: session.timeUpdated,
          createdAtMs: session.timeCreated ?? undefined,
          title: session.title,
          fidelity: "head",
          // time_updated moves on every message, so it is the exact identity
          // a retained projection of this session stays valid for.
          sourceVersion: `db:${session.timeUpdated}`,
          location: {
            kind: "database",
            path: this.databasePath,
            recordId: session.id,
          },
        }),
        nativeStorageScope: scope,
        nativeDirectoryProjectId: catalogProjectIdentity(
          await physicalDirectory(session.directory),
        ).projectId,
      });
    }
    return rows;
  }

  /** Reads the legacy top-level session `<project>/<file>.json`. */
  private async readFileSession(
    context: SessionCatalogScanContext,
    scope: string,
    worktrees: ReadonlyMap<string, string>,
    file: string,
  ): Promise<OpenCodeFileSession | "outside-mode" | undefined> {
    // Without a descriptor nothing says whose it is. Once one is written,
    // the change to it reads the whole store.
    const worktree = worktrees.get(dirname(file));
    if (worktree === undefined) return undefined;
    const path = join(this.storeKey, "session", file);
    const stats = await stat(path).catch(() => undefined);
    if (!stats) return undefined;
    if (!isWithinScanMode(context.mode, stats.mtimeMs)) return "outside-mode";
    let session: OpenCodeSessionJson | null;
    try {
      session = JSON.parse(await readFile(path, "utf-8"));
    } catch {
      return undefined;
    }
    if (!session || asString(session.parentID)) return undefined;
    const updatedAtMs =
      asEpochMs(session.time?.updated) ??
      asEpochMs(session.time?.created) ??
      stats.mtimeMs;
    if (!isWithinScanMode(context.mode, updatedAtMs)) return "outside-mode";
    const id = asString(session.id) ?? basename(file, ".json");
    return {
      id,
      row: {
        ...buildCatalogRow({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId: id,
          projectPath: worktree,
          updatedAtMs,
          createdAtMs: asEpochMs(session.time?.created),
          title: asString(session.title) ?? null,
          fidelity: "head",
          sourceVersion: fileSourceVersion(stats.mtimeMs, stats.size),
          location: { kind: "file", path },
        }),
        nativeStorageScope: scope,
      },
    };
  }

  /** The opaque-project-id to worktree map, read once for the whole install. */
  private async readProjectWorktrees(
    context: SessionCatalogScanContext,
  ): Promise<Map<string, string>> {
    const files = await readdir(join(this.storeKey, "project")).catch(() => []);
    const projects = await mapConcurrent(
      files.filter((file) => file.endsWith(".json") && file !== "global.json"),
      CATALOG_READ_CONCURRENCY,
      (file) => this.readProject(file),
      context.signal,
    );
    const worktrees = new Map<string, string>();
    for (const project of projects)
      if (project) worktrees.set(project.id, project.worktree);
    return worktrees;
  }

  /** None for an unreadable descriptor, rather than failing the pass. */
  private async readProject(
    file: string,
  ): Promise<{ id: string; worktree: string } | undefined> {
    try {
      const project: OpenCodeProjectJson = JSON.parse(
        await readFile(join(this.storeKey, "project", file), "utf-8"),
      );
      const worktree = asString(project.worktree);
      return worktree === undefined
        ? undefined
        : { id: asString(project.id) ?? basename(file, ".json"), worktree };
    } catch {
      return undefined;
    }
  }
}
