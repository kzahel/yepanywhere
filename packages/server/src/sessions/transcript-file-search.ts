import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { ProviderCatalogFamily } from "./provider-catalog-family.js";

/**
 * A text search of the providers' own transcript files that reads no catalog,
 * for when the catalog is suspected of missing or misdating a session. It
 * matches whole records as stored, so tool calls and output count too.
 */

/** Where one provider keeps its transcripts. */
export interface TranscriptRoot {
  family: ProviderCatalogFamily;
  path: string;
}

export interface TranscriptFile {
  family: ProviderCatalogFamily;
  path: string;
  /** The provider's own session id, as its file or folder is named. */
  nativeId: string;
  modifiedMs: number;
}

export interface TranscriptLineMatch {
  line: number;
  timestamp?: string;
  preview: string;
}

const PREVIEW_BEFORE = 80;
const PREVIEW_LENGTH = 240;
const ANTIGRAVITY_LOG = "transcript_full.jsonl";

function nativeIdOf(family: ProviderCatalogFamily, path: string): string {
  // brain/<id>/.system_generated/logs/transcript_full.jsonl
  if (family === "antigravity")
    return basename(dirname(dirname(dirname(path))));
  const name = basename(path, ".jsonl");
  // rollout-<time>-<uuid>, and Pi's <time>_<uuid>
  return (
    /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.exec(name)?.[0] ??
    (family === "grok" ? basename(dirname(path)) : name)
  );
}

/** Transcripts written to at or after `sinceMs`. */
export async function listTranscriptFiles(
  roots: readonly TranscriptRoot[],
  sinceMs: number,
  signal: AbortSignal,
): Promise<TranscriptFile[]> {
  const files: TranscriptFile[] = [];
  const visit = async (
    family: ProviderCatalogFamily,
    folder: string,
  ): Promise<void> => {
    signal.throwIfAborted();
    // A folder that is absent or went away holds nothing to search.
    const entries = await readdir(folder, { withFileTypes: true }).catch(
      () => [],
    );
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) return visit(family, path);
        if (
          !entry.isFile() ||
          (family === "antigravity"
            ? entry.name !== ANTIGRAVITY_LOG
            : !entry.name.endsWith(".jsonl"))
        )
          return;
        const modifiedMs = (await stat(path).catch(() => undefined))?.mtimeMs;
        if (modifiedMs !== undefined && modifiedMs >= sinceMs)
          files.push({
            family,
            path,
            nativeId: nativeIdOf(family, path),
            modifiedMs,
          });
      }),
    );
  };
  for (const { family, path } of roots) await visit(family, path);
  return files;
}

/** The records of one file that hold `query` and are not dated outside the range. */
export async function* searchTranscriptFile(
  path: string,
  query: string,
  { since, before }: { since: number; before: number },
  signal: AbortSignal,
): AsyncGenerator<TranscriptLineMatch> {
  const plain = query.toLowerCase();
  // The same text as a JSON string holds it, for quotes and line breaks.
  const escaped = JSON.stringify(plain).slice(1, -1);
  const lines = createInterface({
    input: createReadStream(path, { signal }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  let line = 0;
  for await (const text of lines) {
    line++;
    const lower = text.toLowerCase();
    const at = Math.max(lower.indexOf(plain), lower.indexOf(escaped));
    if (at < 0) continue;
    const timestamp = /"(?:timestamp|created_at)":"([^"]+)"/.exec(text)?.[1];
    const time = Date.parse(timestamp ?? "");
    if (time < since || time > before) continue;
    const start = Math.max(0, at - PREVIEW_BEFORE);
    yield {
      line,
      ...(timestamp ? { timestamp } : {}),
      preview: text.slice(start, start + PREVIEW_LENGTH),
    };
  }
}
