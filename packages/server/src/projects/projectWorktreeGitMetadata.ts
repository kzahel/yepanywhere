import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { runGit } from "../git/gitExec.js";
import { compareWorktreePaths } from "./projectWorktreeCoverage.js";

const GIT_ROOT_METADATA_NAMES = new Set([
  "HEAD",
  "index",
  "packed-refs",
  "config",
  "config.worktree",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "refs",
  "info",
  "rebase-merge",
  "rebase-apply",
  "reftable",
]);

export interface GitMetadataPaths {
  gitDir: string;
  commonDir: string;
  headRefPath: string | null;
}

type GitMetadataWatchScope =
  | "root"
  | "refs"
  | "info"
  | "operation"
  | "reftable";

export interface GitMetadataWatchSpec {
  path: string;
  recursive: boolean;
  scope: GitMetadataWatchScope;
}

export function sameGitMetadata(
  left: GitMetadataPaths | null,
  right: GitMetadataPaths | null,
): boolean {
  return (
    left === right ||
    Boolean(
      left &&
        right &&
        left.gitDir === right.gitDir &&
        left.commonDir === right.commonDir &&
        left.headRefPath === right.headRefPath,
    )
  );
}

export async function resolveGitMetadata(
  projectPath: string,
): Promise<GitMetadataPaths | null> {
  let gitDirOutput: string;
  try {
    ({ stdout: gitDirOutput } = await runGit(
      projectPath,
      ["rev-parse", "--absolute-git-dir"],
      { env: { LC_ALL: "C" } },
    ));
  } catch (error) {
    if (isNotGitRepositoryError(error)) return null;
    throw error;
  }

  const gitDir = gitDirOutput.trim();
  if (!gitDir) throw new Error("Git returned an empty administrative path");
  const { stdout: commonDirOutput } = await runGit(projectPath, [
    "rev-parse",
    "--git-common-dir",
  ]);
  const commonDir = resolve(projectPath, commonDirOutput.trim());
  const headRefPath = await resolveHeadRefPath(projectPath);
  return { gitDir, commonDir, headRefPath };
}

async function resolveHeadRefPath(projectPath: string): Promise<string | null> {
  let headRef: string;
  try {
    const { stdout } = await runGit(projectPath, [
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    headRef = stdout.trim();
  } catch (error) {
    if (gitExitCode(error) === 1) return null;
    throw error;
  }
  if (!headRef) return null;
  const { stdout } = await runGit(projectPath, [
    "rev-parse",
    "--git-path",
    headRef,
  ]);
  return resolve(projectPath, stdout.trim());
}

function gitExitCode(error: unknown): string | number | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" || typeof code === "string"
    ? code
    : undefined;
}

function isNotGitRepositoryError(error: unknown): boolean {
  if (
    !error ||
    typeof error !== "object" ||
    gitExitCode(error) !== 128 ||
    !("stderr" in error)
  ) {
    return false;
  }
  return String(error.stderr).toLowerCase().includes("not a git repository");
}

export async function gitMetadataWatchSpecs(
  metadata: GitMetadataPaths,
): Promise<GitMetadataWatchSpec[]> {
  const specs = new Map<string, GitMetadataWatchSpec>();
  const add = (spec: GitMetadataWatchSpec) => {
    if (!specs.has(spec.path)) specs.set(spec.path, spec);
  };
  add({ path: metadata.gitDir, recursive: false, scope: "root" });
  add({ path: metadata.commonDir, recursive: false, scope: "root" });

  const candidates: GitMetadataWatchSpec[] = [];
  for (const root of new Set([metadata.gitDir, metadata.commonDir])) {
    candidates.push(
      { path: join(root, "refs"), recursive: true, scope: "refs" },
      { path: join(root, "info"), recursive: false, scope: "info" },
      { path: join(root, "reftable"), recursive: true, scope: "reftable" },
    );
  }
  candidates.push(
    {
      path: join(metadata.gitDir, "rebase-merge"),
      recursive: true,
      scope: "operation",
    },
    {
      path: join(metadata.gitDir, "rebase-apply"),
      recursive: true,
      scope: "operation",
    },
  );
  for (const candidate of candidates) {
    if (await isDirectory(candidate.path)) add(candidate);
  }
  return [...specs.values()];
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

export function ignoreGitMetadataEvent(name: string): boolean {
  const base = name.split("/").at(-1) ?? name;
  return base.endsWith(".lock") || base.startsWith(".watchman-cookie-");
}

export function rootGitMetadataChanged(name: string): boolean {
  const rootName = name.split("/")[0] ?? name;
  return (
    GIT_ROOT_METADATA_NAMES.has(rootName) || rootName.startsWith("sharedindex.")
  );
}

export function gitMetadataWatchSetMayHaveChanged(name: string): boolean {
  const rootName = name.split("/")[0] ?? name;
  return (
    rootName === "refs" ||
    rootName === "info" ||
    rootName === "rebase-merge" ||
    rootName === "rebase-apply" ||
    rootName === "reftable"
  );
}

export async function readGitMetadataFingerprint(
  metadata: GitMetadataPaths,
): Promise<string> {
  const paths = new Set<string>([
    metadata.gitDir,
    metadata.commonDir,
    join(metadata.gitDir, "HEAD"),
    join(metadata.gitDir, "index"),
    join(metadata.gitDir, "FETCH_HEAD"),
    join(metadata.gitDir, "MERGE_HEAD"),
    join(metadata.gitDir, "CHERRY_PICK_HEAD"),
    join(metadata.gitDir, "REVERT_HEAD"),
    join(metadata.gitDir, "BISECT_LOG"),
    join(metadata.gitDir, "config.worktree"),
    join(metadata.commonDir, "packed-refs"),
    join(metadata.commonDir, "config"),
    join(metadata.commonDir, "info", "exclude"),
    join(metadata.commonDir, "reftable"),
  ]);
  if (metadata.headRefPath) {
    paths.add(metadata.headRefPath);
    paths.add(dirname(metadata.headRefPath));
  }
  return (
    await Promise.all(
      [...paths].sort(compareWorktreePaths).map(pathFingerprint),
    )
  ).join("\n");
}

export async function pathFingerprint(path: string): Promise<string> {
  try {
    const value = await lstat(path);
    return `${path}\0${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
  } catch (error) {
    if (isMissingPathError(error)) return `${path}\0missing`;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
