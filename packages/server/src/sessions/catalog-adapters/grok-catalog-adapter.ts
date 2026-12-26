import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { mapConcurrent } from "../../lib/mapConcurrent.js";
import {
  GROK_SESSIONS_DIR,
  getProjectIdentityKey,
} from "../../projects/paths.js";
import type {
  NativeSessionCatalogAdapter,
  SessionCatalogAdapterScan,
  SessionCatalogRow,
  SessionCatalogScanContext,
} from "../catalog-types.js";
import {
  CATALOG_READ_CONCURRENCY,
  NativeStorePaths,
} from "./native-store-paths.js";
import { buildCatalogRow, fileSourceVersion, isWithinScanMode } from "./row.js";

/**
 * Grok's store is `<sessions>/<encodeURIComponent(cwd)>/<uuid>/summary.json`,
 * so the whole install is one two-level walk, and one changed session is one
 * summary and one `subagents` listing.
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

/** What a full scan knew of one session directory. */
interface GrokSessionFacts {
  id: string;
  /** Its `subagents` entries; each names a session the catalog hides. */
  children: readonly string[];
}

interface GrokSessionRead extends GrokSessionFacts {
  row: SessionCatalogRow;
  mtimeMs: number;
}

/**
 * Each store's sessions by `<encoded cwd>/<uuid>`, as of its last scan. Only
 * a parent names its children, and a deleted summary no longer names its id,
 * so a change to one session needs these facts about the others. A store with
 * none is read whole. Keys are configured sessions directories; each full
 * scan replaces its store's entry, so it holds the sessions on disk.
 */
