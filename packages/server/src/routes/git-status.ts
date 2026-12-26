import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type GitFileChange,
  type GitIntegrationOptionReason,
  type GitIntegrationOptionsResult,
  type GitPullResult,
  type GitPushResult,
  type GitRemoteCheckResult,
  type GitRecentCommit,
  type GitStatusInfo,
  type GitUntrackedFolderInfo,
  type GitWorktreeSummary,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import { listRepositoryWorktrees } from "../projects/repository-worktrees.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findProjectFolder } from "../projects/worktree-file-folder.js";
import type { DirtyFileEditorService } from "../services/DirtyFileEditorService.js";
import {
  skippedBinaryGitDiffResult,
  skippedGitDiffResult,
} from "../git/diffPreviewGuards.js";
import { gitDiffReportsBinary } from "../git/binaryDiff.js";
import { buildGitDiffResultFromBytes } from "../git/diffResult.js";
import {
  GIT_DECODE_PATHS_ARGS,
  GIT_NO_EXTERNAL_DIFF_ARGS,
  buildGitArgs,
  runGit,
} from "../git/gitExec.js";
import {
  getFileVersions,
  getHeadCommit,
  fileTooLargeSkip,
  refuseSpecialWorktreeFile,
  workingTreeDiffArgs,
  workingTreeReviewProjections,
} from "../git/workingTreeDiff.js";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { levelFor } from "../auth/limitedUserPolicy.js";
import { isLimitedRequest } from "../auth/principal.js";
import { HttpError } from "../middleware/error-handler.js";
import { FileTooLargeError } from "../utils/regularFile.js";
import { repositoryRelativePath } from "../review/repositoryPath.js";

export interface GitStatusDeps {
  scanner: ProjectScanner;
  dirtyFileEditorService?: DirtyFileEditorService;
}

const NOT_A_GIT_REPO: GitStatusInfo = {
  isGitRepo: false,
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  isClean: true,
  files: [],
  recentCommits: [],
  checkedRemoteAt: null,
};

const remoteCheckedAtByProjectPath = new Map<string, string>();
/** How long ordinary status polls may share one git status read. */
const SHARED_GIT_STATUS_MS = 3_000;
/** Far more folders than are ever polled within that time. */
const MAX_SHARED_GIT_STATUSES = 64;
const gitOperationsByProjectPath = new Set<string>();
const UNTRACKED_FOLDER_FILE_LIMIT = 500;

interface GitDiffRequestTimings {
  project?: number;
  preflight?: number;
  versions?: number;
  render?: number;
  projections?: number;
}

interface GitStatusSnapshot {
  status: GitStatusInfo;
  authoritative: boolean;
}

function recordGitDiffRequestTiming(
  c: Context,
  input: {
    startedAt: number;
    projectId: string;
    path: string;
    timings: GitDiffRequestTimings;
  },
): void {
  const total = performance.now() - input.startedAt;
  const rounded = Object.fromEntries(
    Object.entries(input.timings).map(([name, duration]) => [
      name,
      Math.round(duration * 100) / 100,
    ]),
  );
  const totalRounded = Math.round(total * 100) / 100;
  c.header(
    "Server-Timing",
    [
      ...Object.entries(rounded).map(
        ([name, duration]) => `${name};dur=${duration}`,
      ),
      `total;dur=${totalRounded}`,
    ].join(", "),
  );

  const event = {
    event: "git_diff_request",
    projectId: input.projectId,
    path: input.path,
    ...rounded,
    total: totalRounded,
  };
  getLogger().debug(event, "GIT_DIFF: request complete");
}

