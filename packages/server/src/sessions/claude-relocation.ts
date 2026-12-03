import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fromUrlProjectId, type NativeSessionRef } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import { claudeCwdProjectDirectory } from "../projects/claude-project-directory.js";
import type {
  SessionIdentity,
  SessionIdentityStore,
} from "./SessionIdentityStore.js";
import type { SessionCatalogRow } from "./catalog-types.js";

/*
 * Claude Code keeps one transcript per session in the projects-store folder
 * named after its working directory. Entering or leaving a worktree renames
 * that file into the new directory's folder and appends a `relocated` record;
 * the per-turn metadata block repeats the latest one. Claude keeps no second
 * copy, and a `--resume <id>` without a project selector searches the launch
 * directory's folder first and wins on a stale copy there
 * (topics/session-identity.md#claude-transcript-relocation).
 */

/** Claude restamps its metadata every turn, so the tail carries the latest. */
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/** False only when the path is known to be absent; unreadable counts as there. */
async function present(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Every entry of one Claude projects store through which Claude can open
 * `<id>.jsonl`, including folders reached through a link, since Claude follows
 * links when it searches.
 */
async function claudeTranscriptFolders(
  projectsRoot: string,
  nativeId: string,
): Promise<string[]> {
  const file = `${nativeId}.jsonl`;
  const folders = (await readdir(projectsRoot)).map((name) =>
    join(projectsRoot, name),
  );
  const held = await Promise.all(
    folders.map((folder) => present(join(folder, file))),
  );
  return folders.filter((_, index) => held[index]);
}

/**
 * Refuse a selector-free resume unless the bound file is the only copy of the
 * session in its store, so Claude's id search can resolve to nothing else.
 */
export async function assertSoleClaudeTranscript(
  scope: string,
  nativeId: string,
): Promise<void> {
  const folders: string[] = await claudeTranscriptFolders(
    dirname(scope),
    nativeId,
  ).catch(() => []);
  if (folders.length !== 1 || folders[0] !== scope)
    throw new Error(
      folders.includes(scope)
        ? "Claude native source cannot be addressed by the native project selector or cwd: another copy of this session's transcript exists"
        : "Claude native source cannot be addressed by the native project selector or cwd: the bound transcript is missing",
    );
}

/**
 * Recent store scans that found anything but a single copy, so a conflict that
 * persists does not rescan the store on every catalogue read. A single copy is
 * always rescanned before it is trusted.
 */
const ambiguousScans = new Map<string, number>();
const AMBIGUOUS_SCAN_REUSE_MS = 5_000;
const AMBIGUOUS_SCAN_LIMIT = 256;

/** The relocation facts this session's own records state in a transcript tail. */
interface ClaudeRelocationFacts {
  relocatedCwd?: string;
  worktrees: Array<{ originalCwd: string; worktreePath: string }>;
}

async function readRelocationFacts(
  transcript: string,
  nativeId: string,
): Promise<ClaudeRelocationFacts> {
  const handle = await open(transcript, "r");
  let text: string;
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    text = buffer.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
  const facts: ClaudeRelocationFacts = { worktrees: [] };
  for (const line of text.split("\n")) {
    if (!line.includes('"relocated"') && !line.includes('"worktree-state"'))
      continue;
    let record: {
      type?: unknown;
      sessionId?: unknown;
      relocatedCwd?: unknown;
      worktreeSession?: { originalCwd?: unknown; worktreePath?: unknown };
    };
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.sessionId !== nativeId) continue;
    if (record.type === "relocated" && typeof record.relocatedCwd === "string")
      facts.relocatedCwd = record.relocatedCwd;
    const worktree = record.worktreeSession;
    if (
      record.type === "worktree-state" &&
      typeof worktree?.originalCwd === "string" &&
      typeof worktree.worktreePath === "string"
    )
      facts.worktrees.push({
        originalCwd: worktree.originalCwd,
        worktreePath: worktree.worktreePath,
      });
  }
  return facts;
}

/** The saved project as selected and as resolved; Claude records the latter. */
async function savedProjectPaths(savedProjectPath: string) {
  const paths = new Set([savedProjectPath]);
  const physical = await realpath(savedProjectPath).catch(() => undefined);
  if (physical) paths.add(physical);
  return paths;
}

