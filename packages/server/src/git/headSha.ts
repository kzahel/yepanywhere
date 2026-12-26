import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { getLogger } from "../logging/logger.js";
import { runGit } from "./gitExec.js";
import { findGitDirs, ignoreMissing, pathExists } from "./worktrees.js";

/**
 * HEAD's commit id read from the repository's own files instead of a `git`
 * process. Cache validators (blame, author palette, file projections) ask
 * for HEAD on every poll, and a process per ask was a measurable share of
 * server CPU. Reading HEAD costs a few small file reads.
 *
 * Covered: a `.git` directory or a `gitdir:` file (linked worktrees,
 * submodules), `commondir`, symbolic or detached HEAD, loose or packed refs.
 * Anything else, notably reftable storage or a nested symbolic ref, defers
 * to `git rev-parse` and logs that it did. Returns null when HEAD names no
 * commit (an unborn branch) or the path is not inside a repository.
 */
export async function readHeadSha(cwd: string): Promise<string | null> {
  const repo = await findGitDirs(cwd, stat);
  if (!repo) return null;
  if (await pathExists(join(repo.commonDir, "reftable")))
    return revParseHead(cwd, "reftable ref storage");
  const head = (await readFile(join(repo.gitDir, "HEAD"), "utf8")).trim();
  if (OBJECT_ID.test(head)) return head;
  const ref = /^ref: (refs\/\S+)$/.exec(head)?.[1];
  if (!ref) return revParseHead(cwd, "unrecognized HEAD");
  // Per-worktree refs live beside HEAD; shared branch refs in the common dir.
  for (const dir of new Set([repo.gitDir, repo.commonDir])) {
    const loose = await readFile(join(dir, ref), "utf8").catch(ignoreMissing);
    if (loose === null) continue;
    const value = loose.trim();
    if (OBJECT_ID.test(value)) return value;
    return revParseHead(cwd, "symbolic branch ref");
  }
  return (await readPackedRefs(repo.commonDir)).get(ref) ?? null;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

interface PackedRefsCacheEntry {
  validator: string;
  refs: Map<string, string>;
}

/** Packed refs can be large; parse once per file version. */
const packedRefsCache = new Map<string, PackedRefsCacheEntry>();

async function readPackedRefs(commonDir: string): Promise<Map<string, string>> {
  const file = join(commonDir, "packed-refs");
  const info = await stat(file).catch(ignoreMissing);
  if (!info) return new Map();
  const validator = `${info.ino}:${info.mtimeMs}:${info.size}`;
  const cached = packedRefsCache.get(file);
  if (cached?.validator === validator) return cached.refs;
  const refs = new Map<string, string>();
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/\S+)$/.exec(line);
    if (match?.[1] && match[2]) refs.set(match[2], match[1]);
  }
  packedRefsCache.set(file, { validator, refs });
  return refs;
}

const deferredLayouts = new Set<string>();

async function revParseHead(
  cwd: string,
  reason: string,
): Promise<string | null> {
  if (!deferredLayouts.has(`${cwd}\0${reason}`)) {
    deferredLayouts.add(`${cwd}\0${reason}`);
    getLogger().debug(
      { event: "git_head_read_deferred", cwd, reason },
      "GIT_HEAD: reading HEAD through git",
    );
  }
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
    const sha = stdout.trim();
    return OBJECT_ID.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