export function createGitStatusRoutes(deps: GitStatusDeps): Hono {
  const routes = new Hono();
  const enrichStatus = (
    projectPath: string,
    status: GitStatusInfo,
    authoritative = true,
  ) =>
    deps.dirtyFileEditorService?.reconcileGitStatus(projectPath, status, {
      authoritative,
    }) ?? status;
  const getGitStatusWithRemoteCheckTime = async (
    projectPath: string,
    includeUntracked = true,
  ) =>
    enrichStatus(
      projectPath,
      await readGitStatusWithRemoteCheckTime(projectPath, includeUntracked),
      includeUntracked,
    );
  const getGitStatusSnapshot = async (projectPath: string) => {
    const snapshot = await readGitStatusSnapshot(projectPath);
    return enrichStatus(projectPath, snapshot.status, snapshot.authoritative);
  };

  /**
   * Status polls from sidebars, file views, tabs and activity refreshes all
   * share one read per project for a few seconds; `?fresh` (the Source
   * Control view) always reads. Only the request that performed a read may
   * reconcile dirty-file editors authoritatively: a shared read predates
   * edits recorded since, and must not clear them.
   */
  const sharedStatusReads = new Map<
    string,
    {
      startedAt: number;
      read: Promise<{ status: GitStatusInfo; worktrees: GitWorktreeSummary[] }>;
    }
  >();
  const forgetSharedStatus = (projectPath: string) => {
    for (const includeUntracked of [true, false])
      sharedStatusReads.delete(`${includeUntracked}\0${projectPath}`);
  };
  /** Keeps reads only while they can be shared; the oldest come first. */
  const trimSharedStatuses = () => {
    for (const [key, { startedAt }] of sharedStatusReads) {
      if (
        sharedStatusReads.size <= MAX_SHARED_GIT_STATUSES &&
        Date.now() - startedAt < SHARED_GIT_STATUS_MS
      )
        return;
      sharedStatusReads.delete(key);
    }
  };
  const getSharedGitStatus = async (
    projectPath: string,
    includeUntracked: boolean,
    fresh: boolean,
  ) => {
    const key = `${includeUntracked}\0${projectPath}`;
    const shared = sharedStatusReads.get(key);
    if (
      !fresh &&
      shared &&
      Date.now() - shared.startedAt < SHARED_GIT_STATUS_MS
    ) {
      const { status, worktrees } = await shared.read;
      return { status: enrichStatus(projectPath, status, false), worktrees };
    }
    const read = Promise.all([
      readGitStatusWithRemoteCheckTime(projectPath, includeUntracked),
      // Status stands on its own when the other trees cannot be read.
      listRepositoryWorktrees(deps.scanner, projectPath).catch(() => []),
    ]).then(([status, worktrees]) => ({ status, worktrees }));
    sharedStatusReads.delete(key);
    sharedStatusReads.set(key, { startedAt: Date.now(), read });
    trimSharedStatuses();
    read.catch(() => {
      if (sharedStatusReads.get(key)?.read === read)
        sharedStatusReads.delete(key);
    });
    const { status, worktrees } = await read;
    return {
      status: enrichStatus(projectPath, status, includeUntracked),
      worktrees,
    };
  };
  /**
   * A tree the reader may not open is never named: its path and branch are as
   * private as its files. One tree alone leaves nothing to switch to. The tree
   * asked about keeps the id it was asked for by, which another request for the
   * same folder may spell differently.
   */
  const readableWorktrees = (
    c: Context,
    asked: Pick<GitWorktreeSummary, "projectId" | "path">,
    worktrees: readonly GitWorktreeSummary[],
  ): Pick<GitStatusInfo, "worktrees"> => {
    const principal = principalFor(c);
    const readable = worktrees
      .map((worktree) =>
        worktree.path === asked.path ? { ...worktree, ...asked } : worktree,
      )
      .filter(
        ({ projectId }) =>
          principal.kind !== "limited" ||
          levelFor(principal.grants, projectId) !== "none",
      );
    return readable.length > 1 ? { worktrees: readable } : {};
  };
  const finishGitOperation = (projectPath: string) => {
    gitOperationsByProjectPath.delete(projectPath);
    forgetSharedStatus(projectPath);
  };

  // Fetch, pull and push run outside any sandbox with the server account's
  // credentials and the repository's own remote configuration
  // (topics/limited-users.md § Delivery v1 — Authorization).
  for (const operation of ["check-remote", "pull", "push"]) {
    routes.use(`/:projectId/git/${operation}`, async (c, next) => {
      if (isLimitedRequest(c)) {
        return c.json({ error: "Not permitted for this user" }, 403);
      }
      await next();
      return;
    });
  }

  routes.get("/:projectId/git", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    try {
      const { status, worktrees } = await getSharedGitStatus(
        project.path,
        c.req.query("untracked") === undefined,
        c.req.query("fresh") !== undefined,
      );
      const result: GitStatusInfo = {
        ...status,
        ...readableWorktrees(c, { projectId, path: project.path }, worktrees),
      };
      return c.json(result);
    } catch (err) {
      if (isNotGitRepoError(err)) {
        return c.json(enrichStatus(project.path, NOT_A_GIT_REPO));
      }
      return c.json({ error: "Failed to get git status" }, 500);
    }
  });

  /**
   * GET /:projectId/git/untracked-folder?path=dir/
   * Expand one compact untracked directory on demand.
   */
  routes.get("/:projectId/git/untracked-folder", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const path = c.req.query("path");
    if (!path || !isValidUntrackedFolderPath(path)) {
      return c.json({ error: "Invalid untracked folder path" }, 400);
    }

    try {
      const info = await getUntrackedFolderInfo(project.path, path);
      const lastEditors =
        deps.dirtyFileEditorService?.editorsForPaths(
          project.path,
          info.files,
        ) ?? {};
      return c.json({
        ...info,
        ...(Object.keys(lastEditors).length > 0 ? { lastEditors } : {}),
      });
    } catch (err) {
      if (isNotGitRepoError(err)) {
        return c.json({ error: "Not a git repository" }, 400);
      }
      return c.json({ error: "Failed to expand untracked folder" }, 500);
    }
  });

  /**
   * POST /:projectId/git/check-remote
   * Explicitly fetch remote refs and update the last-checked timestamp.
   */
  routes.post("/:projectId/git/check-remote", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const checkedRemoteAt = await getCheckedRemoteAt(project.path);
    if (gitOperationsByProjectPath.has(project.path)) {
      const result: GitRemoteCheckResult = {
        status: "busy",
        checkedRemoteAt,
        gitStatus: await getGitStatusSnapshot(project.path),
      };
      return c.json(result);
    }

    gitOperationsByProjectPath.add(project.path);
    try {
      await runGit(project.path, ["fetch"], {
        timeout: 30_000,
        disableTerminalPrompt: true,
      });
      const nextCheckedRemoteAt = new Date().toISOString();
      remoteCheckedAtByProjectPath.set(project.path, nextCheckedRemoteAt);

      const result: GitRemoteCheckResult = {
        status: "checked",
        checkedRemoteAt: nextCheckedRemoteAt,
        gitStatus: await getGitStatusWithRemoteCheckTime(project.path),
      };
      return c.json(result);
    } catch (err) {
      if (isNotGitRepoError(err)) {
        const result: GitRemoteCheckResult = {
          status: "not-a-git-repo",
          checkedRemoteAt: null,
          gitStatus: enrichStatus(project.path, NOT_A_GIT_REPO),
        };
        return c.json(result);
      }

      const result: GitRemoteCheckResult = {
        status: "failed",
        checkedRemoteAt: await getCheckedRemoteAt(project.path),
        gitStatus: await getGitStatusSnapshot(project.path),
        detail: getGitErrorDetail(err),
      };
      return c.json(result);
    } finally {
      finishGitOperation(project.path);
    }
  });

  /**
   * GET /:projectId/git/integration-options
   * Inspect whether automatic diverged-branch options can be offered.
   *
   * This is intentionally read-only: it does not fetch, rebase, merge, stash, or
   * otherwise mutate the repository.
   */
  routes.get("/:projectId/git/integration-options", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const checkedRemoteAt = await getCheckedRemoteAt(project.path);
    if (gitOperationsByProjectPath.has(project.path)) {
      const status = await getGitStatusSnapshot(project.path);
      const result: GitIntegrationOptionsResult = {
        ...buildGitIntegrationOptionsResult(status, checkedRemoteAt, false),
        status: "busy",
        canAutoRebase: false,
        canAutoMerge: false,
        reasons: ["operation-running"],
      };
      return c.json(result);
    }

    try {
      const status = await getGitStatusWithRemoteCheckTime(project.path);
      const hasSequencerState = await hasGitSequencerState(project.path);
      return c.json(
        buildGitIntegrationOptionsResult(
          status,
          checkedRemoteAt,
          hasSequencerState,
        ),
      );
    } catch (err) {
      if (isNotGitRepoError(err)) {
        const result: GitIntegrationOptionsResult = {
          status: "not-a-git-repo",
          checkedRemoteAt: null,
          gitStatus: enrichStatus(project.path, NOT_A_GIT_REPO),
          canAutoRebase: false,
          canAutoMerge: false,
          reasons: ["not-a-git-repo"],
          ahead: 0,
          behind: 0,
          upstream: null,
          isClean: true,
          hasSequencerState: false,
        };
        return c.json(result);
      }

      const snapshot = await getGitStatusSnapshot(project.path);
      const result: GitIntegrationOptionsResult = {
        status: "failed",
        checkedRemoteAt: await getCheckedRemoteAt(project.path),
        gitStatus: snapshot,
        canAutoRebase: false,
        canAutoMerge: false,
        reasons: ["status-unavailable"],
        ahead: snapshot.ahead,
        behind: snapshot.behind,
        upstream: snapshot.upstream,
        isClean: snapshot.isClean,
        hasSequencerState: false,
        detail: getGitErrorDetail(err),
      };
      return c.json(result);
    }
  });

  /**
   * POST /:projectId/git/pull
   * Try a safe fast-forward pull without opening interactive prompts.
   */
  routes.post("/:projectId/git/pull", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const checkedRemoteAt = await getCheckedRemoteAt(project.path);
    if (gitOperationsByProjectPath.has(project.path)) {
      const result: GitPullResult = {
        status: "busy",
        checkedRemoteAt,
        gitStatus: await getGitStatusSnapshot(project.path),
      };
      return c.json(result);
    }

    gitOperationsByProjectPath.add(project.path);
    try {
      const previousHead = await getHeadCommit(project.path);
      await runGit(project.path, ["pull", "--ff-only"], {
        timeout: 60_000,
        disableTerminalPrompt: true,
        allowRepoHooks: true,
      });
      const commitsAdvanced = await countHeadAdvance(
        project.path,
        previousHead,
      );
      const nextCheckedRemoteAt = new Date().toISOString();
      remoteCheckedAtByProjectPath.set(project.path, nextCheckedRemoteAt);

      const result: GitPullResult = {
        status: "pulled",
        checkedRemoteAt: nextCheckedRemoteAt,
        gitStatus: await getGitStatusWithRemoteCheckTime(project.path),
        commitsAdvanced,
      };
      return c.json(result);
    } catch (err) {
      if (isNotGitRepoError(err)) {
        const result: GitPullResult = {
          status: "not-a-git-repo",
          checkedRemoteAt: null,
          gitStatus: enrichStatus(project.path, NOT_A_GIT_REPO),
        };
        return c.json(result);
      }

      const result: GitPullResult = {
        status: "failed",
        checkedRemoteAt: await getCheckedRemoteAt(project.path),
        gitStatus: await getGitStatusSnapshot(project.path),
        detail: getGitErrorDetail(err),
      };
      return c.json(result);
    } finally {
      finishGitOperation(project.path);
    }
  });

  /**
   * POST /:projectId/git/push
   * Push the current branch, publishing to origin for simple no-upstream cases.
   */
  routes.post("/:projectId/git/push", async (c) => {
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await findProjectFolder(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const checkedRemoteAt = await getCheckedRemoteAt(project.path);
    if (gitOperationsByProjectPath.has(project.path)) {
      const result: GitPushResult = {
        status: "busy",
        checkedRemoteAt,
        gitStatus: await getGitStatusSnapshot(project.path),
      };
      return c.json(result);
    }

    gitOperationsByProjectPath.add(project.path);
    try {
      const status = await getGitStatusWithRemoteCheckTime(project.path);
      const pushArgs = status.upstream
        ? ["push"]
        : status.branch && (await hasGitRemote(project.path, "origin"))
          ? ["push", "-u", "origin", "HEAD"]
          : null;

      if (!pushArgs) {
        const result: GitPushResult = {
          status: "no-upstream",
          checkedRemoteAt,
          gitStatus: status,
        };
        return c.json(result);
      }

      const pushResult = await runGit(project.path, pushArgs, {
        timeout: 60_000,
        disableTerminalPrompt: true,
        allowRepoHooks: true,
      });
      const pushStatus: GitPushResult["status"] = status.upstream
        ? isPushAlreadyUpToDateOutput(pushResult)
          ? "up-to-date"
          : "pushed"
        : "published";

      const result: GitPushResult = {
        status: pushStatus,
        checkedRemoteAt: await getCheckedRemoteAt(project.path),
        gitStatus: await getGitStatusWithRemoteCheckTime(project.path),
        commitsAdvanced:
          pushStatus === "pushed" && status.ahead > 0
            ? status.ahead
            : undefined,
      };
      return c.json(result);
    } catch (err) {
      if (isNotGitRepoError(err)) {
        const result: GitPushResult = {
          status: "not-a-git-repo",
          checkedRemoteAt: null,
          gitStatus: enrichStatus(project.path, NOT_A_GIT_REPO),
        };
        return c.json(result);
      }

      const result: GitPushResult = {
        status: isPushRejectedError(err) ? "rejected" : "failed",
        checkedRemoteAt: await getCheckedRemoteAt(project.path),
        gitStatus: await getGitStatusSnapshot(project.path),
        detail: getGitErrorDetail(err),
      };
      return c.json(result);
    } finally {
      finishGitOperation(project.path);
    }
  });

  /**
   * POST /:projectId/git/diff
   * Get syntax-highlighted diff for a specific file.
   * Body: { path, staged, status, againstHead?, origPath?, fullContext? }
   */
  routes.post("/:projectId/git/diff", async (c) => {
    const startedAt = performance.now();
    const timings: GitDiffRequestTimings = {};
    const projectId = c.req.param("projectId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const projectStartedAt = performance.now();
    const project = await findProjectFolder(deps.scanner, projectId);
    timings.project = performance.now() - projectStartedAt;
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    let body: {
      path: string;
      staged: boolean;
      status: string;
      againstHead?: boolean;
      origPath?: string;
      fullContext?: boolean;
      ignoreWhitespace?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const {
      path,
      staged,
      status,
      againstHead,
      origPath,
      fullContext,
      ignoreWhitespace,
    } = body;
    if (
      typeof path !== "string" ||
      !path ||
      typeof staged !== "boolean" ||
      !status
    ) {
      return c.json(
        { error: "Missing required fields: path, staged, status" },
        400,
      );
    }
    if (
      ignoreWhitespace !== undefined &&
      typeof ignoreWhitespace !== "boolean"
    ) {
      return c.json({ error: "Invalid ignoreWhitespace" }, 400);
    }
    if (status === "?" && path.endsWith("/")) {
      return c.json(
        { error: "Diff preview is not available for untracked folders" },
        400,
      );
    }
    try {
      repositoryRelativePath(path);
      if (origPath !== undefined) repositoryRelativePath(origPath);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    try {
      const preflightStartedAt = performance.now();
      if (status !== "D" && (againstHead || !staged)) {
        await refuseSpecialWorktreeFile(project.path, path);
      }
      timings.preflight = performance.now() - preflightStartedAt;

      // The comment-anchor projections only read `HEAD`, so they depend on
      // nothing this request computes and need not sit on the critical path.
      // The binary classification deliberately still *gates* the version
      // reads: it is what keeps a large binary's bytes from being read into
      // memory at all, so speculating on them in parallel would trade a
      // bounded skip for an unbounded read.
      const projectionsPromise = workingTreeReviewProjections(
        project.path,
        path,
        staged,
        status,
        againstHead,
        origPath,
      );
      // A skipped preview abandons this; keep its rejection from surfacing as
      // unhandled while the awaited path still sees it.
      projectionsPromise.catch(() => {});

      const binaryStartedAt = performance.now();
      if (
        status !== "?" &&
        (await gitDiffReportsBinary(
          project.path,
          workingTreeDiffArgs(staged, againstHead),
          path,
        ))
      ) {
        timings.preflight =
          (timings.preflight ?? 0) + (performance.now() - binaryStartedAt);
        recordGitDiffRequestTiming(c, {
          startedAt,
          projectId,
          path,
          timings,
        });
        return c.json(skippedBinaryGitDiffResult());
      }
      timings.preflight =
        (timings.preflight ?? 0) + (performance.now() - binaryStartedAt);

      const versionsStartedAt = performance.now();
      const { oldContent, newContent } = await getFileVersions(
        project.path,
        path,
        staged,
        status,
        againstHead,
        origPath,
      );
      timings.versions = performance.now() - versionsStartedAt;

      const renderStartedAt = performance.now();
      const result = await buildGitDiffResultFromBytes({
        path,
        oldContent,
        newContent,
        markdownProject: { id: projectId, path: project.path },
        fullContext,
        ignoreWhitespace,
      });
      timings.render = performance.now() - renderStartedAt;
      if (!result.previewSkipped) {
        const projectionsStartedAt = performance.now();
        result.reviewProjections = await projectionsPromise;
        timings.projections = performance.now() - projectionsStartedAt;
      }
      recordGitDiffRequestTiming(c, {
        startedAt,
        projectId,
        path,
        timings,
      });
      return c.json(result);
    } catch (err) {
      recordGitDiffRequestTiming(c, {
        startedAt,
        projectId,
        path,
        timings,
      });
      if (err instanceof FileTooLargeError) {
        return c.json(skippedGitDiffResult(fileTooLargeSkip(err)));
      }
      const message =
        err instanceof Error ? err.message : "Failed to compute diff";
      return c.json(
        { error: message },
        err instanceof HttpError ? err.status : 500,
      );
    }
  });

  return routes;
}

async function getCheckedRemoteAt(projectPath: string): Promise<string | null> {
  return latestIsoTimestamp(
    remoteCheckedAtByProjectPath.get(projectPath) ?? null,
    await getRecordedFetchAt(projectPath),
  );
}

async function readGitStatusWithRemoteCheckTime(
  projectPath: string,
  includeUntracked = true,
): Promise<GitStatusInfo> {
  return getGitStatus(
    projectPath,
    await getCheckedRemoteAt(projectPath),
    includeUntracked,
  );
}

async function readGitStatusSnapshot(
  projectPath: string,
): Promise<GitStatusSnapshot> {
  try {
    return {
      status: await readGitStatusWithRemoteCheckTime(projectPath),
      authoritative: true,
    };
  } catch (err) {
    if (isNotGitRepoError(err)) {
      return { status: NOT_A_GIT_REPO, authoritative: true };
    }
    return {
      status: {
        ...NOT_A_GIT_REPO,
        checkedRemoteAt: await getCheckedRemoteAt(projectPath),
      },
      authoritative: false,
    };
  }
}

function buildGitIntegrationOptionsResult(
  status: GitStatusInfo,
  checkedRemoteAt: string | null,
  hasSequencerState: boolean,
): GitIntegrationOptionsResult {
  const reasons: GitIntegrationOptionReason[] = [];

  if (!status.isGitRepo) {
    reasons.push("not-a-git-repo");
  }
  if (!status.branch) {
    reasons.push("detached-head");
  }
  if (!status.upstream) {
    reasons.push("missing-upstream");
  }
  if (!(status.ahead > 0 && status.behind > 0)) {
    reasons.push("not-diverged");
  }
  if (!status.isClean) {
    reasons.push("dirty-worktree");
  }
  if (hasSequencerState) {
    reasons.push("sequencer-in-progress");
  }

  const available = reasons.length === 0;
  return {
    status: available ? "available" : "unavailable",
    checkedRemoteAt,
    gitStatus: status,
    canAutoRebase: available,
    canAutoMerge: available,
    reasons,
    ahead: status.ahead,
    behind: status.behind,
    upstream: status.upstream,
    isClean: status.isClean,
    hasSequencerState,
  };
}

async function hasGitSequencerState(projectPath: string): Promise<boolean> {
  const gitStatePaths = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ];
  const checks = await Promise.all(
    gitStatePaths.map((gitPath) => gitPathExists(projectPath, gitPath)),
  );
  return checks.some(Boolean);
}

async function gitPathExists(
  projectPath: string,
  gitPath: string,
): Promise<boolean> {
  try {
    const { stdout } = await runGit(projectPath, [
      "rev-parse",
      "--git-path",
      gitPath,
    ]);
    const resolvedPath = stdout.trim();
    if (!resolvedPath) {
      return false;
    }
    await stat(resolve(projectPath, resolvedPath));
    return true;
  } catch {
    return false;
  }
}

async function getRecordedFetchAt(projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(projectPath, [
      "rev-parse",
      "--git-path",
      "FETCH_HEAD",
    ]);
    const fetchHeadPath = stdout.trim();
    if (!fetchHeadPath) {
      return null;
    }

    const fetchHeadStat = await stat(resolve(projectPath, fetchHeadPath));
    if (!fetchHeadStat.isFile() || !Number.isFinite(fetchHeadStat.mtimeMs)) {
      return null;
    }
    return fetchHeadStat.mtime.toISOString();
  } catch {
    return null;
  }
}

function latestIsoTimestamp(
  first: string | null,
  second: string | null,
): string | null {
  if (!first) return second;
  if (!second) return first;

  const firstTime = Date.parse(first);
  const secondTime = Date.parse(second);
  if (!Number.isFinite(firstTime)) return second;
  if (!Number.isFinite(secondTime)) return first;
  return secondTime > firstTime ? second : first;
}

function getGitErrorDetail(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }

  const gitError = err as {
    message?: string;
    stderr?: string;
    stdout?: string;
  };
  const detail = gitError.stderr || gitError.stdout || gitError.message;
  return detail?.trim().slice(0, 1200) || undefined;
}

