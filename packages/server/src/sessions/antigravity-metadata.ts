import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { antigravitySummariesPath } from "../sdk/providers/antigravity-runtime.js";
import { physicalProjectPath } from "../projects/launch-project.js";
import { isAbsolutePath } from "../projects/paths.js";
import { statPhysicalBrainTranscript } from "./antigravity-subagent-links.js";
import {
  ANTIGRAVITY_SESSION_ID,
  AntigravitySummariesReader,
  antigravitySummariesVersion,
  type AntigravitySummariesVersion,
  type AntigravitySummaryRow,
} from "./antigravity-summaries.js";
import { catalogFileVersion } from "./catalog-adapters/row.js";

export { ANTIGRAVITY_SESSION_ID };
export const ANTIGRAVITY_METADATA_LIMIT = 2_000;
/** The index rows one whole-index read takes; it also lists every child. */
export const ANTIGRAVITY_SUMMARY_BULK_LIMIT = ANTIGRAVITY_METADATA_LIMIT * 5;
export const ANTIGRAVITY_MODEL_PROBE_PREFIX = "ya-antigravity-models-";
const MAX_SUMMARY_CACHE_PATHS = 16;

function maxDefined(...values: Array<number | undefined>): number | undefined {
  let latest: number | undefined;
  for (const value of values) {
    if (value !== undefined && (latest === undefined || value > latest)) {
      latest = value;
    }
  }
  return latest;
}

/**
 * `AntigravityProvider.readModels()` creates an ephemeral `session/new` in a
 * `tmpdir()` scratch directory because `agy acp` binds auth to `app-data-dir`.
 * Exclude those probes from discovery, external-write tracking, and reading.
 */
export async function isAntigravityModelProbeCwd(
  cwd: string,
): Promise<boolean> {
  if (!basename(cwd).startsWith(ANTIGRAVITY_MODEL_PROBE_PREFIX)) return false;
  const parent = resolve(dirname(cwd));
  const tempRoot = resolve(tmpdir());
  if (parent === tempRoot) return true;
  try {
    return (await realpath(parent)) === (await realpath(tempRoot));
  } catch {
    return false;
  }
}

interface SummaryCacheEntry {
  reader: AntigravitySummariesReader;
  version: AntigravitySummariesVersion;
  /** Rows already point-read at this version. */
  points: Map<string, AntigravitySummaryRow>;
  /** The whole index (up to a limit), read only for a many-conversation pass. */
  bulk?: ReturnType<AntigravitySummariesReader["readAllRowsAsync"]>;
}

// Bounded by MAX_SUMMARY_CACHE_PATHS (16); the summaries read at one database
// version per path, shared across catalog scans and readers in the process.
const summaryCache = new Map<string, SummaryCacheEntry>();

function touchSummaryCache(path: string, entry: SummaryCacheEntry): void {
  summaryCache.delete(path);
  summaryCache.set(path, entry);
  if (summaryCache.size > MAX_SUMMARY_CACHE_PATHS) {
    const oldest = summaryCache.entries().next().value;
    if (oldest) {
      summaryCache.delete(oldest[0]);
      void oldest[1].reader.close();
    }
  }
}

async function evictSummaryCachePath(path: string): Promise<void> {
  const existing = summaryCache.get(path);
  summaryCache.delete(path);
  if (existing) await existing.reader.close();
}

/**
 * Release cached summary readers and their worker handles for one summaries
 * database path or all cached paths. Intended for test cleanup and teardown
 * (especially on Windows where open handles block directory removal).
 */
export async function closeAntigravitySummaryReaders(
  databasePath?: string,
): Promise<void> {
  if (summaryCache.size === 0) return;
  if (databasePath !== undefined) {
    const targets = new Set<string>([databasePath]);
    const physical = await realpath(databasePath).catch(() => undefined);
    if (physical) targets.add(physical);
    const toClose: AntigravitySummariesReader[] = [];
    for (const target of targets) {
      const entry = summaryCache.get(target);
      if (entry) {
        summaryCache.delete(target);
        toClose.push(entry.reader);
      }
    }
    await Promise.all(toClose.map((reader) => reader.close()));
    return;
  }
  const entries = [...summaryCache.values()];
  summaryCache.clear();
  await Promise.all(entries.map((entry) => entry.reader.close()));
}

