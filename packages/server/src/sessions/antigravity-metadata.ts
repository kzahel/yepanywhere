import { realpathSync, type Stats } from "node:fs";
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
  type AntigravitySummaryRow,
} from "./antigravity-summaries.js";
import { catalogFileVersion } from "./catalog-adapters/row.js";

export { ANTIGRAVITY_SESSION_ID };
export const ANTIGRAVITY_METADATA_LIMIT = 2_000;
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
export function isAntigravityModelProbeCwd(cwd: string): boolean {
  if (!basename(cwd).startsWith(ANTIGRAVITY_MODEL_PROBE_PREFIX)) return false;
  const parent = resolve(dirname(cwd));
  const tempRoot = resolve(tmpdir());
  if (parent === tempRoot) return true;
  try {
    return realpathSync(parent) === realpathSync(tempRoot);
  } catch {
    return false;
  }
}

// Bounded by MAX_SUMMARY_CACHE_PATHS (16); one parsed summary snapshot per
// summaries database version, shared across catalog scans in the same process.
const summaryCache = new Map<
  string,
  {
    version: string;
    rows: Map<string, AntigravitySummaryRow>;
    complete: boolean;
  }
>();

/** `agy` records each conversation's workspace and lineage in its
 * summaries index. Takes the validated physical
 * conversations scope so symlinked conversation roots cannot pair with a
 * foreign summaries database. On a capped bulk-cache miss, falls back to a
 * targeted point read so children past the cap cannot be promoted to roots. */
async function cliSummary(
  scope: string,
  id: string,
  bulkLimit = ANTIGRAVITY_METADATA_LIMIT * 5,
): Promise<AntigravitySummaryRow | undefined> {
  const path = antigravitySummariesPath(scope);
  const version = await antigravitySummariesVersion(path);
  if (!version) return undefined;
  let cached = summaryCache.get(path);
  if (cached?.version !== version) {
    const reader = new AntigravitySummariesReader(path);
    let snapshot: Awaited<
      ReturnType<AntigravitySummariesReader["readAllRowsAsync"]>
    >;
    try {
      snapshot = await reader.readAllRowsAsync(bulkLimit, { keepOpen: false });
    } finally {
      reader.close();
    }
    cached = { version, rows: snapshot.rows, complete: snapshot.complete };
    summaryCache.delete(path);
    summaryCache.set(path, cached);
    if (summaryCache.size > MAX_SUMMARY_CACHE_PATHS) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
  }
  const hit = cached.rows.get(id);
  if (hit || cached.complete) return hit;
  // Strict point read: an unreadable/poisoned DB on a cache miss must throw
  // so callers preserve prior catalog state instead of promoting a child.
  const reader = new AntigravitySummariesReader(path);
  try {
    return await reader.readRowStrictAsync(id, { keepOpen: false });
  } finally {
    reader.close();
  }
}

/** Native identity only. No conversation decoding, agent process or authentication. */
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
