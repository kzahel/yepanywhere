import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  join,
  posix,
  relative,
  resolve,
  win32,
} from "node:path";
import { isSameFolderPath } from "../projects/paths.js";

/**
 * Repository layout read from the repository's own files, never a `git`
 * process, so a catalog scan can ask about every project it lists.
 */

export interface GitDirs {
  /** The folder holding `.git`. */
  worktreeRoot: string;
  /** This working tree's own git directory. */
  gitDir: string;
  /** The directory every working tree of the repository shares. */
  commonDir: string;
}

/**
 * The repository `cwd` is inside, or null. Throws on a malformed `.git` file.
 * By default a pointer file that is itself a link is refused; pass `stat` to
 * follow it as git does, when nothing is granted on the answer.
 */
export async function findGitDirs(
  cwd: string,
  inspect: InspectFile = lstat,
): Promise<GitDirs | null> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    const entry = await stat(dotGit).catch(ignoreMissing);
    // Like git's discovery, skip a `.git` directory that is no repository.
    if (
      entry &&
      (!entry.isDirectory() || (await pathExists(join(dotGit, "HEAD"))))
    ) {
      const gitDir = entry.isDirectory()
        ? dotGit
        : await readGitDirFile(dotGit, dir, inspect);
      const common = await readGitFile(
        join(gitDir, "commondir"),
        MAX_POINTER_BYTES,
        inspect,
      );
      return {
        worktreeRoot: dir,
        gitDir,
        commonDir: common
          ? await resolvePointer(gitDir, pointer(common))
          : gitDir,
      };
    }
    if (dirname(dir) === dir) return null;
  }
}

async function readGitDirFile(
  dotGit: string,
  dir: string,
  inspect: InspectFile,
): Promise<string> {
  const content = await readGitFile(dotGit, MAX_POINTER_BYTES, inspect);
  const target = /^gitdir: (.+)$/s.exec(pointer(content ?? ""))?.[1];
  if (!target) throw new Error(`Unrecognized .git file at ${dotGit}`);
  return resolvePointer(dir, target);
}

type InspectFile = (path: string) => Promise<Stats>;

/** Far above what git writes: a path or ref name, and a repository's config. */
const MAX_POINTER_BYTES = 64 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024;

/**
 * A repository file's text, or null when it is missing. Throws without opening
 * anything but a regular file of plausible size: any folder may hold a pipe or
 * a device under these names, and reading one could block or never end.
 */
async function readGitFile(
  path: string,
  maxBytes: number,
  inspect: InspectFile = lstat,
): Promise<string | null> {
  const info = await inspect(path).catch(ignoreMissing);
  if (info === null) return null;
  if (!info.isFile() || info.size > maxBytes)
    throw new Error(`Unusable git file at ${path}`);
  return readFile(path, "utf8").catch(ignoreMissing);
}

/** A path git wrote, without its line ending. Names may end in spaces. */
function pointer(content: string): string {
  return content.replace(/(?:\r?\n)+$/, "");
}

/**
 * The path a pointer read in `base` names. On Windows git may run in WSL, which
 * spells `C:\repo` as `/mnt/c/repo`. That is also a valid Windows path on the
 * drive of `base`, so it is translated only when nothing exists there. This only
 * decides where to look: whatever is found must still pass every check.
 */
export async function resolvePointer(
  base: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => Promise<boolean> = pathExists,
): Promise<string> {
  if (platform !== "win32")
    return posix.isAbsolute(path) ? path : posix.resolve(base, path);
  const literal = win32.resolve(base, path);
  const translated = wslDrivePath(path);
  return translated === null || (await exists(literal)) ? literal : translated;
}

/**
 * The Windows spelling of a path on a drive WSL mounts at its default place, or
 * null. Refuses what the two systems read differently: `..`, which may leave
 * the mount, and `\` or `:`, which are ordinary characters in a Linux name.
 */
function wslDrivePath(path: string): string | null {
  const [, drive, rest = ""] = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(path) ?? [];
  if (!drive || /[\\:]/.test(rest) || rest.split("/").includes(".."))
    return null;
  return win32.resolve(`${drive.toUpperCase()}:\\`, `./${rest}`);
}

export async function pathExists(path: string): Promise<boolean> {
  return (await stat(path).catch(ignoreMissing)) !== null;
}

