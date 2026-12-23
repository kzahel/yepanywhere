import { lstat } from "node:fs/promises";
import { relative } from "node:path";
import type {
  GitDiffPreviewSkipped,
  GitDiffResult,
  ReviewSourceProjection,
} from "@yep-anywhere/shared";
import { HttpError } from "../middleware/error-handler.js";
import {
  repositoryPathIfExists,
  resolveRepositoryPath,
} from "../review/repositoryPath.js";
import { openCanonicalRootFile } from "../utils/projectFileAccess.js";
import {
  FileTooLargeError,
  readRegularFile,
  readRegularHandle,
} from "../utils/regularFile.js";
import {
  GIT_DIFF_PREVIEW_MAX_LINE_CHARS,
  GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES,
} from "./diffPreviewGuards.js";
import { GIT_NO_EXTERNAL_DIFF_ARGS, runGit, runGitBytes } from "./gitExec.js";

/**
 * The two sides of one working-tree file's diff, for `POST /git/diff`.
 * Both sides resolve the path from the project's directory. Every worktree read
 * goes through the repository path boundary, so neither the request's path nor
 * a symlink in the tree reaches a file outside the project.
 */

export async function getHeadCommit(
  projectPath: string,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(projectPath, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function workingTreeReviewProjections(
  cwd: string,
  path: string,
  staged: boolean,
  status: string,
  againstHead: boolean | undefined,
  origPath: string | undefined,
): Promise<NonNullable<GitDiffResult["reviewProjections"]>> {
  const projections: NonNullable<GitDiffResult["reviewProjections"]> = {
    new: {
      kind: staged && !againstHead ? "index" : "worktree",
      path,
      side: "new",
    },
  };
  if (!againstHead && !staged) {
    projections.old = { kind: "index", path, side: "old" };
    return projections;
  }

  const head = await getHeadCommit(cwd);
  if (head) {
    const oldPath =
      (status === "R" || status === "C") && origPath ? origPath : path;
    projections.old = revisionProjection(head, oldPath, "old");
  }
  return projections;
}

function revisionProjection(
  revision: string,
  path: string,
  side: "old" | "new",
): ReviewSourceProjection {
  return { kind: "revision", revision, path, side };
}

export function workingTreeDiffArgs(
  staged: boolean,
  againstHead: boolean | undefined,
): string[] {
  if (againstHead) {
    return ["diff", "HEAD"];
  }
  return staged ? ["diff", "--cached"] : ["diff"];
}

/**
 * One blob at a revision, or in the index for `""`. The `./` makes Git read
 * the path from the project's directory, where the worktree side reads it. A
 * bare path starts at the repository's top level, which for a project in a
 * subfolder names a sibling's file.
 */
function atRevision(revision: string, path: string): string {
  return `${revision}:./${path}`;
}

/** `git show HEAD:path` can exceed runGit's 1 MB default for large files. */
const AGAINST_HEAD_SHOW_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Get old and new file content for computing a diff.
 * Handles all git status codes (M, A, D, ?, R, etc.).
 */
export async function getFileVersions(
  cwd: string,
  path: string,
  staged: boolean,
  status: string,
  againstHead = false,
  origPath?: string,
): Promise<{ oldContent: Uint8Array; newContent: Uint8Array }> {
  if (againstHead) {
    const oldPath =
      (status === "R" || status === "C") && origPath ? origPath : path;
    const [oldContent, newContent] = await Promise.all([
      status === "?" || status === "A"
        ? Promise.resolve(Buffer.alloc(0))
        : runGitBytes(
            cwd,
            ["show", ...GIT_NO_EXTERNAL_DIFF_ARGS, atRevision("HEAD", oldPath)],
            {
              maxBuffer: AGAINST_HEAD_SHOW_MAX_BUFFER,
            },
          ).then(
            (result) => result.stdout,
            (error) => {
              // Only "absent at HEAD" (file added since) may read as empty.
              // A too-big HEAD version must fail loudly — an empty fallback
              // would render the file as fully added instead of hitting the
              // preview-size skip.
              if (
                (error as NodeJS.ErrnoException).code ===
                "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ) {
                throw error;
              }
              return Buffer.alloc(0);
            },
          ),
      readTrackedWorktreeFile(cwd, path),
    ]);
    return { oldContent, newContent };
  }

  // Untracked: entire file is new
  if (status === "?") {
    const content = await readWorktreeFile(cwd, path);
    return { oldContent: Buffer.alloc(0), newContent: content };
  }

  // Added (staged): new file in index
  if (status === "A") {
    if (staged) {
      const { stdout } = await runGitBytes(cwd, [
        "show",
        ...GIT_NO_EXTERNAL_DIFF_ARGS,
        atRevision("", path),
      ]);
      return { oldContent: Buffer.alloc(0), newContent: stdout };
    }
    // Unstaged add shouldn't normally happen, but handle it
    const content = await readWorktreeFile(cwd, path);
    return { oldContent: Buffer.alloc(0), newContent: content };
  }

  // Deleted
  if (status === "D") {
    const ref = staged ? atRevision("HEAD", path) : atRevision("", path);
    const { stdout } = await runGitBytes(cwd, [
      "show",
      ...GIT_NO_EXTERNAL_DIFF_ARGS,
      ref,
    ]);
    return { oldContent: stdout, newContent: Buffer.alloc(0) };
  }

  // Modified or other statuses
  if (staged) {
    // Staged: compare HEAD to index
    const [oldResult, newResult] = await Promise.all([
      runGitBytes(cwd, [
        "show",
        ...GIT_NO_EXTERNAL_DIFF_ARGS,
        atRevision("HEAD", path),
      ]).catch(() => ({
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      })),
      runGitBytes(cwd, [
        "show",
        ...GIT_NO_EXTERNAL_DIFF_ARGS,
        atRevision("", path),
      ]),
    ]);
    return { oldContent: oldResult.stdout, newContent: newResult.stdout };
  }

  // Unstaged: compare index to working tree
  const [oldResult, newContent] = await Promise.all([
    runGitBytes(cwd, [
      "show",
      ...GIT_NO_EXTERNAL_DIFF_ARGS,
      atRevision("", path),
    ]).catch(() => ({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    })),
    readTrackedWorktreeFile(cwd, path),
  ]);
  return { oldContent: oldResult.stdout, newContent };
}

/** An untracked or newly added file; one that has since gone reads as empty. */
async function readWorktreeFile(cwd: string, path: string): Promise<Buffer> {
  const resolved = await resolveRepositoryPath(cwd, path);
  if (!resolved) return Buffer.alloc(0);
  const content = await readResolvedFile(resolved);
  if (!content) throw new HttpError(400, `Cannot read file: ${path}`);
  return content;
}

/**
 * A tracked path's current content. A deleted file, a submodule and an
 * unreadable file all read as empty; a path outside the project is refused.
 */
async function readTrackedWorktreeFile(
  cwd: string,
  path: string,
): Promise<Buffer> {
  const resolved = await resolveRepositoryPath(cwd, path);
  if (!resolved) return Buffer.alloc(0);
  try {
    return (await readResolvedFile(resolved)) ?? Buffer.alloc(0);
  } catch (error) {
    // Empty would render the file as deleted.
    if (error instanceof FileTooLargeError) throw error;
    return Buffer.alloc(0);
  }
}

/**
 * Read a resolved worktree path if it is a regular file, else null. On Linux
 * each component is opened from its parent's descriptor, starting at the root
 * the path was judged against, so nothing swapped for a link after the
 * containment check is followed. Throws `FileTooLargeError` above the ceiling
 * for diffing a file at all.
 */
async function readResolvedFile({
  root,
  path,
}: {
  root: string;
  path: string;
}): Promise<Buffer | null> {
  if (process.platform !== "linux")
    return readRegularFile(path, GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES);
  const opened = await openCanonicalRootFile(root, relative(root, path));
  if (!opened) return null;
  try {
    return await readRegularHandle(
      opened.handle,
      GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES,
    );
  } finally {
    await opened.handle.close();
  }
}

/** What to show instead of a diff of a file above the ceiling. */
export function fileTooLargeSkip(
  error: FileTooLargeError,
): GitDiffPreviewSkipped {
  return {
    reason: "content-too-large",
    totalBytes: error.size,
    maxTotalBytes: error.maxBytes,
    maxLineCharsLimit: GIT_DIFF_PREVIEW_MAX_LINE_CHARS,
  };
}

/**
 * Answer 400 for a FIFO, socket or device before Git or a read opens it. A
 * directory passes: a submodule is one.
 */
export async function refuseSpecialWorktreeFile(
  cwd: string,
  path: string,
): Promise<void> {
  const resolved = await repositoryPathIfExists(cwd, path);
  if (!resolved) return;
  const stats = await lstat(resolved);
  if (!stats.isFile() && !stats.isDirectory())
    throw new HttpError(400, `Not a regular file: ${path}`);
}
