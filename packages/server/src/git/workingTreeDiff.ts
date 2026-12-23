import { readFile, stat } from "node:fs/promises";
import type {
  GitDiffPreviewSkipped,
  GitDiffResult,
  ReviewSourceProjection,
} from "@yep-anywhere/shared";
import {
  repositoryFilePathIfExists,
  repositoryPathIfExists,
} from "../review/repositoryPath.js";
import {
  GIT_DIFF_PREVIEW_MAX_LINE_CHARS,
  GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES,
} from "./diffPreviewGuards.js";
import { GIT_NO_EXTERNAL_DIFF_ARGS, runGit, runGitBytes } from "./gitExec.js";

/**
 * The two sides of one working-tree file's diff, for `POST /git/diff`.
 * Every worktree read resolves through the repository path boundary, so
 * neither the request's path nor a symlink in the tree reaches a file
 * outside the project.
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

/** Reject an untracked file before reading only when it exceeds the source ceiling. */
export async function getUntrackedDiffPreviewSizeSkip(
  cwd: string,
  path: string,
): Promise<GitDiffPreviewSkipped | null> {
  const resolved = await repositoryFilePathIfExists(cwd, path);
  if (!resolved) return null;
  const stats = await stat(resolved);
  if (stats.size <= GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES) return null;

  return {
    reason: "content-too-large",
    totalBytes: stats.size,
    maxTotalBytes: GIT_DIFF_PREVIEW_MAX_TOTAL_BYTES,
    maxLineCharsLimit: GIT_DIFF_PREVIEW_MAX_LINE_CHARS,
  };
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
            ["show", ...GIT_NO_EXTERNAL_DIFF_ARGS, `HEAD:${oldPath}`],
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
        `:${path}`,
      ]);
      return { oldContent: Buffer.alloc(0), newContent: stdout };
    }
    // Unstaged add shouldn't normally happen, but handle it
    const content = await readWorktreeFile(cwd, path);
    return { oldContent: Buffer.alloc(0), newContent: content };
  }

  // Deleted
  if (status === "D") {
    const ref = staged ? `HEAD:${path}` : `:${path}`;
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
        `HEAD:${path}`,
      ]).catch(() => ({
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      })),
      runGitBytes(cwd, ["show", ...GIT_NO_EXTERNAL_DIFF_ARGS, `:${path}`]),
    ]);
    return { oldContent: oldResult.stdout, newContent: newResult.stdout };
  }

  // Unstaged: compare index to working tree
  const [oldResult, newContent] = await Promise.all([
    runGitBytes(cwd, ["show", ...GIT_NO_EXTERNAL_DIFF_ARGS, `:${path}`]).catch(
      () => ({
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      }),
    ),
    readTrackedWorktreeFile(cwd, path),
  ]);
  return { oldContent: oldResult.stdout, newContent };
}

/** An untracked or newly added file; one that has since gone reads as empty. */
async function readWorktreeFile(cwd: string, path: string): Promise<Buffer> {
  const resolved = await repositoryFilePathIfExists(cwd, path);
  return resolved ? readFile(resolved) : Buffer.alloc(0);
}

/**
 * A tracked path's current content. A deleted file, a submodule and an
 * unreadable file all read as empty; a path outside the project is refused.
 */
async function readTrackedWorktreeFile(
  cwd: string,
  path: string,
): Promise<Buffer> {
  const resolved = await repositoryPathIfExists(cwd, path);
  if (!resolved) return Buffer.alloc(0);
  return readFile(resolved).catch(() => Buffer.alloc(0));
}