async function hasGitRemote(
  projectPath: string,
  remoteName: string,
): Promise<boolean> {
  try {
    await runGit(projectPath, ["remote", "get-url", remoteName]);
    return true;
  } catch {
    return false;
  }
}

async function countHeadAdvance(
  projectPath: string,
  previousHead: string | null,
): Promise<number | undefined> {
  if (!previousHead) return undefined;

  try {
    const { stdout } = await runGit(projectPath, [
      "rev-list",
      "--count",
      `${previousHead}..HEAD`,
    ]);
    const count = Number.parseInt(stdout.trim(), 10);
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

function isNotGitRepoError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { code?: number | string; stderr?: string };
    if (
      typeof e.stderr === "string" &&
      e.stderr.includes("not a git repository")
    )
      return true;
  }
  return false;
}

function isPushRejectedError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }

  const gitError = err as {
    stderr?: string;
    stdout?: string;
  };
  const output = `${gitError.stderr ?? ""}\n${gitError.stdout ?? ""}`;
  return (
    output.includes("[rejected]") ||
    output.includes("non-fast-forward") ||
    output.includes("fetch first")
  );
}

function isPushAlreadyUpToDateOutput(result: {
  stdout: string;
  stderr: string;
}): boolean {
  return `${result.stdout}\n${result.stderr}`.includes("Everything up-to-date");
}

