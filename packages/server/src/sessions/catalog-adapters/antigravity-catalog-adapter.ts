import { createHash } from "node:crypto";
import { opendir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  antigravitySessionsDir,
  antigravitySummariesPath,
} from "../../sdk/providers/antigravity-runtime.js";
import {
  ANTIGRAVITY_METADATA_LIMIT,
  ANTIGRAVITY_SESSION_ID,
  ANTIGRAVITY_SUMMARY_BULK_LIMIT,
  isAntigravityModelProbeCwd,
  readAntigravityMetadata,
} from "../antigravity-metadata.js";
import {
  SESSION_CATALOG_TITLE_MAX_LENGTH,
  type NativeSessionCatalogAdapter,
  type SessionCatalogAdapterScan,
  type SessionCatalogRow,
  type SessionCatalogRowKey,
  type SessionCatalogScanContext,
} from "../catalog-types.js";
import { readAntigravityAskQuestions } from "../antigravity-ask-questions.js";
import { buildCatalogRow, isWithinScanMode } from "./row.js";

/** A conversation's database or one of its SQLite sidecars. */
const CONVERSATION_FILE = /^(.+)\.db(?:-wal|-shm|-journal)?$/;
/** Conversations read at once. */
const BATCH = 8;
/** More changed conversations than this share one read of the index. */
const MAX_SUMMARY_POINT_READS = 16;
/** Questions are read for conversations updated within this time. */
const QUESTIONS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function storeOwnsCandidate(root: string, candidate: string): boolean {
  const summaries = antigravitySummariesPath(root);
  if (candidate === summaries || candidate === `${summaries}-wal`) return true;
  const child = relative(root, candidate);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

type AntigravityCatalogScan = SessionCatalogAdapterScan & {
  rows: SessionCatalogRow[];
};

/** A single bounded native inventory, shared by project and session consumers. */
export class AntigravitySessionCatalogAdapter
  implements NativeSessionCatalogAdapter
{
  readonly catalogFamily = "antigravity" as const;
  readonly storeKey: string;

  constructor(
    options: { sessionsDir?: string } = {},
    /** Set for a scan of only what these paths changed. */
    private readonly changedPaths?: ReadonlySet<string>,
  ) {
    this.storeKey = options.sessionsDir ?? antigravitySessionsDir();
  }

  /**
   * Reads only the conversations whose own files changed. A WAL or
   * shared-memory path has no catalog row to look up, so the conversation
   * comes from the filename and its row from a fresh read, not from the
   * previous rows. The caller must already hold a full scan of this store.
   */
  forChangedPaths(
    paths: ReadonlySet<string>,
  ): AntigravitySessionCatalogAdapter {
    return new AntigravitySessionCatalogAdapter(
      { sessionsDir: this.storeKey },
      paths,
    );
  }

  async ownsPath(path: string): Promise<boolean> {
    if (storeOwnsCandidate(this.storeKey, path)) return true;
    try {
      const physicalRoot = await realpath(this.storeKey);
      if (storeOwnsCandidate(physicalRoot, path)) return true;
      try {
        const physicalPath = await realpath(path);
        return (
          storeOwnsCandidate(this.storeKey, physicalPath) ||
          storeOwnsCandidate(physicalRoot, physicalPath)
        );
      } catch {
        return false;
      }
    } catch {
      return false;
    }
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<AntigravityCatalogScan> {
    const ids = this.changedPaths && (await this.changedIds(this.changedPaths));
    return (
      (ids && (await this.scanChanged(context, ids))) ?? this.scanAll(context)
    );
  }

  /**
   * The conversations the paths belong to. None when one is any other part
   * of the store (the directory, the summaries index, an unknown file): that
   * names no conversation, so all are read.
   */
  private async changedIds(
    paths: ReadonlySet<string>,
  ): Promise<string[] | undefined> {
    // The watcher reports physical paths; the store may be a link.
    const physical = await realpath(this.storeKey).catch(() => undefined);
    if (!physical) return undefined;
    const ids = new Set<string>();
    for (const path of paths) {
      const id = [this.storeKey, physical]
        .map((root) => CONVERSATION_FILE.exec(relative(root, path))?.[1])
        .find((name) => name && ANTIGRAVITY_SESSION_ID.test(name));
      if (id) ids.add(id);
      else if (await this.ownsPath(path)) return undefined;
    }
    return ids.size ? [...ids] : undefined;
  }

  /** None when a database is gone: only a full scan tells how much went. */
  private async scanChanged(
    context: SessionCatalogScanContext,
    ids: readonly string[],
  ): Promise<AntigravityCatalogScan | undefined> {
    const read = await this.readRows(
      context,
      ids,
      ids.length > MAX_SUMMARY_POINT_READS
        ? ANTIGRAVITY_SUMMARY_BULK_LIMIT
        : undefined,
    );
    const rows: SessionCatalogRow[] = [];
    const removed: SessionCatalogRowKey[] = [];
    for (const [index, row] of read.entries()) {
      if (row === "outside-mode") continue;
      if (row) {
        rows.push(row);
        continue;
      }
      const sessionId = ids[index]!;
      try {
        await stat(join(this.storeKey, `${sessionId}.db`));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      }
      // Still there, but a child, a model probe or not in the index.
      removed.push({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId,
      });
    }
    context.signal.throwIfAborted();
    return {
      sourceVersion: String(context.targetGeneration),
      rows,
      metrics: { metadataFiles: ids.length, rows: rows.length },
      partial: true,
      removed,
    };
  }

  private async scanAll(
    context: SessionCatalogScanContext,
  ): Promise<AntigravityCatalogScan> {
    const ids: string[] = [];
    try {
      for await (const entry of await opendir(this.storeKey)) {
        context.signal.throwIfAborted();
        const id = entry.name.slice(0, -3);
        if (!entry.name.endsWith(".db") || !ANTIGRAVITY_SESSION_ID.test(id))
          continue;
        if (ids.length >= ANTIGRAVITY_METADATA_LIMIT)
          throw new Error(
            "Antigravity native store exceeds the experimental session limit",
          );
        ids.push(id);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { sourceVersion: "absent", rows: [] };
    }
    ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rows: SessionCatalogRow[] = [];
    const version = createHash("sha256");
    for (const row of await this.readRows(
      context,
      ids,
      ANTIGRAVITY_SUMMARY_BULK_LIMIT,
    )) {
      if (!row || row === "outside-mode") continue;
      rows.push(row);
      version.update(JSON.stringify([row.sessionId, row.sourceVersion]));
    }
    return {
      sourceVersion: version.digest("hex"),
      rows,
      metrics: { metadataFiles: ids.length, rows: rows.length },
    };
  }

  /** Each conversation's row, in order; none for one that is not listed. */
  private async readRows(
    context: SessionCatalogScanContext,
    ids: readonly string[],
    summaryBulkLimit?: number,
  ): Promise<Array<SessionCatalogRow | "outside-mode" | undefined>> {
    const rows: Array<SessionCatalogRow | "outside-mode" | undefined> = [];
    for (let offset = 0; offset < ids.length; offset += BATCH) {
      context.signal.throwIfAborted();
      const batch = await Promise.allSettled(
        ids
          .slice(offset, offset + BATCH)
          .map((id) => this.readRow(context, id, summaryBulkLimit)),
      );
      context.signal.throwIfAborted();
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        rows.push(result.value);
      }
    }
    return rows;
  }

  private async readRow(
    context: SessionCatalogScanContext,
    id: string,
    summaryBulkLimit?: number,
  ): Promise<SessionCatalogRow | "outside-mode" | undefined> {
    const metadata = await readAntigravityMetadata(this.storeKey, id, {
      summaryBulkLimit,
    });
    if (
      !metadata ||
      metadata.isChild ||
      (await isAntigravityModelProbeCwd(metadata.cwd))
    )
      return undefined;
    if (!isWithinScanMode(context.mode, metadata.updatedAtMs))
      return "outside-mode";
    // Older conversations are not worth a log read at every full scan.
    const asyncQuestions =
      Date.now() - metadata.updatedAtMs < QUESTIONS_MAX_AGE_MS
        ? await readAntigravityAskQuestions(metadata.scope, id)
        : undefined;
    // Without a creation or human-turn time the sidebar has no
    // chronology for the row and files it after all older work.
    return {
      ...buildCatalogRow({
        catalogFamily: this.catalogFamily,
        storeKey: this.storeKey,
        sessionId: id,
        projectPath: metadata.projectPath,
        updatedAtMs: metadata.updatedAtMs,
        createdAtMs: metadata.createdAtMs,
        // agy keeps a native title in its summaries index.
        ...(metadata.title
          ? { title: metadata.title.slice(0, SESSION_CATALOG_TITLE_MAX_LENGTH) }
          : {}),
        fidelity: metadata.title ? "head" : "identity",
        sourceVersion: metadata.sourceVersion,
        location: { kind: "file", path: metadata.path },
      }),
      ...(metadata.lastUserInputMs !== undefined
        ? { lastHumanTurnAt: new Date(metadata.lastUserInputMs).toISOString() }
        : {}),
      nativeStorageScope: metadata.scope,
      ...(asyncQuestions ? { asyncQuestions } : {}),
    };
  }
}