export function ignoreMissing(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
}

export interface GitWorktree {
  worktreeRoot: string;
  /**
   * The main working tree's root. Null for a repository without one a project
   * can be folded into: bare, a submodule, or `.git` kept elsewhere.
   */
  mainRoot: string | null;
  /**
   * The folder in the main working tree that matches the inspected one,
   * keeping its subfolder. It may not exist there. For a folder already in a
   * main working tree this is that folder, as given.
   */
  ownerPath: string | null;
  gitDir: string;
  commonDir: string;
  /** True only when the repository itself lists this working tree. */
  isLinkedWorktree: boolean;
  /** Path below `worktreeRoot`; empty at the root. */
  relativeSubpath: string;
  /** Null when HEAD is detached. */
  branch: string | null;
}

/**
 * The working tree an existing path is inside. Null outside a repository or
 * when its layout cannot be read.
 *
 * Any folder can hold a `.git` file naming someone else's repository, so the
 * claim alone proves nothing: the repository must point back at this exact
 * `.git` file before the folder counts as its linked worktree.
 */
export async function resolveGitWorktree(
  targetPath: string,
): Promise<GitWorktree | null> {
  try {
    return await inspectGitWorktree(targetPath);
  } catch {
    return null;
  }
}

/**
 * {@link resolveGitWorktree} for a caller that acts on "no": it throws when the
 * system refused to read something, since that says nothing about the folder.
 */
export async function readGitWorktree(
  targetPath: string,
): Promise<GitWorktree | null> {
  try {
    return await inspectGitWorktree(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
    return null;
  }
}

async function inspectGitWorktree(
  targetPath: string,
): Promise<GitWorktree | null> {
  const target = await canonicalPath(targetPath);
  if (target === null) return null;
  const found = await findGitDirs(target);
  if (!found) return null;
  const { worktreeRoot } = found;
  const gitDir = await canonicalPath(found.gitDir);
  const commonDir = await canonicalPath(found.commonDir);
  if (gitDir === null || commonDir === null) return null;
  // What git requires before it takes these directories for a repository.
  const head = await readHead(gitDir);
  if (head === null || !(await isRepository(commonDir))) return null;
  const relativeSubpath = relative(worktreeRoot, target);
  const tree = {
    worktreeRoot,
    gitDir,
    commonDir,
    relativeSubpath,
    branch: head.branch,
  };
  if ((await stat(join(worktreeRoot, ".git"))).isDirectory())
    return {
      ...tree,
      isLinkedWorktree: false,
      mainRoot: worktreeRoot,
      ownerPath: targetPath,
    };
  if (!(await isListedWorktree(worktreeRoot, gitDir, commonDir)))
    return {
      ...tree,
      isLinkedWorktree: false,
      mainRoot: null,
      ownerPath: null,
    };
  const mainRoot = await mainWorkingTree(commonDir);
  return {
    ...tree,
    isLinkedWorktree: true,
    mainRoot,
    ownerPath: mainRoot === null ? null : join(mainRoot, relativeSubpath),
  };
}

/** Whether `commonDir` registers this folder's own `.git` file. */
async function isListedWorktree(
  worktreeRoot: string,
  gitDir: string,
  commonDir: string,
): Promise<boolean> {
  if (
    isSameFolderPath(gitDir, commonDir) ||
    !isSameFolderPath(dirname(gitDir), join(commonDir, "worktrees"))
  )
    return false;
  const registered = await readRegisteredRoot(gitDir);
  return registered !== null && isSameFolderPath(registered, worktreeRoot);
}

/**
 * The folder whose `.git` file a `worktrees/<name>` directory names. A link in
 * place of that file or of its folder is refused: resolving it would register
 * the folder it leads to instead. Links further up are the system's own.
 */
async function readRegisteredRoot(gitDir: string): Promise<string | null> {
  const content = await readGitFile(join(gitDir, "gitdir"), MAX_POINTER_BYTES);
  if (content === null) return null;
  const dotGit = resolve(await resolvePointer(gitDir, pointer(content)));
  if (basename(dotGit) !== ".git") return null;
  const root = dirname(dotGit);
  const [file, folder] = await Promise.all(
    [dotGit, root].map((path) => lstat(path).catch(ignoreMissing)),
  );
  return file?.isFile() && folder?.isDirectory() ? canonicalPath(root) : null;
}

/** Whether a shared git directory has the parts git looks for. */
async function isRepository(commonDir: string): Promise<boolean> {
  const [head, objects, refs, reftable] = await Promise.all([
    readHead(commonDir),
    ...["objects", "refs", "reftable"].map((name) =>
      isDirectory(join(commonDir, name)),
    ),
  ]);
  return head !== null && objects === true && (refs || reftable) === true;
}

/** False when nothing is there; throws when the system refuses to say. */
export async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(ignoreMissing))?.isDirectory() === true;
}