/** `agy` records each conversation's workspace and lineage in its
 * summaries index. Takes the validated physical
 * conversations scope so symlinked conversation roots cannot pair with a
 * foreign summaries database. Every write to the index changes its version, so
 * one conversation is a point read: only a caller about to look up many passes
 * `bulkLimit`, and its concurrent lookups share one read of the index. A miss
 * in a capped bulk read is a point read too, so children past the cap cannot
 * be promoted to roots. */
async function cliSummary(
  scope: string,
  id: string,
  bulkLimit?: number,
): Promise<AntigravitySummaryRow | undefined> {
  const path = antigravitySummariesPath(scope);
  let version: AntigravitySummariesVersion | undefined;
  try {
    version = await antigravitySummariesVersion(path);
  } catch (error) {
    // Drop the cached snapshot without closing the shared reader so concurrent
    // calls on a transient stat error (e.g. Windows delete-pending sidecar) do
    // not fail or evict the tracker's open worker handle.
    summaryCache.delete(path);
    throw error;
  }
  if (!version) {
    await evictSummaryCachePath(path);
    return undefined;
  }
  let cached = summaryCache.get(path);
  if (
    cached?.bulk &&
    cached.version.key !== version.key &&
    cached.version.withoutWalCtime === version.withoutWalCtime
  ) {
    // This stat may overlap a bulk read that touches the WAL. Sample again
    // after that read has checked and published its version.
    await cached.bulk;
    try {
      version = await antigravitySummariesVersion(path);
    } catch (error) {
      summaryCache.delete(path);
      throw error;
    }
    if (!version) {
      await evictSummaryCachePath(path);
      return undefined;
    }
    cached = summaryCache.get(path);
  }
  if (cached?.version.key !== version.key) {
    const reader = cached?.reader ?? new AntigravitySummariesReader(path);
    cached = { reader, version, points: new Map() };
    touchSummaryCache(path, cached);
  } else {
    touchSummaryCache(path, cached);
  }
  const entry = cached;
  const point = entry.points.get(id);
  if (point) return point;
  if (bulkLimit !== undefined && !entry.bulk) {
    const before = version;
    const bulk = entry.reader
      .readAllRowsAsync(bulkLimit, { keepOpen: true })
      .then(async (result) => {
        const after = await antigravitySummariesVersion(path);
        // SQLite fchowns the WAL when opened as root on Linux. Absorb its
        // ctime bump only if the DB and WAL otherwise stayed put.
        if (after?.withoutWalCtime === before.withoutWalCtime) {
          entry.version = after;
        }
        return result;
      });
    entry.bulk = bulk;
    // A failed read reaches everyone sharing it, and is not kept.
    bulk.catch(() => {
      if (entry.bulk === bulk) entry.bulk = undefined;
    });
  }
  if (entry.bulk) {
    const { rows, complete } = await entry.bulk;
    const hit = rows.get(id);
    if (hit || complete) return hit;
  }
  // Strict point read: an unreadable/poisoned DB must throw so callers
  // preserve prior catalog state instead of promoting a child.
  const row = await entry.reader.readRowStrictAsync(id, { keepOpen: true });
  if (row) entry.points.set(id, row);
  return row;
}

/**
 * Native identity only. No conversation decoding, agent process or
 * authentication. `summaryBulkLimit` is for a caller about to read many
 * conversations: it reads the summaries index once for all of them.
 */