/** Parse `git diff --numstat` output into a map of path → {added, deleted} */
function parseNumstat(
  output: string,
): Map<string, { added: number | null; deleted: number | null }> {
  const map = new Map<
    string,
    { added: number | null; deleted: number | null }
  >();
  for (const line of output.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addedStr = parts[0] ?? "";
    const deletedStr = parts[1] ?? "";
    const path = parts.slice(2).join("\t");
    const added = addedStr === "-" ? null : Number.parseInt(addedStr, 10);
    const deleted = deletedStr === "-" ? null : Number.parseInt(deletedStr, 10);
    map.set(path, { added, deleted });
  }
  return map;
}

function isValidUntrackedFolderPath(path: string): boolean {
  if (!path.endsWith("/") || path.includes("\0")) {
    return false;
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return false;
  }

  const segments = path.slice(0, -1).split("/");
  return (
    segments.length > 0 &&
    segments.every((segment) => segment !== "" && segment !== "..")
  );
}

async function getUntrackedFolderInfo(
  projectPath: string,
  folderPath: string,
): Promise<GitUntrackedFolderInfo> {
  const { files, truncated } = await collectUntrackedFolderFiles(
    projectPath,
    folderPath,
    UNTRACKED_FOLDER_FILE_LIMIT,
  );

  files.sort((a, b) => a.localeCompare(b));
  return {
    path: folderPath,
    files,
    truncated,
    limit: UNTRACKED_FOLDER_FILE_LIMIT,
  };
}