/** The working tree a shared git directory sits in, unless it is bare. */
async function mainWorkingTree(commonDir: string): Promise<string | null> {
  if (basename(commonDir) !== ".git") return null;
  return (await isBare(commonDir)) === false ? dirname(commonDir) : null;
}

/** `core.bare` of a repository, or null when its value is unusable. */
async function isBare(commonDir: string): Promise<boolean | null> {
  const shared = await readConfigFlags(join(commonDir, "config"));
  const split = shared.get("extensions.worktreeconfig") ?? null;
  if (shared.has("extensions.worktreeconfig") && split === null) return null;
  // Git reads the main working tree's own file only with that extension.
  const own = split
    ? await readConfigFlags(join(commonDir, "config.worktree"))
    : shared;
  // An included file could set it, and is not read here.
  if (shared.has(INCLUDES) || own.has(INCLUDES)) return null;
  const settled = own.has("core.bare") ? own : shared;
  return settled.has("core.bare") ? (settled.get("core.bare") ?? null) : false;
}

/** Set when a config file has an `[include]` or `[includeIf]` section. */
const INCLUDES = "include";

/**
 * The settings of a git config file read as booleans, by lowercase
 * `section.key`; null for one that is not a boolean. The last one wins, and
 * included files are not followed, only noted under {@link INCLUDES}.
 */
