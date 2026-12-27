import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import { normalizeWindowsDrivePathname } from "@yep-anywhere/shared";
import { isHomeFallbackProject } from "../projects/catalog-projects.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  indexProjectRoots,
  linkedWorktreeFolderHolding,
  type ProjectRootIndex,
  projectsAndWorktrees,
} from "../projects/worktree-file-folder.js";

/**
 * Without a retained read, `known-only` checks admit no project; without a
 * settled read, `settled` checks admit no project.
 * Files are granted by folder, so every read lists a worktree as its own.
 */
type LocalResourceScanner = Pick<ProjectScanner, "listProjects"> &
  Partial<
    Pick<
      ProjectScanner,
      "isHiddenProjectPath" | "listSettledProjects" | "readRetainedProjects"
    >
  >;

interface LocalResourcePolicyDeps {
  /**
   * Allowed (non-project) path prefixes. A function form is re-evaluated per
   * request so runtime file-access changes take effect without a restart.
   */
  allowedPaths: string[] | (() => string[]);
  scanner?: LocalResourceScanner;
  platform?: NodeJS.Platform;
  /** Whether scanned project paths are part of the allow-set (default: true). */
  includeProjects?: () => boolean;
}

interface LocalResourceFile {
  resolvedPath: string;
  stats: Stats;
}

interface LocalResourceFileError {
  error: string;
  status: 400 | 403 | 404;
  /**
   * Set when discovery could not vouch for every project: a retry may be
   * allowed though nothing about the path has changed.
   */
  provisional?: boolean;
}

type LocalResourceRefusal = LocalResourceFileError & { ok: false };

type LocalResourceFileResult =
  | { file: LocalResourceFile; ok: true }
  | LocalResourceRefusal;

type LocalResourceDirectoryResult =
  | { directory: string; file?: string; ok: true }
  | LocalResourceRefusal;

/** Which project list may admit a path; see `admit`. */
type ProjectDiscoveryEvidence = "retained" | "known-only" | "settled";

export type LocalResourcePathPolicy = ReturnType<
  typeof createLocalResourcePathPolicy
>;

/**
 * The policy for a reader YA has not authenticated, such as a public share or
 * a published address: a project saved before a restart admits nothing until
 * discovery confirms it.
 */
export type SettledResourcePathPolicy = LocalResourcePathPolicy["settled"];

const NOT_ALLOWED: LocalResourceRefusal = {
  error: "Path not in allowed directories",
  ok: false,
  status: 403,
};

const MAX_KNOWN_ALLOWED_FILE_PATHS = 512;

interface LinkDiscoveryRoots {
  /** Every folder that admits a file. */
  allowed: string[];
  /** Those of them that are projects, whose worktrees admit files too. */
  projects: string[];
  projectIndex: ProjectRootIndex;
}

/** How long link discovery may reuse one resolution of the allow-set. */
const LINK_DISCOVERY_ROOTS_TTL_MS = 5_000;

export const LOCAL_FILE_CONTENT_TYPES: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".markdown": "text/plain; charset=utf-8",
  ".qmd": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/x-toml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
};

export const LOCAL_MEDIA_CONTENT_TYPES: Record<string, string> = {
  ".apng": "image/apng",
  ".avif": "image/avif",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

export const LOCAL_MEDIA_EXTENSIONS = new Set(
  Object.keys(LOCAL_MEDIA_CONTENT_TYPES),
);

export function isSupportedAbsoluteLocalPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const isPosixAbsolute =
    filePath.startsWith("/") && !filePath.startsWith("//");
  if (platform === "win32") {
    return isPosixAbsolute || /^[A-Za-z]:[\\/]/.test(filePath);
  }
  return isPosixAbsolute;
}