async function collectUntrackedFolderFiles(
  projectPath: string,
  folderPath: string,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      "git",
      buildGitArgs(projectPath, [
        ...GIT_DECODE_PATHS_ARGS,
        "status",
        "--porcelain=v2",
        "--untracked-files=all",
        "--",
        folderPath,
      ]),
    );
    const files: string[] = [];
    let stdoutRemainder = "";
    let stderr = "";
    let truncated = false;
    let settled = false;
    let stdoutBytes = 0;
    let timeout: ReturnType<typeof setTimeout>;

    const settle = (
      resolve: boolean,
      value: { files: string[]; truncated: boolean } | Error,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (resolve) {
        resolvePromise(value as { files: string[]; truncated: boolean });
      } else {
        rejectPromise(value);
      }
    };

    const stopAsTruncated = () => {
      if (truncated) return;
      truncated = true;
      child.kill("SIGTERM");
    };

    const readStatusLine = (line: string) => {
      if (!line.startsWith("? ")) return;

      const path = line.slice(2);
      if (!path.startsWith(folderPath) || path.endsWith("/")) return;

      if (files.length >= limit) {
        stopAsTruncated();
        return;
      }
      files.push(path);
      if (files.length >= limit) {
        stopAsTruncated();
      }
    };

    timeout = setTimeout(stopAsTruncated, 10_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      stdoutRemainder += chunk;
      const lines = stdoutRemainder.split("\n");
      stdoutRemainder = lines.pop() ?? "";
      for (const line of lines) {
        readStatusLine(line);
      }
      if (stdoutBytes > 1024 * 1024) {
        stopAsTruncated();
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      settle(false, err);
    });

    child.on("close", (code) => {
      if (stdoutRemainder) {
        readStatusLine(stdoutRemainder);
      }
      if (code === 0 || truncated) {
        settle(true, { files, truncated });
        return;
      }

      const err = new Error(stderr.trim() || `git exited with code ${code}`);
      Object.assign(err, { stderr });
      settle(false, err);
    });
  });
}

