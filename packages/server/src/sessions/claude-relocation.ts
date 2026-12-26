import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  fromUrlProjectId,
  isClaudeProviderName,
  type NativeSessionRef,
  type ProviderName,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import { claudeCwdProjectDirectory } from "../projects/claude-project-directory.js";
import type {
  SessionIdentity,
  SessionIdentityStore,
} from "./SessionIdentityStore.js";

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

/** A spelling alias must name a real directory entry in the same store. */
async function isClaudeScopeAlias(bound: string, observed: string) {
  if (bound === observed || dirname(bound) !== dirname(observed)) return false;
  const [previous, physical] = await Promise.all([
    lstat(resolve(bound)),
    realpath(bound),
  ]).catch(() => []);
  return previous?.isDirectory() === true && physical === observed;
}

async function inspectClaudeTranscript(scope: string, nativeId: string) {
  const name = `${nativeId}.jsonl`;
  const file = await lstat(join(scope, name)).catch(() => undefined);
  if (!file?.isFile()) return { reason: "transcript-not-a-regular-file" };
  if ((await realpath(scope).catch(() => undefined)) !== scope)
    return { reason: "observed-scope-not-physical" };
  // A case-insensitive stat can succeed even when the stored name differs.
  const names = await readdir(scope).catch(() => undefined);
  if (!names?.includes(name)) return { reason: "transcript-filename-mismatch" };
  return { file };
}

/**
 * Refuse a selector-free resume unless the bound file is the only copy of the
 * session in its store, so Claude's id search can resolve to nothing else.
 */
