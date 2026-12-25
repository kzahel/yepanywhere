import type {
  GitDiffResult,
  GitFileChange,
  GitFileDiffMode,
  ReviewCommentRevision,
} from "@yep-anywhere/shared";
import { api } from "../api/client";

/**
 * Which revision a diff pane shows: the working tree (an `uncommitted`
 * comment anchor) or a specific commit (a `sha` anchor). The commit browser
 * reuses this whole diff+comment stack by passing `{ kind: "commit", sha }`,
 * so a comment left on a commit diff flows through the exact same
 * relocation/compose pipeline as a working-tree comment.
 */
export type GitDiffSource =
  | { kind: "worktree" }
  | { kind: "working-tree-history" }
  | { kind: "commit"; sha: string }
  | { kind: "comparison"; baseSha: string; headSha: string }
  | { kind: "inclusive-comparison"; baseSha: string; headSha: string }
  | { kind: "file-projection"; mode: GitFileDiffMode };

export const WORKTREE_SOURCE: GitDiffSource = { kind: "worktree" };
const WORKING_TREE_HISTORY_SOURCE: GitDiffSource = {
  kind: "working-tree-history",
};

export function revisionForDiffSource(
  source: GitDiffSource,
): string | undefined {
  if (source.kind === "commit") return source.sha;
  if (source.kind === "comparison" || source.kind === "inclusive-comparison") {
    return source.headSha;
  }
  return undefined;
}

/**
 * Rebuild a source from its primitives. Effects depend on (kind, sha) rather
 * than the source object, whose identity changes every render.
 */
export function sourceFromPrimitives(
  kind: GitDiffSource["kind"],
  baseSha: string,
  headSha: string,
  fileDiffMode: GitFileDiffMode,
): GitDiffSource {
  return kind === "commit"
    ? { kind: "commit", sha: baseSha }
    : kind === "comparison" || kind === "inclusive-comparison"
      ? { kind, baseSha, headSha }
      : kind === "file-projection"
        ? { kind: "file-projection", mode: fileDiffMode }
        : kind === "working-tree-history"
          ? WORKING_TREE_HISTORY_SOURCE
          : WORKTREE_SOURCE;
}

export function fetchDiffForSource(
  projectId: string,
  file: GitFileChange,
  source: GitDiffSource,
  fullContext?: boolean,
  ignoreWhitespace?: boolean,
): Promise<GitDiffResult> {
  if (source.kind === "commit") {
    return api.getGitCommitDiff(projectId, {
      sha: source.sha,
      path: file.path,
      status: file.status,
      ...(file.origPath ? { origPath: file.origPath } : {}),
      fullContext,
      ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
    });
  }
  if (source.kind === "comparison" || source.kind === "inclusive-comparison") {
    const getDiff =
      source.kind === "inclusive-comparison"
        ? api.getGitInclusiveComparisonDiff
        : api.getGitComparisonDiff;
    return getDiff(projectId, {
      baseSha: source.baseSha,
      headSha: source.headSha,
      path: file.path,
      status: file.status,
      ...(file.origPath ? { origPath: file.origPath } : {}),
      fullContext,
      ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
    });
  }
  if (source.kind === "file-projection") {
    return api.getGitFileProjectionDiff(projectId, {
      path: file.path,
      mode: source.mode,
      ...(file.origPath ? { origPath: file.origPath } : {}),
      fullContext,
    });
  }
  return api.getGitDiff(projectId, {
    path: file.path,
    staged: file.staged,
    status: file.status,
    ...(source.kind === "working-tree-history"
      ? {
          againstHead: true,
          ...(file.origPath ? { origPath: file.origPath } : {}),
        }
      : {}),
    fullContext,
    ...(ignoreWhitespace ? { ignoreWhitespace: true } : {}),
  });
}

export function commentRevisionsForSource(source: GitDiffSource):
  | {
      old: ReviewCommentRevision;
      new: ReviewCommentRevision;
    }
  | undefined {
  if (source.kind === "commit") {
    const revision: ReviewCommentRevision = {
      kind: "sha",
      sha: source.sha,
    };
    return { old: revision, new: revision };
  }
  if (source.kind === "comparison" || source.kind === "inclusive-comparison") {
    return {
      old: { kind: "sha", sha: source.baseSha },
      new: { kind: "sha", sha: source.headSha },
    };
  }
  return undefined;
}