export function isPathInsideDirectory(
  filePath: string,
  directory: string,
): boolean {
  const relative = path.relative(directory, filePath);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** How a located path is judged against an allowed root. */
interface Placement<T = never> {
  pathOf: (located: T) => string;
  contains: (path: string, root: string) => boolean;
}

const FILE: Placement<{ resolvedPath: string }> = {
  pathOf: ({ resolvedPath }) => resolvedPath,
  contains: isPathInsideDirectory,
};

/** A root is itself an allowed folder. */
const FOLDER: Placement<{ directory: string }> = {
  pathOf: ({ directory }) => directory,
  contains: (path, root) => path === root || isPathInsideDirectory(path, root),
};

export function createLocalResourcePathPolicy(deps: LocalResourcePolicyDeps) {
  const platform = deps.platform ?? process.platform;
  // Cache the realpath-resolved prefixes, keyed on the raw list so a runtime
  // change (function form returning a new list) re-resolves automatically.
  let resolvedCacheKey: string | null = null;
  let resolvedAllowedPaths: string[] = [];
  let knownAllowedFilePaths = new Map<string, true>();

  function rawAllowedPaths(): string[] {
    return typeof deps.allowedPaths === "function"
      ? deps.allowedPaths()
      : deps.allowedPaths;
  }

  function normalizePathForPlatform(filePath: string): string {
    return platform === "win32"
      ? normalizeWindowsDrivePathname(filePath)
      : filePath;
  }

  async function realpathOrOriginal(value: string): Promise<string> {
    try {
      return await realpath(value);
    } catch {
      return value;
    }
  }

  async function getConfiguredAllowedPaths(): Promise<string[]> {
    const raw = rawAllowedPaths();
    const key = raw.join("\0");
    if (key !== resolvedCacheKey) {
      resolvedAllowedPaths = await Promise.all(raw.map(realpathOrOriginal));
      resolvedCacheKey = key;
      knownAllowedFilePaths = new Map();
    }
    return resolvedAllowedPaths;
  }

  function projectsIncluded(): boolean {
    return Boolean(deps.scanner) && (deps.includeProjects?.() ?? true);
  }

  /**
   * The projects already known, currently hidden ones left out. Read afresh for
   * each opened path, so hiding a project or repointing its folder applies to
   * the next one. A failed read is no evidence; complete discovery decides.
   */
  async function readRetainedProjects(
    scanner: LocalResourceScanner,
  ): Promise<readonly { path: string }[]> {
    try {
      return await projectsAndWorktrees(
        async (options) =>
          (await scanner.readRetainedProjects?.(options))?.projects ?? [],
      );
    } catch {
      return [];
    }
  }

  async function getProjectAllowedPaths(
    listProjects: (
      scanner: LocalResourceScanner,
    ) => Promise<readonly { path: string }[]>,
  ): Promise<string[]> {
    if (!deps.scanner || !projectsIncluded()) {
      return [];
    }

    const projects = await listProjects(deps.scanner);
    // The setting can be turned off while discovery is awaited.
    if (!projectsIncluded()) return [];
    const projectPaths = await Promise.all(
      projects.map(async (project) => {
        // Reading the home folder is its own setting.
        if (isHomeFallbackProject(project)) return null;
        try {
          return await realpath(project.path);
        } catch {
          return null;
        }
      }),
    );
    return projectPaths.filter((projectPath): projectPath is string =>
      Boolean(projectPath),
    );
  }

  async function getAllowedPaths(): Promise<string[]> {
    return Array.from(
      new Set([
        ...(await getConfiguredAllowedPaths()),
        ...(await getProjectAllowedPaths((scanner) =>
          projectsAndWorktrees((options) => scanner.listProjects(options)),
        )),
      ]),
    );
  }

  /**
   * Whether a project folder, or a worktree of one that no scan has listed
   * yet, contains what was located. A worktree hidden as a project of its own
   * admits nothing, though its main project is listed. Only for a reader who
   * may read every project: `settled` checks never ask, and a limited reader's
   * policy has no projects.
   */
  async function inProjectOrWorktree(
    path: string,
    projectRoots: readonly string[],
    contains: Placement["contains"],
    index: ProjectRootIndex = indexProjectRoots(projectRoots),
  ): Promise<boolean> {
    if (projectRoots.some((root) => contains(path, root))) return true;
    const folder = await linkedWorktreeFolderHolding(
      path,
      index,
      deps.scanner ?? {},
    );
    return folder !== null && contains(path, folder);
  }

  let linkDiscoveryRoots: {
    key: string;
    roots: Promise<LinkDiscoveryRoots>;
    /** Set once resolved, so a slow resolution is still shared. */
    expiresAt: number;
  } | null = null;

  /**
   * The allow-set for link discovery only: the projects already known, shared
   * by the calls of a burst.
   *
   * Every session load asks once per text block and shows nothing until all are
   * answered. `listProjects` waits for the session catalog to reconcile, which
   * on a loaded host took four minutes after a restart, and each fresh answer
   * costs a `realpath` per project. A project not known yet only leaves its
   * paths unlinked. Opening a file must use `admit`, which has no such cache
   * and never refuses on this evidence.
   */
  function getLinkDiscoveryRoots(): Promise<LinkDiscoveryRoots> {
    const key = JSON.stringify([
      deps.includeProjects?.() ?? true,
      rawAllowedPaths(),
    ]);
    const cached = linkDiscoveryRoots;
    if (cached?.key === key && Date.now() < cached.expiresAt) {
      return cached.roots;
    }
    const readRoots = async (): Promise<LinkDiscoveryRoots> => {
      const configured = await getConfiguredAllowedPaths();
      const projects = await getProjectAllowedPaths((scanner) =>
        projectsAndWorktrees(
          async (options) =>
            (await scanner.readRetainedProjects?.(options))?.projects ??
            scanner.listProjects(options),
        ),
      );
      return {
        allowed: [...new Set([...configured, ...projects])],
        projects,
        projectIndex: indexProjectRoots(projects),
      };
    };
    const entry = {
      key,
      roots: readRoots(),
      expiresAt: Number.POSITIVE_INFINITY,
    };
    linkDiscoveryRoots = entry;
    entry.roots.then(
      () => {
        entry.expiresAt = Date.now() + LINK_DISCOVERY_ROOTS_TTL_MS;
      },
      () => {
        if (linkDiscoveryRoots === entry) linkDiscoveryRoots = null;
      },
    );
    return entry.roots;
  }

  /**
   * What `locate` finds, once an allowed root contains it.
   *
   * `retained` accepts on a project already known, and waits for complete
   * discovery only before refusing. `known-only` answers from the retained
   * list. `settled` takes only projects discovery confirms. Every check takes
   * a configured folder without reading projects at all.
   *
   * `retained` and `known-only` also take a linked worktree of an allowed
   * project, so a file opens whether or not discovery has seen a session there.
   */
  async function admit<T extends { ok: true }>(
    discovery: ProjectDiscoveryEvidence,
    locate: () => Promise<T | LocalResourceRefusal>,
    { pathOf, contains }: Placement<T>,
  ): Promise<T | LocalResourceRefusal> {
    const located = await locate();
    if (!located.ok) return located;
    const inConfigured = (await getConfiguredAllowedPaths()).some((root) =>
      contains(pathOf(located), root),
    );
    if (inConfigured) return located;
    if (discovery !== "settled") {
      const roots = await getProjectAllowedPaths(readRetainedProjects);
      if (await inProjectOrWorktree(pathOf(located), roots, contains))
        return located;
    }
    if (discovery === "known-only" || !projectsIncluded()) return NOT_ALLOWED;

    let provisional = false;
    const projectRoots = await getProjectAllowedPaths(
      discovery === "settled"
        ? async (scanner) => {
            const settled = await scanner.listSettledProjects?.();
            provisional = settled?.complete === false;
            return settled?.projects ?? [];
          }
        : async (scanner) => {
            const projects = await projectsAndWorktrees((options) =>
              scanner.listProjects(options),
            );
            // Only qualifies a refusal, so failing to read it refuses nothing.
            const view = await scanner
              .readRetainedProjects?.({ worktrees: "separate" })
              .catch(() => ({ complete: false, refreshError: undefined }));
            provisional = !!view && (!view.complete || !!view.refreshError);
            return projects;
          },
    );
    // Discovery can take minutes, long enough for a setting to change or a
    // link to be repointed: judge by the folders allowed now, and return what
    // the path names now.
    const roots = [...projectRoots, ...(await getConfiguredAllowedPaths())];
    const current = await locate();
    if (!current.ok) return current;
    if (roots.some((root) => contains(pathOf(current), root))) return current;
    if (
      discovery === "retained" &&
      (await inProjectOrWorktree(pathOf(current), projectRoots, contains))
    )
      return current;
    return provisional ? { ...NOT_ALLOWED, provisional } : NOT_ALLOWED;
  }

  async function locateFile(
    filePath: string,
  ): Promise<{ ok: true; resolvedPath: string } | LocalResourceRefusal> {
    const normalizedFilePath = normalizePathForPlatform(filePath);
    if (!isSupportedAbsoluteLocalPath(normalizedFilePath, platform)) {
      return { error: "Path must be absolute", ok: false, status: 400 };
    }
    try {
      return { ok: true, resolvedPath: await realpath(normalizedFilePath) };
    } catch {
      return { error: "File not found", ok: false, status: 404 };
    }
  }

  async function openLocated(
    resolvedPath: string,
  ): Promise<LocalResourceFileResult> {
    try {
      // A resolved path names no link; one put there since is not followed.
      const stats = await lstat(resolvedPath);
      if (!stats.isFile()) {
        return { error: "Not a file", ok: false, status: 404 };
      }
      return { file: { resolvedPath, stats }, ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { error: "File not found", ok: false, status: 404 };
      }
      throw err;
    }
  }

  async function resolveFilePathWithin(
    filePath: string,
    { allowed, projects, projectIndex }: LinkDiscoveryRoots,
  ): Promise<LocalResourceFileResult> {
    const located = await locateFile(filePath);
    if (!located.ok) return located;
    const { resolvedPath } = located;
    return allowed.some((root) => isPathInsideDirectory(resolvedPath, root)) ||
      (await inProjectOrWorktree(
        resolvedPath,
        projects,
        isPathInsideDirectory,
        projectIndex,
      ))
      ? openLocated(resolvedPath)
      : NOT_ALLOWED;
  }

  async function locateDirectory(
    requestedPath: string,
  ): Promise<
    { ok: true; directory: string; file?: string } | LocalResourceRefusal
  > {
    const normalizedPath = normalizePathForPlatform(requestedPath);
    if (!isSupportedAbsoluteLocalPath(normalizedPath, platform)) {
      return { error: "Path must be absolute", ok: false, status: 400 };
    }
    let resolvedPath: string;
    let stats: Stats;
    try {
      resolvedPath = await realpath(normalizedPath);
      stats = await lstat(resolvedPath);
    } catch {
      return { error: "Path not found", ok: false, status: 404 };
    }
    if (stats.isFile()) {
      return {
        directory: path.dirname(resolvedPath),
        file: resolvedPath,
        ok: true,
      };
    }
    return stats.isDirectory()
      ? { directory: resolvedPath, ok: true }
      : { error: "Not a file or directory", ok: false, status: 404 };
  }

  async function resolveExistingOrNamed(
    discovery: ProjectDiscoveryEvidence,
    requestedPath: string,
  ): Promise<string | null> {
    const admitted = await admit(
      discovery,
      async () => ({
        directory: await realpathOrOriginal(requestedPath),
        ok: true as const,
      }),
      FOLDER,
    );
    return admitted.ok ? admitted.directory : null;
  }

  /** The checks that open a path, deciding from one kind of evidence. */
  function openingChecks<const D extends ProjectDiscoveryEvidence>(
    discovery: D,
  ) {
    return {
      discovery,
      async resolveAllowedFilePath(
        filePath: string,
      ): Promise<LocalResourceFileResult> {
        const located = await admit(
          discovery,
          () => locateFile(filePath),
          FILE,
        );
        return located.ok ? openLocated(located.resolvedPath) : located;
      },
      /**
       * Resolve an absolute file or directory to the directory that contains
       * it, when that directory is an allowed prefix or lies inside one. A
       * prefix itself qualifies here, unlike a file: browsing the allowed
       * directory is what the prefix permits.
       */
      resolveAllowedDirectory(
        requestedPath: string,
      ): Promise<LocalResourceDirectoryResult> {
        return admit(discovery, () => locateDirectory(requestedPath), FOLDER);
      },
      /** Whether a folder is an allowed prefix or lies inside one. */
      async isAllowedDirectory(directory: string): Promise<boolean> {
        return (await resolveExistingOrNamed(discovery, directory)) !== null;
      },
      /**
       * The canonical path of an allowed file or folder, prefixes included, or
       * null. A path that does not exist is judged, and returned, as written.
       */
      resolveAllowedPath(requestedPath: string): Promise<string | null> {
        return resolveExistingOrNamed(discovery, requestedPath);
      },
    };
  }

  async function findAllowedFilePaths(
    filePaths: readonly string[],
  ): Promise<ReadonlySet<string>> {
    const roots = await getLinkDiscoveryRoots();
    const results = await Promise.all(
      filePaths.map(async (filePath) => {
        try {
          const result = await resolveFilePathWithin(filePath, roots);
          return result.ok ? filePath : null;
        } catch {
          // Link discovery is advisory. The file endpoint remains the
          // authoritative click-time check and reports operational failures.
          return null;
        }
      }),
    );
    const found = new Set(
      results.filter((path): path is string => path !== null),
    );
    for (const filePath of found) {
      knownAllowedFilePaths.delete(filePath);
      knownAllowedFilePaths.set(filePath, true);
    }
    while (knownAllowedFilePaths.size > MAX_KNOWN_ALLOWED_FILE_PATHS) {
      const oldest = knownAllowedFilePaths.keys().next().value;
      if (oldest === undefined) break;
      knownAllowedFilePaths.delete(oldest);
    }
    return found;
  }

  const known = openingChecks("retained");
  return {
    findAllowedFilePaths,
    findKnownAllowedFilePaths(filePaths: readonly string[]) {
      return new Set(
        filePaths.filter((filePath) => knownAllowedFilePaths.has(filePath)),
      );
    },
    getAllowedPaths,
    isAbsolutePath(filePath: string) {
      return isSupportedAbsoluteLocalPath(
        normalizePathForPlatform(filePath),
        platform,
      );
    },
    discovery: known.discovery,
    isAllowedDirectory: known.isAllowedDirectory,
    resolveAllowedPath: known.resolveAllowedPath,
    resolveAllowedDirectory: known.resolveAllowedDirectory,
    resolveAllowedFilePath: known.resolveAllowedFilePath,
    /** For reads that retry file admission when they next project history. */
    resolveKnownFilePath: openingChecks("known-only").resolveAllowedFilePath,
    /** The same checks for an unauthenticated reader. */
    settled: openingChecks("settled"),
  };
}