export async function assertSoleClaudeTranscript(
  scope: string,
  nativeId: string,
): Promise<void> {
  const physical = await realpath(scope).catch(() => undefined);
  const verified =
    physical !== undefined &&
    (scope === physical || (await isClaudeScopeAlias(scope, physical))) &&
    (await inspectClaudeTranscript(physical, nativeId)).file !== undefined;
  const folders = verified
    ? await claudeTranscriptFolders(dirname(physical), nativeId).catch(() => [])
    : [];
  if (folders.length !== 1 || folders[0] !== physical)
    throw new Error(
      physical && folders.includes(physical)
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

/** Prove a physical scope alias or a transcript move within one store. */
async function proveClaudeRelocation(
  bound: NativeSessionRef,
  observed: NativeSessionRef,
  savedProjectPath: string,
): Promise<{ kind: "scope-alias" | "move" } | { reason: string }> {
  const root = dirname(observed.storageScope);
  const boundPresent = await present(
    join(bound.storageScope, `${bound.id}.jsonl`),
  );
  const alias =
    boundPresent &&
    (await isClaudeScopeAlias(bound.storageScope, observed.storageScope));
  if (boundPresent && !alias) return { reason: "bound-transcript-present" };
  const scanKey = `${observed.storageScope}\0${observed.id}`;
  const scannedAt = ambiguousScans.get(scanKey);
  if (
    scannedAt !== undefined &&
    Date.now() - scannedAt < AMBIGUOUS_SCAN_REUSE_MS
  )
    return { reason: "transcript-copies-ambiguous" };
  const folders = await claudeTranscriptFolders(root, observed.id).catch(
    () => undefined,
  );
  if (folders?.length !== 1 || folders[0] !== observed.storageScope) {
    if (ambiguousScans.size >= AMBIGUOUS_SCAN_LIMIT) ambiguousScans.clear();
    ambiguousScans.set(scanKey, Date.now());
    return { reason: "transcript-copies-ambiguous" };
  }
  ambiguousScans.delete(scanKey);
  const transcript = await inspectClaudeTranscript(
    observed.storageScope,
    observed.id,
  );
  if (!transcript.file) return { reason: transcript.reason };
  if (alias) return { kind: "scope-alias" };

  const { file } = transcript;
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
  const reason = await verdict;
  return reason ? { reason } : { kind: "move" };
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
const movedAway = new WeakMap<SessionIdentityStore, Set<string>>();
const MOVED_AWAY_LIMIT = 1024;

/** Whether a followed binding of `nativeId` has left `scope`. */
export function claudeBindingLeft(
  identities: SessionIdentityStore,
  scope: string,
  nativeId: string,
) {
  return movedAway.get(identities)?.has(`${scope}\0${nativeId}`) ?? false;
}

/** Withheld observations already logged, so a re-read does not repeat them. */
const reportedWithheld = new WeakMap<
  SessionIdentityStore,
  Map<string, string>
>();
const REPORTED_WITHHELD_LIMIT = 1024;

function withheldTranscriptKey(observed: NativeSessionRef) {
  return JSON.stringify([
    observed.family,
    dirname(observed.storageScope),
    observed.id,
  ]);
}

/** Log a withheld catalogue observation once per row, binding and reason. */
export function reportWithheldObservation(
  identities: SessionIdentityStore,
  observed: NativeSessionRef,
  reason: string,
  boundScopes: readonly string[],
) {
  const transcript = withheldTranscriptKey(observed);
  const key = JSON.stringify([
    transcript,
    observed.storageScope,
    reason,
    boundScopes,
  ]);
  let reports = reportedWithheld.get(identities);
  if (!reports) {
    reports = new Map();
    reportedWithheld.set(identities, reports);
  }
  if (reports.has(key)) return;
  if (reports.size >= REPORTED_WITHHELD_LIMIT) reports.clear();
  reports.set(key, transcript);
  getLogger().warn(
    {
      event: "session_identity_observation_withheld",
      family: observed.family,
      nativeSessionId: observed.id,
      observedScope: observed.storageScope,
      boundScopes,
      reason,
    },
    "Withheld a session observation that conflicts with its saved binding",
  );
}

/** Rebind a conflicting observation after proving a Claude move or scope alias. */
export async function followClaudeRelocation(
  observed: NativeSessionRef,
  identities: SessionIdentityStore,
  signal?: AbortSignal,
  provider: ProviderName = observed.family,
): Promise<SessionIdentity | undefined> {
  if (signal?.aborted) return undefined;
  const claude = observed.family === "claude" && isClaudeProviderName(provider);
  const claims = claude ? sameStoreClaims(identities, observed) : [];
  if (claude && claims.length === 0) {
    // Another reader can finish the rebind after discovery reported a conflict.
    const rebound = identities.lookupNative(observed);
    if (rebound) return rebound;
  }
  const boundScopes = claims.map((identity) => identity.native!.storageScope);
  const bound = claims.length === 1 ? claims[0] : undefined;
  if (!bound?.native) {
    reportWithheldObservation(
      identities,
      observed,
      claude ? "no-single-bound-session" : "identity-conflict",
      boundScopes,
    );
    return undefined;
  }
  const previous = bound.native;
  const proof = await proveClaudeRelocation(
    previous,
    observed,
    fromUrlProjectId(bound.projectId),
  );
  if (signal?.aborted) return undefined;
  if ("reason" in proof) {
    reportWithheldObservation(identities, observed, proof.reason, boundScopes);
    return undefined;
  }
  // Claude may have moved the source again while YA read the proof.
  const stillMatches =
    (await inspectClaudeTranscript(observed.storageScope, observed.id)).file &&
    (proof.kind === "scope-alias"
      ? await isClaudeScopeAlias(previous.storageScope, observed.storageScope)
      : !(await present(join(previous.storageScope, `${previous.id}.jsonl`))));
  if (signal?.aborted) return undefined;
  const moved = stillMatches
    ? identities.relocateNative(bound.sessionId, previous, observed)
    : undefined;
  if (moved) {
    const transcript = withheldTranscriptKey(observed);
    const reports = reportedWithheld.get(identities);
    if (reports) {
      for (const [key, reportedTranscript] of reports)
        if (reportedTranscript === transcript) reports.delete(key);
    }
    let departed = movedAway.get(identities);
    if (!departed) {
      departed = new Set();
      movedAway.set(identities, departed);
    }
    if (departed.size >= MOVED_AWAY_LIMIT) departed.clear();
    departed.add(`${previous.storageScope}\0${observed.id}`);
    departed.delete(`${observed.storageScope}\0${observed.id}`);
    getLogger().info(
      {
        event:
          proof.kind === "scope-alias"
            ? "claude_transcript_scope_canonicalized"
            : "claude_transcript_relocation_followed",
        sessionId: bound.sessionId,
        fromScope: previous.storageScope,
        toScope: observed.storageScope,
      },
      proof.kind === "scope-alias"
        ? "Canonicalized a Claude session transcript folder"
        : "Followed Claude's move of a session transcript",
    );
  } else
    reportWithheldObservation(
      identities,
      observed,
      "binding-changed",
      boundScopes,
    );
  return moved;
}
