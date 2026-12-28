import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, isAbsolute } from "node:path";
import { parseNativeSessionId } from "@yep-anywhere/shared";
import { SqliteStatementCeilingError } from "../../storage/sqlite.js";
import type { ProjectScanner } from "../../projects/scanner.js";
import type { Project } from "../../supervisor/types.js";
import { createCodexRolloutPathMapper } from "../codex-thread-index.js";
import {
  newCodexFile,
  sameCodexArrival,
  type AddedFile,
} from "./codex-catalog-arrival.js";
import {
  getCodexRolloutActivityTimeMs,
  plainCodexRolloutPath,
} from "../../utils/codexRolloutFiles.js";
import { buildProviderProjectCatalog } from "../../routes/provider-catalog.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "../../routes/session-provider-resolution.js";
import {
  getSessionSources,
  type SessionSource,
} from "../provider-resolution.js";
import {
  providerCatalogFamily,
  type ProviderCatalogFamily,
} from "../provider-catalog-family.js";
import {
  type NativeSessionCatalogAdapter,
  type CatalogFileLookup,
  SESSION_CATALOG_TITLE_MAX_LENGTH,
  type SessionCatalogRow,
  sessionCatalogRowKey,
} from "../catalog-types.js";
import { fileQuestionReader } from "../file-questions.js";
import { toSessionListSummary } from "../types.js";
import {
  readClaudeCatalogHead,
  readClaudeCatalogTail,
} from "../claude-summary.js";
import {
  NativeCatalogIndexes,
  nativeCatalogAdapters,
  type NativeCatalogOptions,
} from "./native-catalog-registry.js";
import {
  catalogAdaptersForRows,
  catalogFileVersion,
  catalogProjectIdentity,
} from "./row.js";

/**
 * Version of the facts `readFileRow` stores. Bump it whenever a stored fact is
 * added or changed. Rows without it predate the untruncated title and the
 * summary's creation time; format 1 rows lack the last human turn and, for a
 * Claude session without a cached summary, its creation time. Both are read
 * once more.
 */
const FILE_ROW_FORMAT = 4;

export interface CollectionCatalogDeps
  extends SessionProviderResolutionDeps,
    NativeCatalogOptions {
  scanner: ProjectScanner;
  getCatalogFamilies: () => readonly ProviderCatalogFamily[];
}