const grokStoreSessions = new Map<string, Map<string, GrokSessionFacts>>();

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
    /** Set for a scan of only what these paths changed. */
    private readonly changed?: {
      paths: ReadonlySet<string>;
      previousRows: readonly Readonly<SessionCatalogRow>[];
    },
  ) {
    this.storeKey = options.sessionsDir ?? GROK_SESSIONS_DIR;
    this.paths = new NativeStorePaths(this.storeKey);
  }

  forChangedPaths(
    paths: ReadonlySet<string>,
    previousRows: readonly Readonly<SessionCatalogRow>[] = [],
  ): GrokSessionCatalogAdapter {
    return new GrokSessionCatalogAdapter(
      { sessionsDir: this.storeKey },
      { paths, previousRows },
    );
  }

  async ownsPath(path: string): Promise<boolean> {
    return (await this.paths.locate(path)) !== undefined;
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    return (await this.scanChanged(context)) ?? this.scanAll(context);
  }

  /** The changed session directories; none when a change names no session. */
  private async changedSessions(
    paths: ReadonlySet<string>,
  ): Promise<{ encoded: string; uuid: string }[] | undefined> {
    const sessions = new Map<string, { encoded: string; uuid: string }>();
    for (const path of paths) {
      const parts = await this.paths.locate(path);
      if (!parts) continue;
      const [encoded, uuid, file] = parts;
      if (encoded !== undefined && isSearchIndex(encoded)) continue;
      if (encoded === undefined || uuid === undefined) return undefined;
      if (
        file === undefined ||
        file === "subagents" ||
        (file === "summary.json" && parts.length === 3)
      )
        sessions.set(join(encoded, uuid), { encoded, uuid });
    }
    return [...sessions.values()];
  }

  /** None when the changed sessions alone cannot settle the catalog. */
  private async scanChanged(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan | undefined> {
    const known = grokStoreSessions.get(this.storeKey);
    if (!this.changed || !known || context.mode.kind !== "complete")
      return undefined;
    const sessions = await this.changedSessions(this.changed.paths);
    const scope = await realpath(this.storeKey).catch(() => undefined);
    if (!sessions || !scope) return undefined;

    const read = await mapConcurrent(
      sessions,
      CATALOG_READ_CONCURRENCY,
      ({ encoded, uuid }) => this.readSession(context, scope, encoded, uuid),
      context.signal,
    );
    const now = new Map<string, GrokSessionRead | undefined>();
    for (const [index, { encoded, uuid }] of sessions.entries()) {
      const session = read[index];
      now.set(
        join(encoded, uuid),
        session === "outside-mode" ? undefined : session,
      );
    }

    const hidden = new Set<string>();
    for (const session of now.values())
      for (const child of session?.children ?? []) hidden.add(child);
    // Named even when already hidden, so a child published before its parent
    // named it leaves the catalog.
    const dropped = new Set(hidden);
    const claimed = new Set<string>();
    for (const [key, session] of now) {
      const before = known.get(key);
      // A child its parent no longer names is a session of its own, anywhere
      // in the store.
      if (before?.children.some((id) => !session?.children.includes(id)))
        return undefined;
      if (before) dropped.add(before.id);
      if (!session) continue;
      if (claimed.has(session.id)) return undefined;
      claimed.add(session.id);
    }
    const changedFiles = new Set(
      [...now.keys()].map((key) => join(this.storeKey, key, "summary.json")),
    );
    for (const row of this.changed.previousRows)
      if (
        row.catalogFamily === this.catalogFamily &&
        row.storeKey === this.storeKey &&
        row.location.kind === "file" &&
        changedFiles.has(row.location.path)
      )
        dropped.add(row.sessionId);

    const others = [...known].filter(([key]) => !now.has(key));
    for (const [, session] of others)
      for (const child of session.children) hidden.add(child);
    // Another directory claims an id that changed; the walk's order elects one.
    if (
      others.some(
        ([, { id }]) => !hidden.has(id) && (claimed.has(id) || dropped.has(id)),
      )
    )
      return undefined;

    const rows: SessionCatalogRow[] = [];
    for (const [key, session] of now) {
      if (session) {
        known.set(key, { id: session.id, children: session.children });
        if (hidden.has(session.id)) {
          dropped.add(session.id);
          continue;
        }
        rows.push(session.row);
        dropped.delete(session.id);
      } else known.delete(key);
    }
    return {
      sourceVersion: String(context.targetGeneration),
      rows,
      metrics: { sessionDirsVisited: sessions.length, rows: rows.length },
      partial: true,
      removed: [...dropped].map((sessionId) => ({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId,
      })),
    };
  }

  private async scanAll(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    let cwdEntries: string[];
    try {
      cwdEntries = await readdir(this.storeKey);
    } catch {
      // A never-used store is not an error; it simply has no rows.
      grokStoreSessions.delete(this.storeKey);
      return { sourceVersion: "absent", rows: [], metrics: {} };
    }
    const scope = await realpath(this.storeKey);

    let cwdDirsVisited = 0;
    const sessions = (
      await mapConcurrent(
        cwdEntries.filter(
          (encoded) =>
            !isSearchIndex(encoded) && decodeCwd(encoded) !== undefined,
        ),
        CATALOG_READ_CONCURRENCY,
        async (encoded) => {
          const uuids = await readdir(join(this.storeKey, encoded)).catch(
            () => undefined,
          );
          if (!uuids) return [];
          cwdDirsVisited += 1;
          return uuids.map((uuid) => ({ encoded, uuid }));
        },
        context.signal,
      )
    ).flat();

    let summariesRead = 0;
    const read = await mapConcurrent(
      sessions,
      CATALOG_READ_CONCURRENCY,
      ({ encoded, uuid }) =>
        this.readSession(context, scope, encoded, uuid, () => {
          summariesRead += 1;
        }),
      context.signal,
    );

    const known = new Map<string, GrokSessionFacts>();
    const childIds = new Set<string>();
    const rows: SessionCatalogRow[] = [];
    let skippedByMode = 0;
    let newestMs = 0;
    for (const [index, session] of read.entries()) {
      if (session === "outside-mode") skippedByMode += 1;
      if (!session || session === "outside-mode") continue;
      const { encoded, uuid } = sessions[index]!;
      known.set(join(encoded, uuid), {
        id: session.id,
        children: session.children,
      });
      for (const child of session.children) childIds.add(child);
      newestMs = Math.max(newestMs, session.mtimeMs);
      rows.push(session.row);
    }
    // A recent pass skips parents, so it cannot say what they hide.
    if (context.mode.kind === "complete")
      grokStoreSessions.set(this.storeKey, known);

    const visibleRows = rows.filter((row) => !childIds.has(row.sessionId));
    return {
      sourceVersion: `${cwdDirsVisited}:${visibleRows.length}:${Math.trunc(newestMs)}`,
      rows: visibleRows,
      metrics: {
        cwdDirsVisited,
        sessionDirsVisited: sessions.length,
        summariesRead,
        skippedByMode,
        rows: visibleRows.length,
      },
    };
  }

  private async readSession(
    context: SessionCatalogScanContext,
    nativeStorageScope: string,
    encoded: string,
    uuid: string,
    onSummaryRead?: () => void,
  ): Promise<GrokSessionRead | "outside-mode" | undefined> {
    const decodedCwd = decodeCwd(encoded);
    if (decodedCwd === undefined) return undefined;
    const sessionDir = join(this.storeKey, encoded, uuid);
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

    // The directory name is the locatable id on disk; summary.json's own id
    // is the ACP-visible one and wins when both exist.
    const id = asString(summary.info?.id) ?? uuid;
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
          sourceVersion: fileSourceVersion(stats.mtimeMs, stats.size),
          location: { kind: "file", path: summaryPath },
        }),
        nativeStorageScope,
      },
    };
  }
}
