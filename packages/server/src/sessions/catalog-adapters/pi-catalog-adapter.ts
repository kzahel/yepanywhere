import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { PI_SESSIONS_DIR } from "../../projects/paths.js";
import {
  SESSION_CATALOG_TITLE_MAX_LENGTH,
  type NativeSessionCatalogAdapter,
  type SessionCatalogAdapterScan,
  type SessionCatalogRow,
  type SessionCatalogRowKey,
  type SessionCatalogScanContext,
} from "../catalog-types.js";
import { readPiTranscriptHead } from "../pi-transcript-head.js";
import {
  buildCatalogRow,
  catalogFileVersion,
  isWithinScanMode,
} from "./row.js";

/** Pi flattens cwd into the directory name, so catalog identity comes from the header. */
export interface PiCatalogAdapterOptions {
  sessionsDir?: string;
}

function sessionIdFromFilename(filename: string): string | null {
  const withTimestamp = filename.match(/_([^_/\\]+)\.jsonl$/);
  if (withTimestamp?.[1]) return withTimestamp[1];
  const bare = filename.match(/([^_/\\]+)\.jsonl$/);
  return bare?.[1] ?? null;
}

/**
 * pi names each transcript with its creation time, colons and the decimal
 * point replaced by dashes (`pi-fork.ts` writes `toISOString().replace(/[:.]/g,
 * "-")`). Undo exactly that substitution; anything else shaped differently
 * yields no creation time rather than a guessed one.
 */
const PI_FILENAME_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/;

function createdAtMsFromFilename(filename: string): number | undefined {
  const match = PI_FILENAME_TIMESTAMP.exec(filename);
  if (!match) return undefined;
  const [, date, hour, minute, second, millis] = match;
  const ms = Date.parse(`${date}T${hour}:${minute}:${second}.${millis}Z`);
  return Number.isFinite(ms) ? ms : undefined;
}

export class PiSessionCatalogAdapter implements NativeSessionCatalogAdapter {
  readonly catalogFamily = "pi" as const;
  readonly storeKey: string;
  constructor(
    options: PiCatalogAdapterOptions = {},
    private readonly changed?: ReadonlyMap<
      string,
      Readonly<SessionCatalogRow> | undefined
    >,
  ) {
    this.storeKey = options.sessionsDir ?? PI_SESSIONS_DIR;
  }

  forChangedPaths(
    paths: ReadonlySet<string>,
    previousRows: readonly Readonly<SessionCatalogRow>[] = [],
  ): PiSessionCatalogAdapter {
    const previous = new Map<string, Readonly<SessionCatalogRow>>();
    for (const row of previousRows)
      if (
        row.catalogFamily === "pi" &&
        row.storeKey === this.storeKey &&
        row.location.kind === "file"
      )
        previous.set(row.location.path, row);
    const changed = new Map<string, Readonly<SessionCatalogRow> | undefined>();
    for (const path of paths) {
      const child = relative(this.storeKey, path);
      if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
        continue;
      const parts = child.split(sep);
      // The store and its project directories can be renamed or removed as a unit.
      if (parts.length === 1) return this;
      if (parts.length === 2 && parts[1]?.endsWith(".jsonl"))
        changed.set(path, previous.get(path));
    }
    return new PiSessionCatalogAdapter({ sessionsDir: this.storeKey }, changed);
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const rows: SessionCatalogRow[] = [];
    const removed: SessionCatalogRowKey[] = [];
    const metrics = {
      cwdDirsVisited: 0,
      transcriptsSeen: 0,
      headersRead: 0,
      skippedByMode: 0,
      rows: 0,
    };
    const scope = await realpath(this.storeKey).catch(() => undefined);
    context.signal.throwIfAborted();
    if (!scope) return { sourceVersion: "absent", rows, metrics };

    const paths =
      this.changed?.keys() ?? this.transcriptPaths(context.signal, metrics);
    for await (const path of paths) {
      context.signal.throwIfAborted();
      const filename = basename(path);
      const sessionId = sessionIdFromFilename(filename);
      if (!sessionId) continue;
      metrics.transcriptsSeen++;
      const previous = this.changed?.get(path);
      const stats = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" && previous)
          removed.push({
            catalogFamily: "pi",
            storeKey: this.storeKey,
            sessionId,
          });
        return undefined;
      });
      if (!stats?.isFile()) continue;
      if (!isWithinScanMode(context.mode, stats.mtimeMs)) {
        metrics.skippedByMode++;
        continue;
      }
      const sourceVersion = catalogFileVersion(stats);
      if (previous?.sourceVersion === sourceVersion) continue;
      const head = await readPiTranscriptHead(path, context.signal).catch(
        () => undefined,
      );
      context.signal.throwIfAborted();
      metrics.headersRead++;
      if (!head) continue;
      const after = await stat(path).catch(() => undefined);
      if (!after || sourceVersion !== catalogFileVersion(after)) {
        // A later watch event will revisit bytes that changed during this read.
        continue;
      }
      const created = Date.parse(head.createdAt);
      rows.push({
        ...buildCatalogRow({
          catalogFamily: this.catalogFamily,
          storeKey: this.storeKey,
          sessionId,
          projectPath: head.cwd,
          updatedAtMs: stats.mtimeMs,
          createdAtMs: Number.isFinite(created)
            ? created
            : createdAtMsFromFilename(filename),
          title:
            head.title?.slice(0, SESSION_CATALOG_TITLE_MAX_LENGTH) ??
            head.title,
          fidelity: head.title === undefined ? "identity" : "head",
          sourceVersion,
          location: { kind: "file", path },
        }),
        nativeStorageScope: scope,
        provider: "pi",
      });
    }
    metrics.rows = rows.length;
    const upserts = new Set(rows.map((row) => row.sessionId));
    return {
      sourceVersion: String(context.targetGeneration),
      rows,
      metrics,
      ...(this.changed
        ? {
            partial: true,
            removed: removed.filter((row) => !upserts.has(row.sessionId)),
          }
        : {}),
    };
  }

  private async *transcriptPaths(
    signal: AbortSignal,
    metrics: { cwdDirsVisited: number },
  ): AsyncGenerator<string> {
    const dirs = await readdir(this.storeKey).catch(() => []);
    for (const encoded of dirs) {
      signal.throwIfAborted();
      const cwdDir = join(this.storeKey, encoded);
      const files = await readdir(cwdDir).catch(() => undefined);
      if (!files) continue;
      metrics.cwdDirsVisited++;
      for (const file of files)
        if (file.endsWith(".jsonl")) yield join(cwdDir, file);
    }
  }
}