/** Status letter from the XY field for a given position */
function statusChar(xy: string | undefined, index: 0 | 1): string | null {
  if (!xy) return null;
  const ch = xy[index];
  return ch && ch !== "." ? ch : null;
}

/** `git diff --numstat` counts for each side of the index. */
interface NumstatBySide {
  staged: ReturnType<typeof parseNumstat>;
  unstaged: ReturnType<typeof parseNumstat>;
}

/** One row per side of the index on which a tracked path changed. */
function trackedFileChanges(
  xy: string | undefined,
  path: string,
  stats: NumstatBySide,
  rename: Pick<GitFileChange, "origPath"> = {},
): GitFileChange[] {
  const changes: GitFileChange[] = [];
  for (const staged of [true, false]) {
    const status = statusChar(xy, staged ? 0 : 1);
    if (!status) continue;
    const counts = (staged ? stats.staged : stats.unstaged).get(path);
    changes.push({
      path,
      status,
      staged,
      linesAdded: counts?.added ?? null,
      linesDeleted: counts?.deleted ?? null,
      ...rename,
    });
  }
  return changes;
}

/** Read `git status --porcelain=v2 --branch` output. */
function parsePorcelainStatus(
  stdout: string,
  stats: NumstatBySide,
): Pick<GitStatusInfo, "branch" | "upstream" | "ahead" | "behind" | "files"> {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileChange[] = [];

  for (const line of stdout.split("\n")) {
    if (!line) continue;

    // Branch headers
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length);
      branch = value === "(detached)" ? null : value;
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length);
    } else if (line.startsWith("# branch.ab ")) {
      const match = line.match(/\+(\d+) -(\d+)/);
      if (match?.[1] && match[2]) {
        ahead = Number.parseInt(match[1], 10);
        behind = Number.parseInt(match[2], 10);
      }
    }
    // Ordinary changed entry: "1 XY sub mH mI mW hH hI path"
    else if (line.startsWith("1 ")) {
      const parts = line.split(" ");
      const xy = parts[1];
      const path = parts.slice(8).join(" ");
      files.push(...trackedFileChanges(xy, path, stats));
    }
    // Renamed/copied entry: "2 XY sub mH mI mW hH hI X score path\torigPath"
    else if (line.startsWith("2 ")) {
      const parts = line.split(" ");
      const xy = parts[1];
      const pathAndOrig = parts.slice(9).join(" ");
      const tabIdx = pathAndOrig.indexOf("\t");
      const path = tabIdx >= 0 ? pathAndOrig.slice(0, tabIdx) : pathAndOrig;
      const origPath = tabIdx >= 0 ? pathAndOrig.slice(tabIdx + 1) : undefined;
      files.push(...trackedFileChanges(xy, path, stats, { origPath }));
    }
    // Untracked: "? path". Git reports a whole untracked directory as
    // "path/" until the caller explicitly asks for --untracked-files=all.
    else if (line.startsWith("? ")) {
      const path = line.slice(2);
      files.push({
        path,
        status: "?",
        staged: false,
        linesAdded: null,
        linesDeleted: null,
      });
    }
    // Unmerged: "u XY sub m1 m2 m3 mW h1 h2 h3 path"
    else if (line.startsWith("u ")) {
      const parts = line.split(" ");
      const path = parts.slice(10).join(" ");
      files.push({
        path,
        status: "U",
        staged: false,
        linesAdded: null,
        linesDeleted: null,
      });
    }
  }

  return { branch, upstream, ahead, behind, files };
}