/** Whether Claude recorded `directory` as a worktree of the saved project. */
function isSavedProjectWorktree(
  facts: ClaudeRelocationFacts,
  directory: string,
  savedPaths: ReadonlySet<string>,
) {
  return facts.worktrees.some(
    (worktree) =>
      worktree.worktreePath === directory &&
      savedPaths.has(worktree.originalCwd),
  );
}

/**
 * Whether a bound Claude transcript records `worktreePath` as a worktree of
 * the saved project. Claude continues such a session in the directory it is
 * started in once the worktree is gone.
 */
export async function isRecordedClaudeWorktree(
  native: NativeSessionRef,
  worktreePath: string,
  savedProjectPath: string,
): Promise<boolean> {
  const facts = await readRelocationFacts(
    join(native.storageScope, `${native.id}.jsonl`),
    native.id,
  ).catch(() => undefined);
  return (
    facts !== undefined &&
    isSavedProjectWorktree(
      facts,
      worktreePath,
      await savedProjectPaths(savedProjectPath),
    )
  );
}

/** Verdicts per transcript file version; the store checks always rerun. */
const transcriptVerdicts = new Map<string, Promise<string | undefined>>();
const TRANSCRIPT_VERDICT_LIMIT = 256;

/**
 * Why Claude's own records do not show it moved the transcript into
 * `observed` on behalf of the saved project. Undefined means they do.
 */
async function transcriptRelocationRefusal(
  observed: NativeSessionRef,
  savedProjectPath: string,
): Promise<string | undefined> {
  const facts = await readRelocationFacts(
    join(observed.storageScope, `${observed.id}.jsonl`),
    observed.id,
  ).catch(() => undefined);
  if (!facts) return "transcript-unreadable";
  const directory = facts.relocatedCwd;
  if (!directory) return "no-relocation-record";
  if (claudeCwdProjectDirectory(directory) !== basename(observed.storageScope))
    return "relocation-names-another-folder";
  const savedPaths = await savedProjectPaths(savedProjectPath);
  if (
    savedPaths.has(directory) ||
    isSavedProjectWorktree(facts, directory, savedPaths)
  )
    return undefined;
  return "relocation-outside-saved-project";
}

/**
 * Why `observed` is not the bound session's transcript after a Claude move.
 * Undefined means it is: the bound file is gone, `observed` holds the only
 * copy in the same store as a regular file, and the session's latest
 * relocation record names its directory as the saved project or a worktree
 * Claude recorded for it.
 */
async function claudeRelocationRefusal(
  bound: NativeSessionRef,
  observed: NativeSessionRef,
  savedProjectPath: string,
): Promise<string | undefined> {
  const root = dirname(observed.storageScope);
  if (
    bound.family !== "claude" ||
    observed.family !== "claude" ||
    bound.id !== observed.id ||
    bound.storageScope === observed.storageScope ||
    dirname(bound.storageScope) !== root
  )
    return "not-a-same-store-move";
  if (await present(join(bound.storageScope, `${bound.id}.jsonl`)))
    return "bound-transcript-present";
  const scanKey = `${root}\0${observed.id}`;
  const scannedAt = ambiguousScans.get(scanKey);
  if (
    scannedAt !== undefined &&
    Date.now() - scannedAt < AMBIGUOUS_SCAN_REUSE_MS
  )
    return "transcript-copies-ambiguous";
  const folders = await claudeTranscriptFolders(root, observed.id).catch(
    () => undefined,
  );
  if (folders?.length !== 1 || folders[0] !== observed.storageScope) {
    if (ambiguousScans.size >= AMBIGUOUS_SCAN_LIMIT) ambiguousScans.clear();
    ambiguousScans.set(scanKey, Date.now());
    return "transcript-copies-ambiguous";
  }
  ambiguousScans.delete(scanKey);
  const file = await lstat(
    join(observed.storageScope, `${observed.id}.jsonl`),
  ).catch(() => undefined);
  if (!file?.isFile()) return "transcript-not-a-regular-file";
  const key = JSON.stringify([
    observed.storageScope,
    observed.id,
    file.dev,
    file.ino,
    file.size,
    file.mtimeMs,
    savedProjectPath,
  ]);
  let verdict = transcriptVerdicts.get(key);
  if (!verdict) {
    if (transcriptVerdicts.size >= TRANSCRIPT_VERDICT_LIMIT)
      transcriptVerdicts.delete(transcriptVerdicts.keys().next().value!);
    verdict = transcriptRelocationRefusal(observed, savedProjectPath);
    transcriptVerdicts.set(key, verdict);
  }
  return verdict;
}