async function readConfigFlags(
  file: string,
): Promise<Map<string, boolean | null>> {
  const flags = new Map<string, boolean | null>();
  const content = await readGitFile(file, MAX_CONFIG_BYTES);
  let section = "";
  for (const line of (content ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (/^\s*\[\s*include/i.test(line)) flags.set(INCLUDES, null);
    const header = /^\s*\[([^\]]*)\](.*)$/.exec(line);
    if (header) section = header[1]!.trim().toLowerCase();
    const setting = /^\s*([a-z][a-z0-9-]*)\s*(?:=(.*)|[#;].*)?$/i.exec(
      header ? header[2]! : line,
    );
    if (setting)
      flags.set(
        `${section}.${setting[1]!.toLowerCase()}`,
        parseGitBoolean(setting[2]),
      );
  }
  return flags;
}

/** Git's own rules: a key alone is true, an empty value false. */
function parseGitBoolean(raw: string | undefined): boolean | null {
  if (raw === undefined) return true;
  const value = /^\s*(?:"([^"\\]*)"|([^\s"#;\\]*))\s*(?:[#;].*)?$/.exec(raw);
  if (!value) return null;
  const text = (value[1] ?? value[2] ?? "").toLowerCase();
  if (/^(?:true|yes|on)$/.test(text)) return true;
  if (/^(?:false|no|off|)$/.test(text)) return false;
  const digits = /^[+-]?(0x[0-9a-f]+|0[0-7]*|[1-9]\d*)[kmg]?$/.exec(text)?.[1];
  return digits ? !/^0x?0*$/.test(digits) : null;
}

const HEAD_CONTENT =
  /^(?:ref:\s*refs\/(?:heads\/(\S+)|\S+)|[0-9a-f]{40}|[0-9a-f]{64})\s*$/;

/** What HEAD names, or null when a git directory has no valid one. */
async function readHead(
  gitDir: string,
): Promise<{ branch: string | null } | null> {
  const content = await readGitFile(join(gitDir, "HEAD"), MAX_POINTER_BYTES);
  const head = HEAD_CONTENT.exec(content ?? "");
  return head && { branch: head[1] ?? null };
}

/**
 * The spelling paths are compared in, or null when nothing is there. Windows
 * paths are not resolved: that rewrites mapped and `subst` drives
 * (topics/project-paths.md § Limits).
 */
async function canonicalPath(path: string): Promise<string | null> {
  if (process.platform !== "win32") return realpath(path).catch(ignoreMissing);
  const absolute = resolve(path);
  return (await pathExists(absolute)) ? absolute : null;
}

export interface LinkedWorktree {
  path: string;
  gitDir: string;
  branch: string | null;
}

/**
 * The repository's linked worktrees that still exist, ordered by path. The
 * path asked about need not be proven to belong to the repository, so a
 * listing grants nothing; {@link isLinkedWorktreeOf} is the access check.
 */
export async function listLinkedWorktrees(
  repoOrPath: string,
): Promise<LinkedWorktree[]> {
  const repo = await resolveGitWorktree(repoOrPath);
  if (!repo) return [];
  const registry = join(repo.commonDir, "worktrees");
  const names = await readdir(registry).catch(() => []);
  const listed = await Promise.all(
    names.map((name) => readLinkedWorktree(join(registry, name))),
  );
  return listed
    .filter((worktree) => worktree !== null)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function readLinkedWorktree(
  gitDir: string,
): Promise<LinkedWorktree | null> {
  const root = await readRegisteredRoot(gitDir).catch(() => null);
  if (root === null) return null;
  const tree = await resolveGitWorktree(root);
  // A folder reused by another repository resolves to that one instead.
  return tree?.isLinkedWorktree && isSameFolderPath(tree.gitDir, gitDir)
    ? { path: tree.worktreeRoot, gitDir: tree.gitDir, branch: tree.branch }
    : null;
}

/**
 * Whether `candidatePath` is an existing folder in a verified linked worktree
 * of the owner's repository, at the owner's own place in the tree: a worktree
 * root for a repository root, the same subfolder for a subfolder project.
 *
 * Each side is resolved on its own, so a repository nested in the owner's, or
 * a link out of it, is not taken for the folder it stands in.
 */
export async function isLinkedWorktreeOf(
  ownerProjectPath: string,
  candidatePath: string,
): Promise<boolean> {
  try {
    return (
      (await checkLinkedWorktree(ownerProjectPath, candidatePath)) === "linked"
    );
  } catch {
    return false;
  }
}

/**
 * The same check for a caller that remembers earlier answers. `missing` means
 * one of the two folders is not there, which refutes nothing. Throws when
 * either cannot be read.
 */
export async function checkLinkedWorktree(
  ownerProjectPath: string,
  candidatePath: string,
): Promise<"linked" | "unrelated" | "missing"> {
  const paths = [candidatePath, ownerProjectPath];
  const folders = await Promise.all(
    paths.map((path) => stat(path).catch(ignoreMissing)),
  );
  if (folders.includes(null)) return "missing";
  if (!folders.every((folder) => folder?.isDirectory())) return "unrelated";
  const [tree, owner] = await Promise.all(paths.map(readGitWorktree));
  if (!tree?.isLinkedWorktree || tree.ownerPath === null) return "unrelated";
  if (!owner || owner.isLinkedWorktree || owner.mainRoot === null)
    return "unrelated";
  return isSameFolderPath(owner.commonDir, tree.commonDir) &&
    isSameFolderPath(
      join(owner.mainRoot, owner.relativeSubpath),
      tree.ownerPath,
    ) &&
    (await staysBelow(owner.mainRoot, ownerProjectPath)) &&
    (await staysBelow(tree.worktreeRoot, candidatePath))
    ? "linked"
    : "unrelated";
}

/**
 * Whether a path, once it has entered `root`, follows no link or junction on
 * its way down. A link that leads to the root or straight into it is allowed.
 */
async function staysBelow(root: string, path: string): Promise<boolean> {
  // The system resolves `..` after a link, unlike the walk below.
  if (path.split(/[\\/]/).includes("..")) return false;
  const steps = [resolve(path)];
  while (dirname(steps[0]!) !== steps[0]) steps.unshift(dirname(steps[0]!));
  let entered = false;
  for (const step of steps) {
    if (entered) {
      if ((await lstat(step)).isSymbolicLink()) return false;
      continue;
    }
    const real = await canonicalPath(step);
    entered = real !== null && isSameFolderPath(real, root);
  }
  return true;
}
