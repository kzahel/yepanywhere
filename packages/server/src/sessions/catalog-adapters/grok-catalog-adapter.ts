import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapConcurrent } from "../../lib/mapConcurrent.js";
import {
  GROK_SESSIONS_DIR,
  getProjectIdentityKey,
} from "../../projects/paths.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogAdapterScan,
  SessionCatalogRow,
  SessionCatalogRowKey,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import { readGrokAskQuestions } from "../grok-ask-questions.js";
import {
  AcceptedStoreIndex,
  SessionFiles,
  byCodeUnit,
  claimsOf,
  lastOf,
  reportedFiles,
} from "./accepted-store-index.js";
import {
  CATALOG_READ_CONCURRENCY,
  NativeStorePaths,
  nameOnDisk,
  physicalPath,
} from "./native-store-paths.js";
import { buildCatalogRow, fileSourceVersion, isWithinScanMode } from "./row.js";

/** Questions are read for conversations updated within this time. */
const QUESTIONS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Grok's store is `<sessions>/<encodeURIComponent(cwd)>/<uuid>/summary.json`,
 * so the whole install is one two-level walk and file changes can refresh a
 * single session.
 */
export interface GrokCatalogAdapterOptions {
  sessionsDir?: string;
}

interface GrokSummaryJson {
  info?: { id?: unknown; cwd?: unknown };
  created_at?: unknown;
  updated_at?: unknown;
  last_active_at?: unknown;
  generated_title?: unknown;
  session_summary?: unknown;
}

/** One session directory, whether listed or hidden. */
interface GrokSessionFacts {
  id: string;
  /** Its `subagents` entries; each names a session the catalog hides. */
  children: readonly string[];
}

interface GrokSessionRead extends GrokSessionFacts {
  row: SessionCatalogRow;
  mtimeMs: number;
}

const NO_CHILDREN: readonly string[] = [];

/**
 * Sessions by `<encoded cwd>/<uuid>`. Only a parent names its children, and a
 * deleted summary no longer names its id. Every question is answered by key,
 * so a change to one session costs nothing for the others.
 */
export class GrokStoreIndex {
  readonly files = new SessionFiles();
  /** Of the sessions that have any. */
  private readonly children = new Map<string, readonly string[]>();
  /** How many parents name each child. */
  private readonly parents = new Map<string, number>();

  childrenOf(key: string): readonly string[] {
    return this.children.get(key) ?? NO_CHILDREN;
  }

  parentCount(id: string): number {
    return this.parents.get(id) ?? 0;
  }

  set(key: string, facts: GrokSessionFacts | undefined): void {
    this.files.set(key, facts?.id);
    for (const child of this.childrenOf(key)) this.countParent(child, -1);
    if (facts?.children.length) this.children.set(key, facts.children);
    else this.children.delete(key);
    for (const child of this.childrenOf(key)) this.countParent(child, 1);
  }

  private countParent(child: string, change: number): void {
    const count = this.parentCount(child) + change;
    if (count > 0) this.parents.set(child, count);
    else this.parents.delete(child);
  }
}