/** Bindings of this Claude native id in other folders of the same store. */
function sameStoreClaims(
  identities: Pick<SessionIdentityStore, "lookupViewerNative">,
  observed: NativeSessionRef,
) {
  return identities
    .lookupViewerNative(observed.family, observed.id)
    .filter(
      (identity) =>
        identity.native !== null &&
        identity.native.storageScope !== observed.storageScope &&
        dirname(identity.native.storageScope) ===
          dirname(observed.storageScope),
    );
}

/**
 * Folders a followed binding has left, per native id. A cached projection of
 * a row observed there before the move names the old file and is dropped.
 */
const movedAway = new Set<string>();
const MOVED_AWAY_LIMIT = 1024;

/** Whether a followed binding of `nativeId` has left `scope`. */
export function claudeBindingLeft(scope: string, nativeId: string) {
  return movedAway.size > 0 && movedAway.has(`${scope}\0${nativeId}`);
}

/** Withheld observations already logged, so a re-read does not repeat them. */
const reportedWithheld = new Set<string>();
const REPORTED_WITHHELD_LIMIT = 1024;

/** Log a withheld catalogue observation once per row, binding and reason. */
function reportWithheldObservation(
  row: Readonly<SessionCatalogRow>,
  reason: string,
  boundScopes: readonly string[],
) {
  const key = JSON.stringify([
    row.catalogFamily,
    row.nativeStorageScope,
    row.sessionId,
    reason,
    boundScopes,
  ]);
  if (reportedWithheld.has(key)) return;
  if (reportedWithheld.size >= REPORTED_WITHHELD_LIMIT)
    reportedWithheld.clear();
  reportedWithheld.add(key);
  getLogger().warn(
    {
      event: "session_identity_observation_withheld",
      family: row.catalogFamily,
      nativeSessionId: row.sessionId,
      observedScope: row.nativeStorageScope,
      boundScopes,
      reason,
    },
    "Withheld a session observation that conflicts with its saved binding",
  );
}

/**
 * Rebind a conflicting Claude observation to its session when Claude moved
 * the bound transcript there. Anything unverified stays withheld and logged.
 */
export async function followClaudeRelocation(
  row: Readonly<SessionCatalogRow>,
  observed: NativeSessionRef,
  identities: Pick<
    SessionIdentityStore,
    "lookupViewerNative" | "relocateNative"
  >,
): Promise<SessionIdentity | undefined> {
  const claims =
    row.catalogFamily === "claude" ? sameStoreClaims(identities, observed) : [];
  const boundScopes = claims.map((identity) => identity.native!.storageScope);
  const bound = claims.length === 1 ? claims[0] : undefined;
  const reason =
    row.catalogFamily !== "claude"
      ? "identity-conflict"
      : !bound
        ? "no-single-bound-session"
        : await claudeRelocationRefusal(
            bound.native!,
            observed,
            fromUrlProjectId(bound.projectId),
          );
  if (reason || !bound) {
    reportWithheldObservation(row, reason ?? "identity-conflict", boundScopes);
    return undefined;
  }
  // Claude may have moved the file again while it was read. A move that
  // lands between this check and the update is followed back on a later read.
  const stillMoved =
    (await present(join(observed.storageScope, `${observed.id}.jsonl`))) &&
    !(await present(join(bound.native!.storageScope, `${observed.id}.jsonl`)));
  const moved = stillMoved
    ? identities.relocateNative(bound.sessionId, bound.native!, observed)
    : undefined;
  if (moved) {
    if (movedAway.size >= MOVED_AWAY_LIMIT) movedAway.clear();
    movedAway.add(`${bound.native!.storageScope}\0${observed.id}`);
    movedAway.delete(`${observed.storageScope}\0${observed.id}`);
    getLogger().info(
      {
        event: "claude_transcript_relocation_followed",
        sessionId: bound.sessionId,
        fromScope: bound.native!.storageScope,
        toScope: observed.storageScope,
      },
      "Followed Claude's move of a session transcript",
    );
  } else reportWithheldObservation(row, "binding-changed", boundScopes);
  return moved;
}