export async function getGitStatus(
  projectPath: string,
  checkedRemoteAt: string | null,
  includeUntracked = true,
): Promise<GitStatusInfo> {
  // Run local read-only commands in parallel.
  const [statusResult, numstatUnstaged, numstatStaged, logResult] =
    await Promise.all([
      runGit(projectPath, [
        ...GIT_DECODE_PATHS_ARGS,
        "status",
        "--porcelain=v2",
        "--branch",
        ...(includeUntracked ? [] : ["--untracked-files=no"]),
      ]),
      runGit(projectPath, [
        ...GIT_DECODE_PATHS_ARGS,
        "diff",
        ...GIT_NO_EXTERNAL_DIFF_ARGS,
        "--numstat",
      ]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      runGit(projectPath, [
        ...GIT_DECODE_PATHS_ARGS,
        "diff",
        ...GIT_NO_EXTERNAL_DIFF_ARGS,
        "--cached",
        "--numstat",
      ]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
      runGit(projectPath, [
        "log",
        "-n",
        "5",
        "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
      ]).catch(() => ({
        stdout: "",
        stderr: "",
      })),
    ]);

  const unstagedStats = parseNumstat(numstatUnstaged.stdout);
  const stagedStats = parseNumstat(numstatStaged.stdout);
  const recentCommits = parseRecentCommits(logResult.stdout);

  const { branch, upstream, ahead, behind, files } = parsePorcelainStatus(
    statusResult.stdout,
    { staged: stagedStats, unstaged: unstagedStats },
  );

  return {
    isGitRepo: true,
    branch,
    upstream,
    ahead,
    behind,
    isClean: files.length === 0,
    files,
    recentCommits,
    checkedRemoteAt,
  };
}

function parseRecentCommits(output: string): GitRecentCommit[] {
  const commits: GitRecentCommit[] = [];

  for (const rawRecord of output.split("\x1e")) {
    const record = rawRecord.replace(/^\n/, "").replace(/\n$/, "");
    if (!record) continue;

    const [hash, shortHash, authorName, authorDate, ...subjectParts] =
      record.split("\x1f");
    const subject = subjectParts.join("\x1f");

    if (!hash || !shortHash || !authorName || !authorDate) {
      continue;
    }

    commits.push({
      hash,
      shortHash,
      authorName,
      authorDate,
      subject,
    });
  }

  return commits;
}