async function sessionFiles(source: SessionSource) {
  if (source.reader.listSessionFiles)
    return source.reader.listSessionFiles(source.sessionDir);
  try {
    return (await readdir(source.sessionDir))
      .filter((name) => name.endsWith(".jsonl") && !name.startsWith("agent-"))
      .map((name) => ({
        sessionId: name.slice(0, -6),
        filePath: join(source.sessionDir, name),
      }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readFileRow(
  deps: CollectionCatalogDeps,
  project: Project,
  source: SessionSource,
  file: { sessionId: string; filePath: string },
  old?: Readonly<SessionCatalogRow>,
): Promise<SessionCatalogRow | undefined> {
  const family = providerCatalogFamily(source.provider);
  try {
    const stats = await stat(file.filePath);
    const sourceVersion = catalogFileVersion(stats);
    if (
      old?.sourceVersion === sourceVersion &&
      old.rowFormat === FILE_ROW_FORMAT &&
      (!source.reader.getNativeSessionRef || old.nativeStorageScope)
    )
      return { ...old, projectName: project.name };
    const nativeStorageScope = (
      await source.reader.getNativeSessionRef?.(
        parseNativeSessionId(file.sessionId),
      )
    )?.storageScope;
    // A changed/disappeared source cannot publish an unqualified native alias.
    if (source.reader.getNativeSessionRef && !nativeStorageScope) return;
    const cached = await deps.sessionIndexService?.getCachedSessionSummary(
      source.sessionDir,
      project.id,
      file.sessionId,
      source.reader,
    );
    const summary = cached
      ? toSessionListSummary(cached)
      : await source.reader.getSessionListSummary?.(
          file.sessionId,
          project.id,
          undefined,
          { deferAsyncQuestions: true },
        );
    // The untruncated text, because All Sessions matches these rows in the
    // browser: a display-length title would make a needle past its cut
    // unfindable with no way for the reader to tell searching from missing.
    const summaryTitle = summary?.fullTitle ?? summary?.title;
    // A live Claude session is appended to constantly and so rarely has a
    // cached summary. Its row still needs the times the sidebar files it by:
    // without them a session being worked in reads as never touched.
    const head =
      family === "claude" &&
      (summaryTitle === undefined ||
        summaryTitle === null ||
        !summary?.createdAt)
        ? await readClaudeCatalogHead(file.filePath)
        : undefined;
    const title = summaryTitle ?? head?.title;
    const createdAt = summary?.createdAt ?? head?.createdAt;
    const tail =
      !summary && family === "claude"
        ? await readClaudeCatalogTail(file.filePath)
        : undefined;
    // A summary is exact, so its missing human turn means there was none.
    const lastHumanTurnAt = summary
      ? summary.lastHumanTurnAt
      : tail?.lastHumanTurnAt;
    // Storage time is not content time. Claude appends non-conversation rows
    // at shutdown, so an mtime-derived row makes a read session unread and
    // falsely recent; Codex has its own content-aware activity time.
    const contentUpdatedAt = summary?.updatedAt ?? tail?.updatedAt;
    const storageUpdatedAt = () =>
      new Date(
        family === "codex"
          ? getCodexRolloutActivityTimeMs(file.filePath, stats)
          : stats.mtimeMs,
      ).toISOString();
    // Questions are usually read after the row is published. A row that had
    // some keeps them current here, so its attention does not flicker.
    const asyncQuestions =
      summary?.asyncQuestions ??
      (old?.asyncQuestions?.questions.length
        ? await fileQuestionReader(family)?.(file.filePath)
        : undefined);
    const after = await stat(file.filePath);
    if (catalogFileVersion(after) !== sourceVersion) {
      // Never label facts read across an append/replacement as an exact projection.
      if (old) return old;
      return {
        catalogFamily: family,
        storeKey: source.sessionDir,
        sessionId: file.sessionId,
        ...(nativeStorageScope ? { nativeStorageScope } : {}),
        ...catalogProjectIdentity(project.path),
        projectId: project.id,
        projectName: project.name,
        provider: source.provider,
        updatedAt: contentUpdatedAt ?? storageUpdatedAt(),
        fidelity: "identity",
        sourceVersion: `unsettled:${sourceVersion}`,
        location: { kind: "file", path: file.filePath },
      };
    }
    return {
      catalogFamily: family,
      storeKey: source.sessionDir,
      sessionId: file.sessionId,
      ...(nativeStorageScope ? { nativeStorageScope } : {}),
      ...catalogProjectIdentity(project.path),
      projectId: project.id,
      projectName: project.name,
      provider: summary?.provider ?? source.provider,
      updatedAt: contentUpdatedAt ?? storageUpdatedAt(),
      ...(createdAt ? { createdAt } : {}),
      ...(lastHumanTurnAt ? { lastHumanTurnAt } : {}),
      ...(title !== undefined
        ? { title: title?.slice(0, SESSION_CATALOG_TITLE_MAX_LENGTH) }
        : {}),
      fidelity: summary || title ? "head" : "identity",
      sourceVersion,
      rowFormat: FILE_ROW_FORMAT,
      location: { kind: "file", path: file.filePath },
      ...(asyncQuestions ? { asyncQuestions } : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function refreshChangedRows(
  deps: CollectionCatalogDeps,
  previousRows: readonly Readonly<SessionCatalogRow>[],
  signal: AbortSignal,
  changedPaths: ReadonlySet<string>,
  sources: readonly Pick<
    NativeSessionCatalogAdapter,
    "catalogFamily" | "storeKey"
  >[],
  lookup?: CatalogFileLookup,
): Promise<NativeSessionCatalogAdapter[] | undefined> {
  const knownPaths = new Set(
    previousRows
      .filter(
        (row) =>
          row.location.kind === "file" &&
          ["claude", "codex"].includes(row.catalogFamily),
      )
      .map((row) => (row.location.kind === "file" ? row.location.path : "")),
  );
  const added: AddedFile[] = [];
  const locatePath =
    deps.codexSessionsDir &&
    createCodexRolloutPathMapper(deps.codexSessionsDir);
  /** Every Codex thread new in this batch, with its one rollout. */
  const newThreads = new Map<string, string>();
  let claudeStores: ReturnType<typeof claudeStoreProjects> | undefined;
  const claudeStoreProject = (directory: string) => {
    if (lookup) return lookup.fileStoreProject("claude", directory);
    claudeStores ??= claudeStoreProjects(previousRows);
    return claudeStores.get(directory);
  };
  for (const path of changedPaths) {
    signal.throwIfAborted();
    if (knownPaths.has(path)) continue;
    const name = basename(path);
    const sibling =
      name.endsWith(".jsonl") && !name.startsWith("agent-")
        ? claudeStoreProject(dirname(path))
        : undefined;
    if (sibling) {
      added.push({
        filePath: path,
        sessionId: name.slice(0, -".jsonl".length),
        projectRow: sibling,
      });
      continue;
    }
    // Discovery lists a store's own files only, and no `agent-` transcript.
    if (isInsideStore(path, claudeStoreProject)) continue;
    if (
      !lookup ||
      !locatePath ||
      !deps.codexSessionsDir ||
      !deps.getCatalogFamilies().includes("codex")
    )
      return undefined;
    const file = await newCodexFile(
      deps.codexSessionsDir,
      path,
      lookup,
      deps.scanner,
      locatePath,
    );
    if (!file) return undefined;
    // A subagent's rollout competes too, in whichever order they are read. Its
    // plain and compressed files are one rollout.
    const rollout = plainCodexRolloutPath(file.filePath);
    if ((newThreads.get(file.sessionId) ?? rollout) !== rollout)
      return undefined;
    newThreads.set(file.sessionId, rollout);
    if (!("kind" in file)) added.push(file);
  }
  const rows: SessionCatalogRow[] = [];
  const resolution = providerResolutionDeps(deps);
  const reread = async (
    row: Readonly<SessionCatalogRow>,
    file: { sessionId: string; filePath: string },
    old?: Readonly<SessionCatalogRow>,
    initialStat?: AddedFile["initialStat"],
  ) => {
    const project: Project = {
      id: row.projectId,
      path: row.projectPath,
      name: row.projectName ?? basename(row.projectPath),
      provider: row.provider ?? row.catalogFamily,
      sessionDir: row.storeKey,
      sessionCount: 1,
      activeOwnedCount: 0,
      activeExternalCount: 0,
      lastActivity: row.updatedAt,
    };
    const source = getSessionSources(
      project,
      resolution,
      project.provider,
      undefined,
      new Set([row.catalogFamily]),
    )[0];
    if (!source) throw new Error(`No catalog reader for ${row.catalogFamily}`);
    if (
      initialStat &&
      (await source.reader.getSessionFilePath?.(file.sessionId)) !==
        file.filePath
    )
      return false;
    const refreshed = await readFileRow(deps, project, source, file, old);
    if (
      initialStat &&
      (!refreshed ||
        !(await sameCodexArrival(
          initialStat,
          row.storeKey,
          file.filePath,
          file.sessionId,
          row.projectPath,
        )) ||
        refreshed.nativeStorageScope !== row.nativeStorageScope ||
        (await source.reader.getSessionFilePath?.(file.sessionId)) !==
          file.filePath)
    )
      return false;
    if (refreshed) rows.push(refreshed);
    return true;
  };
  const failedStores = new Map<
    string,
    {
      catalogFamily: ProviderCatalogFamily;
      storeKey: string;
      error: unknown;
    }
  >();
  const storeId = (
    row: Pick<SessionCatalogRow, "catalogFamily" | "storeKey">,
  ) => JSON.stringify([row.catalogFamily, row.storeKey]);
  const isFatal = (error: unknown) =>
    signal.aborted ||
    error instanceof SqliteStatementCeilingError ||
    (error instanceof Error && error.name === "AbortError");
  const recordStoreFailure = (
    row: Pick<SessionCatalogRow, "catalogFamily" | "storeKey">,
    error: unknown,
  ) => {
    const key = storeId(row);
    if (!failedStores.has(key)) {
      failedStores.set(key, {
        catalogFamily: row.catalogFamily,
        storeKey: row.storeKey,
        error,
      });
    }
  };
  for (const row of previousRows) {
    signal.throwIfAborted();
    if (row.location.kind !== "file" || !changedPaths.has(row.location.path)) {
      if (!lookup) rows.push(row);
      continue;
    }
    if (failedStores.has(storeId(row))) continue;
    try {
      await reread(
        row,
        { sessionId: row.sessionId, filePath: row.location.path },
        row,
      );
    } catch (error) {
      if (isFatal(error)) throw error;
      recordStoreFailure(row, error);
    }
  }
  for (const file of added) {
    signal.throwIfAborted();
    if (failedStores.has(storeId(file.projectRow))) continue;
    try {
      if (!(await reread(file.projectRow, file, undefined, file.initialStat)))
        return undefined;
    } catch (error) {
      if (isFatal(error)) throw error;
      recordStoreFailure(file.projectRow, error);
    }
  }
  const failingAdapters: NativeSessionCatalogAdapter[] = [
    ...failedStores.values(),
  ].map(({ catalogFamily, storeKey, error }) => ({
    catalogFamily,
    storeKey,
    scan: async () => {
      throw error;
    },
  }));
  const healthyRows = failedStores.size
    ? rows.filter((row) => !failedStores.has(storeId(row)))
    : rows;
  if (!lookup) {
    const healthySources = failedStores.size
      ? sources.filter((source) => !failedStores.has(storeId(source)))
      : sources;
    return [
      ...catalogAdaptersForRows(healthyRows, healthySources),
      ...failingAdapters,
    ];
  }
  const healthyPrevious = failedStores.size
    ? previousRows.filter((row) => !failedStores.has(storeId(row)))
    : previousRows;
  const adapters = catalogAdaptersForRows(healthyRows, healthyPrevious);
  const kept = new Set(healthyRows.map(sessionCatalogRowKey));
  const healthyAdapters: NativeSessionCatalogAdapter[] = adapters.map(
    (adapter) => ({
      ...adapter,
      scan: async (context) => ({
        ...(await adapter.scan(context)),
        partial: true,
        removed: healthyPrevious.filter(
          (row) =>
            row.catalogFamily === adapter.catalogFamily &&
            row.storeKey === adapter.storeKey &&
            !kept.has(sessionCatalogRowKey(row)),
        ),
      }),
    }),
  );
  return [...healthyAdapters, ...failingAdapters];
}

/** Whether any folder above this path is a store `storeProject` knows. */
function isInsideStore(
  path: string,
  storeProject: (directory: string) => unknown,
): boolean {
  for (let at = dirname(path); at !== dirname(at); at = dirname(at))
    if (storeProject(at)) return true;
  return false;
}

/**
 * Each Claude store directory with the one project all its rows agree on.
 * Discovery files a store's transcripts under that project, so a new
 * transcript there needs no rediscovery. A store whose rows disagree (two
 * project paths encoding to one directory) maps to nothing.
 */
function claudeStoreProjects(
  rows: readonly Readonly<SessionCatalogRow>[],
): Map<string, Readonly<SessionCatalogRow>> {
  const stores = new Map<string, Readonly<SessionCatalogRow> | null>();
  for (const row of rows) {
    if (
      row.catalogFamily !== "claude" ||
      row.location.kind !== "file" ||
      dirname(row.location.path) !== row.storeKey
    )
      continue;
    const seen = stores.get(row.storeKey);
    if (seen === undefined) stores.set(row.storeKey, row);
    else if (seen && seen.projectIdentityKey !== row.projectIdentityKey)
      stores.set(row.storeKey, null);
  }
  const agreed = new Map<string, Readonly<SessionCatalogRow>>();
  for (const [store, row] of stores) if (row) agreed.set(store, row);
  return agreed;
}

export async function collectionCatalogAdapters(
  deps: CollectionCatalogDeps,
  previousRows: readonly Readonly<SessionCatalogRow>[],
  signal: AbortSignal,
  changedPaths?: ReadonlySet<string>,
  sources: readonly Pick<
    NativeSessionCatalogAdapter,
    "catalogFamily" | "storeKey"
  >[] = [],
  lookup?: CatalogFileLookup,
  indexes?: NativeCatalogIndexes,
): Promise<
  | NativeSessionCatalogAdapter[]
  | import("../../services/SessionCatalogService.js").SessionCatalogReconcilePlan
> {
  if (changedPaths) {
    // Native stores own their changed paths. File readers reconcile the rest.
    const native = nativeCatalogAdapters(
      deps.getCatalogFamilies(),
      deps,
      indexes,
    );
    const contains = async (
      store: NativeSessionCatalogAdapter,
      path: string,
    ) => {
      if (await store.ownsPath?.(path)) return true;
      const child = relative(store.storeKey, path);
      return (
        child !== ".." &&
        !child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
        !isAbsolute(child)
      );
    };
    const changedStores = new Set<NativeSessionCatalogAdapter>();
    const filePaths = new Set(changedPaths);
    for (const path of changedPaths) {
      for (const store of native) {
        if (!(await contains(store, path))) continue;
        changedStores.add(store);
        filePaths.delete(path);
      }
    }
    const storeId = (
      store: Pick<NativeSessionCatalogAdapter, "catalogFamily" | "storeKey">,
    ) => JSON.stringify([store.catalogFamily, store.storeKey]);
    // A point update to a store never read whole would accept it as complete.
    const accepted = new Set(sources.map(storeId));
    const affected = native
      .filter((store) => changedStores.has(store))
      .map((store) =>
        lookup && accepted.has(storeId(store))
          ? (store.forChangedPaths?.(changedPaths, previousRows) ?? store)
          : store,
      );
    const keys = new Set(affected.map(storeId));
    const unaffected = (
      row: Pick<NativeSessionCatalogAdapter, "catalogFamily" | "storeKey">,
    ) => !keys.has(storeId(row));
    const targeted = await refreshChangedRows(
      deps,
      previousRows.filter(unaffected),
      signal,
      filePaths,
      sources.filter(unaffected),
      lookup,
    );
    if (targeted)
      return lookup
        ? { replaceAll: false, adapters: [...targeted, ...affected] }
        : [...targeted, ...affected];
  }
  if (lookup) previousRows = await lookup.readAllRows();
  const families = new Set(deps.getCatalogFamilies());
  const fileFamilies = new Set(
    [...families].filter((family) => ["claude", "codex"].includes(family)),
  );
  let codexError: Error | undefined;
  const projects = fileFamilies.size
    ? await deps.scanner.listFileCatalogProjects((error) => {
        codexError = error;
      })
    : [];
  signal.throwIfAborted();
  const providerCatalog = await buildProviderProjectCatalog({ projects });
  const resolution = providerResolutionDeps(deps);
  const previous = new Map(
    previousRows.map((row) => [sessionCatalogRowKey(row), row]),
  );
  const adapters: NativeSessionCatalogAdapter[] = [];
  const stores = new Map<
    string,
    {
      family: ProviderCatalogFamily;
      storeKey: string;
      sources: { project: Project; source: SessionSource }[];
    }
  >();
  for (const project of projects) {
    for (const source of getSessionSources(
      project,
      resolution,
      undefined,
      providerCatalog,
      fileFamilies,
    )) {
      const family = providerCatalogFamily(source.provider);
      if (!families.has(family) || !["claude", "codex"].includes(family))
        continue;
      const key = JSON.stringify([family, source.sessionDir]);
      let store = stores.get(key);
      if (!store) {
        store = { family, storeKey: source.sessionDir, sources: [] };
        stores.set(key, store);
      }
      store.sources.push({ project, source });
      if (family === "claude") {
        for (const sessionDir of project.mergedSessionDirs ?? []) {
          const mergedKey = JSON.stringify([family, sessionDir]);
          if (!stores.has(mergedKey))
            stores.set(mergedKey, {
              family,
              storeKey: sessionDir,
              sources: [
                {
                  project,
                  source: {
                    ...source,
                    sessionDir,
                    reader: deps.readerFactory({ ...project, sessionDir }),
                  },
                },
              ],
            });
        }
      }
    }
  }
  // The projects of an unreadable Codex store are only remembered. Its store
  // fails instead of being listed from them, or, unnamed, being emptied.
  if (codexError && families.has("codex") && deps.codexSessionsDir) {
    const error = codexError;
    const storeKey = deps.codexSessionsDir;
    stores.delete(JSON.stringify(["codex", storeKey]));
    adapters.push({
      catalogFamily: "codex",
      storeKey,
      scan: () => Promise.reject(error),
    });
  }
  for (const { family, storeKey, sources } of stores.values()) {
    adapters.push({
      catalogFamily: family,
      storeKey,
      scan: async (context) => ({
        sourceVersion: `reconciliation:${context.targetGeneration}`,
        rows: (async function* () {
          const seen = new Set<string>();
          for (const { project, source } of sources) {
            for (const file of await sessionFiles(source)) {
              context.signal.throwIfAborted();
              signal.throwIfAborted();
              if (seen.has(file.sessionId)) continue;
              seen.add(file.sessionId);
              const old = previous.get(
                sessionCatalogRowKey({
                  catalogFamily: family,
                  storeKey,
                  sessionId: file.sessionId,
                }),
              );
              const row = await readFileRow(deps, project, source, file, old);
              if (row) yield row;
            }
          }
        })(),
      }),
    });
  }
  adapters.push(...nativeCatalogAdapters([...families], deps, indexes));
  return adapters;
}

/**
 * Explicit scoped-read factory; unmarked legacy factories receive full rows.
 * It holds the native stores' indexes for the one catalog it serves, which
 * disposes it.
 */
export function createCollectionCatalogAdapters(deps: CollectionCatalogDeps) {
  const indexes = new NativeCatalogIndexes();
  return Object.assign(
    (
      rows: readonly Readonly<SessionCatalogRow>[],
      signal: AbortSignal,
      changedPaths?: ReadonlySet<string>,
      sources?: readonly Pick<
        NativeSessionCatalogAdapter,
        "catalogFamily" | "storeKey"
      >[],
      lookup?: CatalogFileLookup,
    ) =>
      collectionCatalogAdapters(
        deps,
        rows,
        signal,
        changedPaths,
        sources,
        lookup,
        indexes,
      ),
    { scoped: true, dispose: () => indexes.clear() },
  );
}