export async function readAntigravityMetadata(
  directory: string,
  id: string,
  options: { summaryBulkLimit?: number } = {},
) {
  if (!ANTIGRAVITY_SESSION_ID.test(id)) return null;
  const base = join(directory, id);
  try {
    const [scope, dbPath] = await Promise.all([
      realpath(directory),
      realpath(`${base}.db`),
    ]);
    if (dirname(dbPath) !== scope || basename(dbPath) !== `${id}.db`)
      throw new Error("Antigravity session escapes its native store");
    const info = await stat(dbPath);
    if (!info.isFile()) throw new Error("Invalid Antigravity database");
    const summary = await cliSummary(scope, id, options.summaryBulkLimit);
    if (!summary?.cwd) return null;
    const {
      cwd,
      title,
      isChild,
      parentConversationId,
      agentName,
      nestingDepth,
      status,
      stepCount,
      lastUserInputMs,
    } = summary;
    if (!isAbsolutePath(cwd))
      throw new Error("Antigravity session has no absolute project path");
    // SQLite may append to the WAL without touching the database itself, and
    // `reconcile_summaries` / `session/resume` can create 0-byte WAL sidecars
    // when opening closed DBs in WAL mode without writing conversation content.
    const walPath = `${base}.db-wal`;
    let walInfo: Stats | undefined;
    try {
      const physical = await realpath(walPath);
      if (dirname(physical) !== scope || basename(physical) !== `${id}.db-wal`)
        throw new Error("Antigravity WAL escapes its native store");
      walInfo = await stat(physical);
      if (!walInfo.isFile()) throw new Error("Invalid Antigravity WAL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const nonEmptyWalInfo = walInfo && walInfo.size > 0 ? walInfo : undefined;
    // Prefer provider-content freshness (`conversation_summaries` timestamps +
    // `transcript_full.jsonl` mtime) over SQLite storage mtimes so 30 s idle
    // checkpoints, 1 h idle reaps, 0-byte WAL opens, and idle WAL ticks never
    // flip read sessions back to unread. Fall back to `.db` / non-empty `.db-wal`
    // mtime only when no content timestamp exists yet (e.g. never-prompted rows).
    const logInfo = await statPhysicalBrainTranscript(
      scope,
      id,
      "transcript_full.jsonl",
    );
    const contentUpdatedAtMs = maxDefined(
      summary.lastModifiedMs,
      lastUserInputMs,
      logInfo?.mtimeMs,
    );
    const updatedAtMs =
      contentUpdatedAtMs ??
      Math.max(info.mtimeMs, nonEmptyWalInfo?.mtimeMs ?? 0);
    // When `transcript_full.jsonl` exists, omit `.db` and `.db-wal` from
    // `sourceVersion` so idle SQLite checkpoints and WAL ticks do not trigger
    // catalog writes, broadcasts, or IssueIndexer re-queues. Keep `.db` and
    // non-empty `.db-wal` before the log exists so early activity still versions.
    const sourceVersionParts = logInfo
      ? [`log:${catalogFileVersion(logInfo)}`]
      : [info, ...(nonEmptyWalInfo ? [nonEmptyWalInfo] : [])].map(
          catalogFileVersion,
        );
    if (summary.lastModifiedMs !== undefined) {
      sourceVersionParts.push(`lmt:${summary.lastModifiedMs}`);
    }
    if (lastUserInputMs !== undefined) {
      sourceVersionParts.push(`lui:${lastUserInputMs}`);
    }
    if (stepCount !== undefined) {
      sourceVersionParts.push(`steps:${stepCount}`);
    }
    if (title) {
      sourceVersionParts.push(`title:${title}`);
    }
    if (isChild) {
      sourceVersionParts.push(`child:${parentConversationId ?? "opaque"}`);
    }
    return {
      scope,
      cwd,
      // `agy` run from its own terminal UI in a linked directory trusts
      // `PWD` and records the link alone. The link is a way to reach the
      // folder, not a project (topics/project-paths.md), so the session is
      // filed under the folder the recorded path names.
      projectPath: await physicalProjectPath(cwd),
      title,
      parentConversationId,
      isChild,
      agentName,
      nestingDepth,
      status,
      stepCount,
      path: dbPath,
      info,
      // `agy` records no creation time; its database appears with the
      // conversation. A filesystem without birth times reports 0.
      createdAtMs: info.birthtimeMs > 0 ? info.birthtimeMs : undefined,
      lastUserInputMs,
      updatedAtMs,
      sourceVersion: sourceVersionParts.join("|"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
