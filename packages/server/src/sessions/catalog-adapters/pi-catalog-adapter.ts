import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { PI_SESSIONS_DIR } from "../../projects/paths.js";
import {
  SESSION_CATALOG_TITLE_MAX_LENGTH,
  type NativeSessionCatalogAdapter,
  type SessionCatalogAdapterScan,
  type SessionCatalogRow,
  type SessionCatalogScanContext,
} from "../catalog-types.js";
import { readPiTranscriptHead } from "../pi-transcript-head.js";
import { buildCatalogRow, fileSourceVersion, isWithinScanMode } from "./row.js";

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
  private readonly sessionsDir: string;

  constructor(options: PiCatalogAdapterOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? PI_SESSIONS_DIR;
    this.storeKey = this.sessionsDir;
  }

  async scan(
    context: SessionCatalogScanContext,
  ): Promise<SessionCatalogAdapterScan> {
    const rows: SessionCatalogRow[] = [];
    let cwdDirsVisited = 0;
    let transcriptsSeen = 0;
    let headersRead = 0;
    let skippedByMode = 0;
    let newestMs = 0;

    let cwdEntries: string[];
    try {
      cwdEntries = await readdir(this.sessionsDir);
    } catch {
      return { sourceVersion: "absent", rows: [], metrics: {} };
    }

    const nativeStorageScope = await realpath(this.sessionsDir);
    context.signal.throwIfAborted();
    for (const encoded of cwdEntries) {
      context.signal.throwIfAborted();
      const cwdDir = join(this.sessionsDir, encoded);
      let files: string[];
      try {
        files = await readdir(cwdDir);
      } catch {
        continue; // a stray file at the store root
      }
      cwdDirsVisited += 1;

      for (const file of files) {
        context.signal.throwIfAborted();
        if (!file.endsWith(".jsonl")) continue;
        const sessionId = sessionIdFromFilename(file);
        if (!sessionId) continue;
        transcriptsSeen += 1;

        const filePath = join(cwdDir, file);
        let mtimeMs: number;
        let size: number;
        try {
          const stats = await stat(filePath);
          mtimeMs = stats.mtimeMs;
          size = stats.size;
        } catch {
          continue; // vanished between readdir and stat
        }
        if (!isWithinScanMode(context.mode, mtimeMs)) {
          skippedByMode += 1;
          continue;
        }

        const head = await readPiTranscriptHead(filePath, context.signal).catch(
          () => undefined,
        );
        context.signal.throwIfAborted();
        headersRead += 1;
        if (!head) continue;
        const created = Date.parse(head.createdAt);
        newestMs = Math.max(newestMs, mtimeMs);

        rows.push({
          ...buildCatalogRow({
            catalogFamily: this.catalogFamily,
            storeKey: this.storeKey,
            sessionId,
            projectPath: head.cwd,
            updatedAtMs: mtimeMs,
            createdAtMs: Number.isFinite(created)
              ? created
              : createdAtMsFromFilename(file),
            title:
              head.title?.slice(0, SESSION_CATALOG_TITLE_MAX_LENGTH) ??
              head.title,
            fidelity: head.title === undefined ? "identity" : "head",
            sourceVersion: fileSourceVersion(mtimeMs, size),
            location: { kind: "file", path: filePath },
          }),
          nativeStorageScope,
          provider: "pi",
        });
      }
    }

    return {
      sourceVersion: `${cwdDirsVisited}:${rows.length}:${Math.trunc(newestMs)}`,
      rows,
      metrics: {
        cwdDirsVisited,
        transcriptsSeen,
        headersRead,
        skippedByMode,
        rows: rows.length,
      },
    };
  }
}
