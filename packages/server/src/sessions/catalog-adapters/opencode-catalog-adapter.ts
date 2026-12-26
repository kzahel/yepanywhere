import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapConcurrent } from "../../lib/mapConcurrent.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogAdapterScan,
  SessionCatalogRow,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import { OpenCodeDbReader } from "../opencode-db-reader.js";
import { OPENCODE_DB_PATH, OPENCODE_STORAGE_DIR } from "../opencode-reader.js";
import {
  CATALOG_READ_CONCURRENCY,
  NativeStorePaths,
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

/** What the last scan of a store found, beyond the rows it published. */
interface OpenCodeStoreFacts {
  databaseIds: ReadonlySet<string>;
  /**
   * Legacy top-level sessions by `<project>/<file>.json`, with those the
   * database supersedes: such a file is listed again once its row is gone.
   */
  files: Map<string, string>;
}

/**
 * Keys are configured stores, normally one. Each full scan replaces its
 * store's entry, which holds one id for each session in the database and each
 * file in the frozen legacy tree. A store with none is read whole.
 */
const openCodeStores = new Map<string, OpenCodeStoreFacts>();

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

/** The database's own name for it or one of its SQLite sidecars. */
const databaseName = (path: string) =>
  path.replace(/-(?:wal|shm|journal)$/, "");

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
  private physicalDatabase?: Promise<ReadonlySet<string>>;

  constructor(
    options: OpenCodeCatalogAdapterOptions = {},
    /** Set for a scan of only what these paths changed. */
    private readonly changed?: {
      paths: ReadonlySet<string>;
      previousRows: readonly Readonly<SessionCatalogRow>[];
    },
  ) {
    this.storeKey = options.storageDir ?? OPENCODE_STORAGE_DIR;
    this.databasePath = options.databasePath ?? OPENCODE_DB_PATH;
    this.paths = new NativeStorePaths(this.storeKey);
  }

  forChangedPaths(
    paths: ReadonlySet<string>,
    previousRows: readonly Readonly<SessionCatalogRow>[] = [],
  ): OpenCodeSessionCatalogAdapter {
    return new OpenCodeSessionCatalogAdapter(
      { storageDir: this.storeKey, databasePath: this.databasePath },
      { paths, previousRows },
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
    if (name === this.databasePath) return true;
    this.physicalDatabase ??= Promise.all([
      realpath(dirname(this.databasePath)).then(
        (directory) => join(directory, basename(this.databasePath)),
        () => this.databasePath,
      ),
      realpath(this.databasePath).catch(() => this.databasePath),
    ]).then((names) => new Set(names));
    const physical = await this.physicalDatabase;
    return (
      physical.has(name) || physical.has(await realpath(name).catch(() => name))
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
      const [kind, project, file] = parts;
      if (kind === undefined) return undefined;
      if (kind === "project") {
        if (project === "global.json") continue;
        if (project === undefined || project.endsWith(".json"))
          return undefined;
      } else if (kind === "session") {
        if (project === undefined || file === undefined) return undefined;
        if (parts.length === 3 && file.endsWith(".json"))
          change.files.add(join(project, file));
      }
      // Messages and parts are no part of a catalog row.
    }
    return change;
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    return (await this.scanChanged(context)) ?? this.scanAll(context);
  }

  /** None when the changed files alone cannot settle the catalog. */
  private async scanChanged(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan | undefined> {
    const known = openCodeStores.get(this.storeKey);
    if (!this.changed || !known || context.mode.kind !== "complete")
      return undefined;
    const change = await this.classify(this.changed.paths);
    if (!change) return undefined;
    const partial = {
      sourceVersion: String(context.targetGeneration),
      partial: true,
    };
    if (!change.database && !change.files.size) return { ...partial, rows: [] };

    const { rows } = await this.readDatabaseRows(context);
    // The reader answers an unreadable database with no rows, so none where
    // there were some is left to a full scan.
    if (!rows.size && known.databaseIds.size) return undefined;

    const readFiles = this.fileReader(context);
    const read = await mapConcurrent(
      [...change.files],
      CATALOG_READ_CONCURRENCY,
      async (file) => [file, await readFiles(file)] as const,
      context.signal,
    );
    const files = new Map(known.files);
    const fileRows = new Map<string, SessionCatalogRow>();
    // Ids whose row may now come from another place, or from none.
    const unsettled = new Set<string>();
    for (const [file, session] of read) {
      // Without its own descriptor, only all of them say whose it is.
      if (session === "unknown-project") return undefined;
      const before = files.get(file);
      if (before !== undefined) unsettled.add(before);
      if (session && session !== "outside-mode") {
        files.set(file, session.id);
        fileRows.set(file, session.row);
        unsettled.add(session.id);
      } else files.delete(file);
    }
    for (const id of known.databaseIds) if (!rows.has(id)) unsettled.add(id);
    const changedFiles = new Set(
      [...change.files].map((file) => join(this.storeKey, "session", file)),
    );
    for (const row of this.changed.previousRows)
      if (
        row.catalogFamily === this.catalogFamily &&
        row.storeKey === this.storeKey &&
        (row.location.kind === "database" ||
          (row.location.kind === "file" && changedFiles.has(row.location.path)))
      )
        unsettled.add(row.sessionId);
    for (const id of rows.keys()) unsettled.delete(id);

    const claims = new Map<string, string>();
    for (const [file, id] of files) {
      if (!unsettled.has(id)) continue;
      // Two files claim this id; the walk's order elects one.
      if (claims.has(id)) return undefined;
      claims.set(id, file);
    }
    for (const [id, file] of claims) {
      const session = fileRows.has(file) ? undefined : await readFiles(file);
      if (session === "unknown-project" || session === "outside-mode")
        return undefined;
      const row = fileRows.get(file) ?? session?.row;
      // It changed since the last scan, unreported.
      if (row?.sessionId !== id) return undefined;
      rows.set(id, row);
      unsettled.delete(id);
    }
    context.signal.throwIfAborted();
    openCodeStores.set(this.storeKey, {
      databaseIds: new Set(
        [...rows.values()]
          .filter((row) => row.location.kind === "database")
          .map((row) => row.sessionId),
      ),
      files,
    });
    return {
      ...partial,
      rows: [...rows.values()],
      metrics: { fileSessionsSeen: change.files.size, rows: rows.size },
      removed: [...unsettled].map((sessionId) => ({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId,
      })),
    };
  }

  private async scanAll(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const database = await this.readDatabaseRows(context);
    const { rows } = database;
    const databaseIds = new Set(rows.keys());
    let { skippedByMode } = database;

    const worktrees = await this.readProjectWorktrees(context);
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
    ).flat();
    const readFiles = this.fileReader(context, worktrees);
    const read = await mapConcurrent(
      paths,
      CATALOG_READ_CONCURRENCY,
      readFiles,
      context.signal,
    );
    const files = new Map<string, string>();
    for (const [index, session] of read.entries()) {
      if (session === "outside-mode") skippedByMode += 1;
      if (!session || typeof session === "string") continue;
      files.set(paths[index]!, session.id);
      if (!rows.has(session.id)) rows.set(session.id, session.row);
    }
    if (context.mode.kind === "complete")
      openCodeStores.set(this.storeKey, { databaseIds, files });

    let newestMs = 0;
    for (const row of rows.values())
      newestMs = Math.max(newestMs, Date.parse(row.updatedAt));
    return {
      sourceVersion: `${worktrees.size}:${rows.size}:${newestMs}`,
      rows: [...rows.values()],
      metrics: {
        projectsRead: worktrees.size,
        databaseRows: database.databaseRows,
        fileSessionsSeen: paths.length,
        skippedByMode,
        rows: rows.size,
      },
    };
  }

  /** Every top-level session the database holds, in one off-loop query. */
  private async readDatabaseRows(context: SessionCatalogScanContext) {
    const rows = new Map<string, SessionCatalogRow>();
    let skippedByMode = 0;
    const scope = await realpath(dirname(this.databasePath)).catch(
      () => undefined,
    );
    const directories = new Map<string, Promise<string>>();
    const physicalDirectory = (path: string) => {
      let value = directories.get(path);
      if (!value) {
        value = realpath(path).catch(() => path);
        directories.set(path, value);
      }
      return value;
    };
    const dbReader = new OpenCodeDbReader(this.databasePath);
    let childIds: Set<string>;
    let dbRows: Awaited<ReturnType<OpenCodeDbReader["listAllSessionRows"]>>;
    try {
      childIds = new Set(await dbReader.listChildSessionIds());
      dbRows = await dbReader.listAllSessionRows();
    } finally {
      // Catalogue adapters are finite publications, not native handle owners.
      dbReader.close();
    }
    for (const row of dbRows) {
      context.signal.throwIfAborted();
      const updatedAtMs = row.timeUpdated ?? row.timeCreated;
      if (updatedAtMs === null || updatedAtMs === undefined) continue;
      if (childIds.has(row.id)) continue;
      if (!isWithinScanMode(context.mode, updatedAtMs)) {
        skippedByMode += 1;
        continue;
      }
      rows.set(row.id, {
        ...buildCatalogRow({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId: row.id,
          projectPath: row.worktree,
          updatedAtMs,
          createdAtMs: row.timeCreated ?? undefined,
          title: row.title,
          fidelity: "head",
          // time_updated moves on every message, so it is the exact identity
          // a retained projection of this session stays valid for.
          sourceVersion: `db:${updatedAtMs}`,
          location: {
            kind: "database",
            path: this.databasePath,
            recordId: row.id,
          },
        }),
        ...(scope ? { nativeStorageScope: scope } : {}),
        nativeDirectoryProjectId: catalogProjectIdentity(
          await physicalDirectory(row.directory),
        ).projectId,
      });
    }
    return { rows, skippedByMode, databaseRows: dbRows.length };
  }

  /**
   * Reads legacy sessions by `<project>/<file>.json`, against the whole
   * worktree map or else only each file's own project descriptor.
   */
  private fileReader(
    context: SessionCatalogScanContext,
    worktrees?: ReadonlyMap<string, string>,
  ) {
    const scope = realpath(dirname(this.storeKey)).catch(() => undefined);
    const descriptors = new Map<string, Promise<string | undefined>>();
    const worktreeOf = (project: string) => {
      if (worktrees) return worktrees.get(project);
      let worktree = descriptors.get(project);
      if (!worktree) {
        worktree = this.readProject(`${project}.json`).then((descriptor) =>
          descriptor?.id === project ? descriptor.worktree : undefined,
        );
        descriptors.set(project, worktree);
      }
      return worktree;
    };
    return async (
      file: string,
    ): Promise<
      OpenCodeFileSession | "outside-mode" | "unknown-project" | undefined
    > => {
      const project = dirname(file);
      // OpenCode's scratch project is not a worktree; it lists nothing.
      if (project === "global") return undefined;
      const worktree = await worktreeOf(project);
      if (worktree === undefined) return "unknown-project";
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
      const nativeStorageScope = await scope;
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
          ...(nativeStorageScope ? { nativeStorageScope } : {}),
        },
      };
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