/** Grok's own search index beside the cwd directories, and its sidecars. */
const isSearchIndex = (name: string) =>
  name.startsWith("session_search.sqlite");

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseTimestampMs(value: unknown): number | undefined {
  const text = asString(value);
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

function decodeCwd(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

export class GrokSessionCatalogAdapter implements NativeSessionCatalogAdapter {
  readonly catalogFamily = "grok" as const;
  readonly storeKey: string;
  private readonly paths: NativeStorePaths;

  constructor(
    options: GrokCatalogAdapterOptions = {},
    private readonly known = new AcceptedStoreIndex<GrokStoreIndex>(),
    /** Set for a scan of only what these paths changed. */
    private readonly changedPaths?: ReadonlySet<string>,
  ) {
    this.storeKey = options.sessionsDir ?? GROK_SESSIONS_DIR;
    this.paths = new NativeStorePaths(this.storeKey);
  }

  forChangedPaths(paths: ReadonlySet<string>): GrokSessionCatalogAdapter {
    return new GrokSessionCatalogAdapter(
      { sessionsDir: this.storeKey },
      this.known,
      paths,
    );
  }

  async ownsPath(path: string): Promise<boolean> {
    return (await this.paths.locate(path)) !== undefined;
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const changed =
      this.changedPaths && (await this.changedSessions(this.changedPaths));
    if (changed && !changed.length)
      return {
        sourceVersion: String(context.targetGeneration),
        partial: true,
        rows: [],
      };
    const scope = await physicalPath(this.storeKey);
    return (
      (changed && (await this.scanChanged(context, scope, changed))) ??
      this.scanAll(context, scope)
    );
  }

  /**
   * The changed session directories by `<encoded cwd>/<uuid>`; none when a
   * change names no session.
   */
  private async changedSessions(
    paths: ReadonlySet<string>,
  ): Promise<string[] | undefined> {
    const sessions = new Set<string>();
    for (const path of paths) {
      const parts = await this.paths.locate(path);
      if (!parts) continue;
      const [encoded, uuid] = parts;
      const file = parts[2]?.toLowerCase();
      if (encoded !== undefined && isSearchIndex(encoded)) continue;
      if (encoded === undefined || uuid === undefined) return undefined;
      if (
        file === undefined ||
        file === "subagents" ||
        (parts.length === 3 &&
          (file === "summary.json" || file === "chat_history.jsonl"))
      )
        sessions.add(join(encoded, uuid));
    }
    return [...sessions];
  }

  /** None when the changed sessions alone cannot settle the catalog. */
  private async scanChanged(
    context: SessionCatalogScanContext,
    scope: string,
    keys: readonly string[],
  ): Promise<SessionCatalogAdapterScan | undefined> {
    const index = this.known.get(context, scope);
    if (!index || context.mode.kind !== "complete") return undefined;

    const reported = await reportedFiles(
      keys,
      index.files,
      async (key) => {
        const encoded = await nameOnDisk(join(scope, dirname(key)));
        const uuid = encoded && (await nameOnDisk(join(scope, key)));
        return uuid && join(encoded, uuid);
      },
      context.signal,
    );
    if (!reported) return undefined;

    const read = async (key: string) => {
      const session = await this.readSession(context, scope, key);
      return session === "outside-mode" ? undefined : session;
    };
    const sessions = new Map(
      await mapConcurrent(
        [...reported],
        CATALOG_READ_CONCURRENCY,
        async ([key, exists]) =>
          [key, exists ? await read(key) : undefined] as const,
        context.signal,
      ),
    );

    const affected = new Set<string>();
    /** How many more or fewer parents name each child now. */
    const parents = new Map<string, number>();
    const countParent = (child: string, change: number) => {
      affected.add(child);
      parents.set(child, (parents.get(child) ?? 0) + change);
    };
    const changed = new Map<string, string | undefined>();
    for (const [key, session] of sessions) {
      changed.set(key, session?.id);
      const before = index.files.idOf(key);
      if (before !== undefined) affected.add(before);
      if (session) affected.add(session.id);
      for (const child of index.childrenOf(key)) countParent(child, -1);
      for (const child of session?.children ?? NO_CHILDREN)
        countParent(child, 1);
    }

    const changedClaims = claimsOf(changed);
    const rows: SessionCatalogRow[] = [];
    const removed: SessionCatalogRowKey[] = [];
    for (const id of affected) {
      const parentsBefore = index.parentCount(id);
      const listedBefore = parentsBefore
        ? undefined
        : lastOf(index.files.claims.get(id));
      const listed =
        parentsBefore + (parents.get(id) ?? 0) > 0
          ? undefined
          : lastOf(index.files.claims.after(id, changed, changedClaims));
      if (listed === undefined) {
        if (listedBefore !== undefined)
          removed.push({
            catalogFamily: this.catalogFamily,
            storeKey: this.storeKey,
            sessionId: id,
          });
        continue;
      }
      if (listed === listedBefore && !changed.has(listed)) continue;
      const session = sessions.get(listed) ?? (await read(listed));
      // It changed since the index was accepted, unreported.
      if (session?.id !== id) return undefined;
      rows.push(session.row);
    }
    context.signal.throwIfAborted();
    return {
      sourceVersion: String(context.targetGeneration),
      partial: true,
      rows,
      metrics: { sessionDirsVisited: sessions.size, rows: rows.length },
      removed,
      accepted: this.known.advancing(index, () => {
        for (const [key, session] of sessions) index.set(key, session);
      }),
    };
  }

  private async scanAll(
    context: SessionCatalogScanContext,
    scope: string,
  ): Promise<SessionCatalogAdapterScan> {
    let cwdEntries: string[];
    try {
      cwdEntries = await readdir(this.storeKey);
    } catch {
      // A never-used store is not an error; it simply has no rows.
      return {
        sourceVersion: "absent",
        rows: [],
        metrics: {},
        accepted: this.known.replacing(scope, undefined),
      };
    }
    let cwdDirsVisited = 0;
    // The last of several directories claiming one id is listed, so their
    // order must not be the filesystem's.
    const keys = (
      await mapConcurrent(
        cwdEntries.filter((encoded) => !isSearchIndex(encoded)),
        CATALOG_READ_CONCURRENCY,
        async (encoded) => {
          if (decodeCwd(encoded) === undefined) return [];
          const uuids = await readdir(join(this.storeKey, encoded)).catch(
            () => undefined,
          );
          if (!uuids) return [];
          cwdDirsVisited += 1;
          return uuids.map((uuid) => join(encoded, uuid));
        },
        context.signal,
      )
    )
      .flat()
      .sort(byCodeUnit);

    let summariesRead = 0;
    const read = await mapConcurrent(
      keys,
      CATALOG_READ_CONCURRENCY,
      (key) =>
        this.readSession(context, scope, key, () => {
          summariesRead += 1;
        }),
      context.signal,
    );

    const index = new GrokStoreIndex();
    const rows: SessionCatalogRow[] = [];
    let skippedByMode = 0;
    let newestMs = 0;
    for (const [position, session] of read.entries()) {
      if (session === "outside-mode") skippedByMode += 1;
      if (!session || session === "outside-mode") continue;
      index.set(keys[position]!, session);
      newestMs = Math.max(newestMs, session.mtimeMs);
      rows.push(session.row);
    }
    const listed = rows.filter((row) => !index.parentCount(row.sessionId));
    return {
      sourceVersion: `${cwdDirsVisited}:${listed.length}:${Math.trunc(newestMs)}`,
      rows: listed,
      metrics: {
        cwdDirsVisited,
        sessionDirsVisited: keys.length,
        summariesRead,
        skippedByMode,
        rows: listed.length,
      },
      // A recent pass skips parents, so it cannot say what they hide.
      accepted: this.known.replacing(
        scope,
        context.mode.kind === "complete" ? index : undefined,
      ),
    };
  }

  /** Reads the session directory `<encoded cwd>/<uuid>`. */
  private async readSession(
    context: SessionCatalogScanContext,
    nativeStorageScope: string,
    key: string,
    onSummaryRead?: () => void,
  ): Promise<GrokSessionRead | "outside-mode" | undefined> {
    const encoded = dirname(key);
    const decodedCwd = decodeCwd(encoded);
    if (decodedCwd === undefined) return undefined;
    const sessionDir = join(this.storeKey, key);
    const summaryPath = join(sessionDir, "summary.json");
    const stats = await stat(summaryPath).catch(() => undefined);
    if (!stats) return undefined; // not a session directory
    if (!isWithinScanMode(context.mode, stats.mtimeMs)) return "outside-mode";

    let summary: GrokSummaryJson | null;
    try {
      summary = JSON.parse(await readFile(summaryPath, "utf-8"));
      onSummaryRead?.();
    } catch {
      return undefined;
    }
    if (!summary) return undefined;
    const cwd = asString(summary.info?.cwd) ?? decodedCwd;
    if (getProjectIdentityKey(cwd) !== getProjectIdentityKey(decodedCwd))
      return undefined;
    const updatedAtMs =
      parseTimestampMs(summary.updated_at) ??
      parseTimestampMs(summary.last_active_at) ??
      stats.mtimeMs;
    if (!isWithinScanMode(context.mode, updatedAtMs)) return "outside-mode";

    const chatStats = await stat(join(sessionDir, "chat_history.jsonl")).catch(
      () => undefined,
    );
    const asyncQuestions =
      chatStats && Date.now() - updatedAtMs < QUESTIONS_MAX_AGE_MS
        ? await readGrokAskQuestions(sessionDir)
        : undefined;
    const summaryVersion = fileSourceVersion(stats.mtimeMs, stats.size);
    const sourceVersion = chatStats
      ? `${summaryVersion}:${fileSourceVersion(chatStats.mtimeMs, chatStats.size)}`
      : summaryVersion;

    // The directory name is the locatable id on disk; summary.json's own id
    // is the ACP-visible one and wins when both exist.
    const id = asString(summary.info?.id) ?? basename(key);
    return {
      id,
      children: await readdir(join(sessionDir, "subagents")).catch(() => []),
      mtimeMs: stats.mtimeMs,
      row: {
        ...buildCatalogRow({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId: id,
          projectPath: cwd,
          updatedAtMs,
          createdAtMs: parseTimestampMs(summary.created_at),
          title:
            asString(summary.generated_title) ??
            asString(summary.session_summary) ??
            null,
          // summary.json is the provider's own head projection: a title
          // without opening the transcript.
          fidelity: "head",
          sourceVersion,
          location: { kind: "file", path: summaryPath },
        }),
        nativeStorageScope,
        ...(asyncQuestions ? { asyncQuestions } : {}),
      },
    };
  }
}
