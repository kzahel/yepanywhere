/**
 * CodexSessionScanner - Scans Codex sessions and groups them by project (cwd).
 *
 * Unlike Claude which organizes sessions by project directory, Codex stores
 * sessions by date: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *
 * Each session file has session_meta as the first line containing the cwd.
 * We scan all sessions and group them by cwd to create virtual "projects".
 *
 * Scan results are cached with a short TTL to avoid redundant filesystem work
 * when multiple callers need session data in the same request cycle.
 */

import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { SessionDiscoveryIndex } from "../indexes/SessionDiscoveryIndex.js";
import { getLogger } from "../logging/logger.js";
import {
  getCodexRolloutTreeEpoch,
  isCodexRolloutTreeEnumerationTrusted,
} from "../sessions/codex-rollout-tree-observation.js";
import {
  type CodexRolloutDiscoveryStats,
  createCodexSessionDiscoveryIndex,
  createCodexRolloutDiscoveryStats,
  readCodexRolloutMetadata,
} from "../sessions/codex-discovery.js";
import { locateCodexThread } from "../sessions/codex-thread-locator.js";
import type { Project } from "../supervisor/types.js";
import {
  codexRolloutRepresentation,
  findCodexRolloutRepresentation,
  isCodexRolloutFileName,
  plainCodexRolloutPath,
  preferPlainCodexRollouts,
} from "../utils/codexRolloutFiles.js";
import {
  canonicalizeProjectPath,
  encodeProjectId,
  getProjectIdentityKey,
} from "./paths.js";

export const CODEX_SESSIONS_DIR =
  process.env.CODEX_SESSIONS_DIR ?? getDefaultCodexSessionsDir();

export function getDefaultCodexHomeDir(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function getDefaultCodexSessionsDir(): string {
  return join(getDefaultCodexHomeDir(), "sessions");
}

interface CodexSessionInfo {
  id: string;
  cwd: string;
  filePath: string;
  timestamp: string;
  mtime: number;
  isSubagent: boolean;
}

function chooseDisplayProjectPath(
  variants: Map<string, { count: number; lastActivity: number }>,
): string {
  let bestPath: string | null = null;
  let bestCount = -1;
  let bestLastActivity = -1;

  for (const [path, stats] of variants) {
    if (
      bestPath === null ||
      stats.count > bestCount ||
      (stats.count === bestCount && stats.lastActivity > bestLastActivity) ||
      (stats.count === bestCount &&
        stats.lastActivity === bestLastActivity &&
        path < bestPath)
    ) {
      bestPath = path;
      bestCount = stats.count;
      bestLastActivity = stats.lastActivity;
    }
  }

  return bestPath ?? "";
}

export interface CodexScannerOptions {
  sessionsDir?: string; // override for testing
  dataDir?: string;
  discoveryIndex?: SessionDiscoveryIndex;
  slowLogThresholdMs?: number;
}

/** How long to cache scan results (ms) */
const SCAN_CACHE_TTL = 5_000;
const DEFAULT_SLOW_LOG_THRESHOLD_MS = 250;
const DIR_YIELD_INTERVAL = 16;

const yieldEventLoop = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function isPathWithinDir(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, filePath);
  return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
}

/** True for a Codex date subtree under sessionsDir (`YYYY`, `YYYY/MM`, `YYYY/MM/DD`). */
function isCodexDateSubdirRelativePath(relativePath: string): boolean {
  const parts = relativePath.split(sep).filter(Boolean);
  return (
    parts.length >= 1 &&
    parts.length <= 3 &&
    parts.every((segment) => /^\d{2,4}$/.test(segment))
  );
}

/** Drop redundant descendant directories so overlapping roots are walked once. */
function collapseOverlappingDirs(dirs: readonly string[]): string[] {
  const unique = [...new Set(dirs)].sort((a, b) => a.length - b.length);
  const roots: string[] = [];
  for (const dir of unique) {
    if (!roots.some((parent) => isPathWithinDir(dir, parent))) {
      roots.push(dir);
    }
  }
  return roots;
}

export interface CodexScannerMetrics {
  sessionsDir: string;
  durationMs: number;
  sessionsDirExists: boolean;
  directoriesVisited: number;
  directoryReadErrors: number;
  rolloutFilesFound: number;
  rolloutFilesAfterPrecedence: number;
  plainRolloutFiles: number;
  compressedRolloutFiles: number;
  precedenceSkippedCompressed: number;
  sessionsParsed: number;
  failedFiles: number;
  discovery: CodexRolloutDiscoveryStats;
}

export class CodexSessionScanner {
  private sessionsDir: string;
  private discoveryIndex?: SessionDiscoveryIndex;
  private slowLogThresholdMs: number;
  private cachedScan: {
    result: CodexSessionInfo[];
    timestamp: number;
    /** Watcher epoch the enumeration began under; see tree observation. */
    epoch: number | null;
  } | null = null;
  private lastScanMetrics: CodexScannerMetrics | null = null;
  private changedFiles = new Set<string>();
  private changedDirs = new Set<string>();
  private scanEpoch = 0;
  private inFlightScan: Promise<CodexSessionInfo[]> | null = null;
  /** The tree observation epoch the in-flight scan will be accepted under. */
  private inFlightEpoch: number | null = null;

  constructor(options: CodexScannerOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? CODEX_SESSIONS_DIR;
    this.discoveryIndex =
      options.discoveryIndex ??
      createCodexSessionDiscoveryIndex(options.dataDir, this.sessionsDir);
    this.slowLogThresholdMs = Math.max(
      0,
      options.slowLogThresholdMs ?? DEFAULT_SLOW_LOG_THRESHOLD_MS,
    );
  }

  invalidateCache(filePath?: string): void {
    if (filePath) {
      const relativePath = relative(this.sessionsDir, filePath);
      if (
        relativePath !== "" &&
        relativePath.split(sep)[0] !== ".." &&
        !isAbsolute(relativePath)
      ) {
        if (isCodexRolloutFileName(filePath)) {
          this.changedFiles.add(plainCodexRolloutPath(filePath));
          return;
        }
        // Dirty date subdirectory (e.g. ~/.codex/sessions/2026/12/26): refresh
        // only this subtree rather than discarding the full historical cache.
        if (isCodexDateSubdirRelativePath(relativePath)) {
          this.changedDirs.add(filePath);
          return;
        }
        // Ignore unrelated non-rollout files inside the sessions tree so they
        // never poison dirty-dir reads with ENOTDIR or force a full-tree walk.
        return;
      }
    }
    this.scanEpoch += 1;
    this.cachedScan = null;
    this.changedFiles.clear();
    this.changedDirs.clear();
  }

  /**
   * Drop the enumeration unless it was walked, or is being walked, under the
   * tree's current observation epoch. A caller that cannot vouch for the
   * enumeration itself (a new project discovery observer) must not discard
   * one the watcher has covered since before its walk: on a host whose
   * sessions change faster than a discovery completes, doing so re-walks the
   * whole store for every attempt. Reported changes stay queued either way.
   */
  invalidateUnlessObserved(): void {
    const epoch =
      this.inFlightScan !== null ? this.inFlightEpoch : this.cachedScan?.epoch;
    if (isCodexRolloutTreeEnumerationTrusted(this.sessionsDir, epoch)) return;
    this.invalidateCache();
  }

  getLastScanMetrics(): CodexScannerMetrics | null {
    return this.lastScanMetrics
      ? cloneCodexScannerMetrics(this.lastScanMetrics)
      : null;
  }

  /**
   * Scan all Codex sessions and group them by project (cwd).
   * Returns projects sorted by last activity (most recent first).
   */
  async listProjects(
    options: { allowStaleSnapshot?: boolean } = {},
  ): Promise<Project[]> {
    const sessions = await this.scanAllSessions(options.allowStaleSnapshot);

    // Group sessions by cwd
    const projectMap = new Map<
      string,
      {
        sessions: CodexSessionInfo[];
        lastActivity: number;
        pathVariants: Map<string, { count: number; lastActivity: number }>;
      }
    >();

    for (const session of sessions) {
      if (session.isSubagent) {
        continue;
      }

      const projectPath = canonicalizeProjectPath(session.cwd);
      const projectKey = getProjectIdentityKey(projectPath);
      const existing = projectMap.get(projectKey);
      if (existing) {
        existing.sessions.push(session);
        if (session.mtime > existing.lastActivity) {
          existing.lastActivity = session.mtime;
        }
        const variant = existing.pathVariants.get(projectPath);
        if (variant) {
          variant.count += 1;
          variant.lastActivity = Math.max(variant.lastActivity, session.mtime);
        } else {
          existing.pathVariants.set(projectPath, {
            count: 1,
            lastActivity: session.mtime,
          });
        }
      } else {
        projectMap.set(projectKey, {
          sessions: [session],
          lastActivity: session.mtime,
          pathVariants: new Map([
            [
              projectPath,
              {
                count: 1,
                lastActivity: session.mtime,
              },
            ],
          ]),
        });
      }
    }

    // Convert to Project[]
    const projects: Project[] = [];
    for (const data of projectMap.values()) {
      const cwd = chooseDisplayProjectPath(data.pathVariants);
      projects.push({
        id: encodeProjectId(cwd),
        path: cwd,
        name: basename(cwd),
        sessionCount: data.sessions.length,
        sessionCountsByProvider: { codex: data.sessions.length },
        sessionDir: this.sessionsDir, // All sessions are in the same tree
        activeOwnedCount: 0,
        activeExternalCount: 0,
        lastActivity: new Date(data.lastActivity).toISOString(),
        provider: "codex",
      });
    }

    // Sort by last activity descending
    projects.sort((a, b) => {
      if (!a.lastActivity) return 1;
      if (!b.lastActivity) return -1;
      return (
        new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
      );
    });

    return projects;
  }

  /**
   * Get sessions for a specific project (cwd).
   */
  async getSessionsForProject(
    projectPath: string,
  ): Promise<CodexSessionInfo[]> {
    const sessions = await this.scanAllSessions();
    const canonicalProjectPath = canonicalizeProjectPath(projectPath);
    const projectIdentityKey = getProjectIdentityKey(canonicalProjectPath);
    return sessions
      .filter(
        (s) =>
          !s.isSubagent && getProjectIdentityKey(s.cwd) === projectIdentityKey,
      )
      .sort((a, b) => b.mtime - a.mtime);
  }

  /** The shared native point locator first; enumerate only on its fallback. */
  async getSessionProjectPath(sessionId: string): Promise<string | null> {
    const located = await locateCodexThread({
      sessionsDir: this.sessionsDir,
      threadId: sessionId,
      ...(this.discoveryIndex ? { discoveryIndex: this.discoveryIndex } : {}),
    });
    if (located.kind === "retry") return this.getSessionProjectPath(sessionId);
    const session =
      (located.kind === "found" ? located.session : null) ??
      (await this.scanAllSessions()).find(
        (candidate) => !candidate.isSubagent && candidate.id === sessionId,
      );
    return session && !session.isSubagent
      ? canonicalizeProjectPath(session.cwd)
      : null;
  }

  /**
   * Scan all session files and extract metadata from the first line.
   * Results are cached for SCAN_CACHE_TTL to avoid redundant filesystem work.
   */
  private async scanAllSessions(
    allowStaleSnapshot = false,
  ): Promise<CodexSessionInfo[]> {
    if (this.inFlightScan !== null) {
      await this.inFlightScan;
      return this.scanAllSessions(allowStaleSnapshot);
    }
    if (
      this.cachedScan &&
      this.changedFiles.size === 0 &&
      this.changedDirs.size === 0 &&
      (allowStaleSnapshot ||
        isCodexRolloutTreeEnumerationTrusted(
          this.sessionsDir,
          this.cachedScan.epoch,
        ) ||
        Date.now() - this.cachedScan.timestamp < SCAN_CACHE_TTL)
    ) {
      return this.cachedScan.result;
    }

    const epoch = this.scanEpoch;
    const changed = [...this.changedFiles];
    const changedDirs = [...this.changedDirs];
    this.changedFiles.clear();
    this.changedDirs.clear();
    const accepted = this.cachedScan;
    const incremental =
      accepted !== null && (changed.length > 0 || changedDirs.length > 0);
    // A rescan proves only what the watcher could have reported from its
    // start, so read the epoch before walking.
    const observationEpoch = incremental
      ? accepted.epoch
      : getCodexRolloutTreeEpoch(this.sessionsDir);
    const scan = (async () => {
      try {
        const updates =
          incremental && changedDirs.length > 0
            ? await this.scanFiles(changed, changedDirs)
            : await this.scanFiles(incremental ? changed : null);
        let result = updates;
        if (incremental) {
          const sessions = new Map(
            accepted.result.map((row) => [
              plainCodexRolloutPath(row.filePath),
              row,
            ]),
          );
          for (const filePath of changed) sessions.delete(filePath);
          if (changedDirs.length > 0) {
            for (const key of sessions.keys()) {
              if (changedDirs.some((dir) => isPathWithinDir(key, dir))) {
                sessions.delete(key);
              }
            }
          }
          for (const row of updates)
            sessions.set(plainCodexRolloutPath(row.filePath), row);
          result = [...sessions.values()];
        }
        if (epoch === this.scanEpoch) {
          this.cachedScan = {
            result,
            timestamp: Date.now(),
            epoch: observationEpoch,
          };
        }
        return result;
      } catch (error) {
        if (epoch === this.scanEpoch) {
          for (const filePath of changed) this.changedFiles.add(filePath);
          for (const dir of changedDirs) this.changedDirs.add(dir);
        }
        throw error;
      }
    })();
    this.inFlightScan = scan;
    this.inFlightEpoch = observationEpoch;
    try {
      return await scan;
    } finally {
      if (this.inFlightScan === scan) this.inFlightScan = null;
    }
  }

  private async scanFiles(
    changed: string[] | null,
    changedDirs?: string[],
  ): Promise<CodexSessionInfo[]> {
    const metrics = createCodexScannerMetrics(this.sessionsDir);
    const scanStartedAt = Date.now();
    const sessions: CodexSessionInfo[] = [];

    try {
      await stat(this.sessionsDir);
      metrics.sessionsDirExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Sessions directory doesn't exist
      metrics.durationMs = Date.now() - scanStartedAt;
      this.lastScanMetrics = cloneCodexScannerMetrics(metrics);
      this.logScanMetrics(metrics);
      return [];
    }

    // Recursively find Codex rollout files (full tree, or only dirty subtrees
    // and dirty files on incremental refresh). Codex may compress cold rollouts
    // from rollout-*.jsonl to rollout-*.jsonl.zst.
    const dirs = collapseOverlappingDirs(changedDirs ?? []);
    let files: string[];
    if (!changed && dirs.length === 0) {
      files = await this.findJsonlFiles(this.sessionsDir, metrics);
    } else {
      const discovered = new Set<string>();
      for (const dir of dirs) {
        let dirStats: Awaited<ReturnType<typeof lstat>>;
        try {
          dirStats = await lstat(dir);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") continue;
          throw error;
        }
        // Match full enumeration: never follow symlinks or read regular files.
        if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) continue;
        const dirFiles: string[] = [];
        await this.collectJsonlFiles(dir, dirFiles, metrics);
        for (const f of dirFiles) discovered.add(f);
      }
      for (const plainPath of changed ?? []) {
        if (dirs.some((dir) => isPathWithinDir(plainPath, dir))) continue;
        const filePath = await findCodexRolloutRepresentation(plainPath);
        if (!filePath || discovered.has(filePath)) continue;
        discovered.add(filePath);
        metrics.rolloutFilesFound += 1;
        if (codexRolloutRepresentation(filePath) === "zstd")
          metrics.compressedRolloutFiles += 1;
        else metrics.plainRolloutFiles += 1;
      }
      const discoveredList = [...discovered];
      files = preferPlainCodexRollouts(discoveredList);
      metrics.rolloutFilesAfterPrecedence = files.length;
      metrics.precedenceSkippedCompressed =
        discoveredList.length - files.length;
    }

    getLogger().debug(
      `[CodexScanner] Found ${files.length} .jsonl files in ${this.sessionsDir}`,
    );

    // Read first line of each file in parallel (with concurrency limit),
    // yielding between batches so unrelated HTTP routes are not starved.
    const BATCH_SIZE = 50;
    let failCount = 0;
    for (let i = 0; i < files.length; i += BATCH_SIZE) {
      if (i > 0) await yieldEventLoop();
      const batch = files.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((f) => this.readSessionMeta(f, metrics)),
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        if (result.value) {
          sessions.push(result.value);
        } else {
          failCount++;
        }
      }
    }
    await this.discoveryIndex?.flush();

    if (files.length > 0 && sessions.length === 0) {
      getLogger().warn(
        `[CodexScanner] Found ${files.length} .jsonl files but parsed 0 sessions (${failCount} failed). Session files may use an unsupported format. First file: ${files[0]}`,
      );
    } else if (failCount > 0) {
      getLogger().debug(
        `[CodexScanner] Parsed ${sessions.length} sessions, ${failCount} files skipped`,
      );
    }

    metrics.sessionsParsed = sessions.length;
    metrics.failedFiles = failCount;
    metrics.durationMs = Date.now() - scanStartedAt;
    this.lastScanMetrics = cloneCodexScannerMetrics(metrics);
    this.logScanMetrics(metrics);
    return sessions;
  }

  /**
   * Recursively find all Codex rollout files in a directory.
   */
  private async findJsonlFiles(
    dir: string,
    metrics: CodexScannerMetrics,
  ): Promise<string[]> {
    const files: string[] = [];
    await this.collectJsonlFiles(dir, files, metrics);
    const preferredFiles = preferPlainCodexRollouts(files);
    metrics.rolloutFilesAfterPrecedence = preferredFiles.length;
    metrics.precedenceSkippedCompressed = files.length - preferredFiles.length;
    return preferredFiles;
  }

  private async collectJsonlFiles(
    dir: string,
    files: string[],
    metrics: CodexScannerMetrics,
  ): Promise<void> {
    try {
      metrics.directoriesVisited += 1;
      if (metrics.directoriesVisited % DIR_YIELD_INTERVAL === 0) {
        await yieldEventLoop();
      }
      const entries = await readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await this.collectJsonlFiles(fullPath, files, metrics);
        } else if (entry.isFile() && isCodexRolloutFileName(entry.name)) {
          files.push(fullPath);
          metrics.rolloutFilesFound += 1;
          if (codexRolloutRepresentation(fullPath) === "zstd") {
            metrics.compressedRolloutFiles += 1;
          } else {
            metrics.plainRolloutFiles += 1;
          }
        }
      }
    } catch (error) {
      metrics.directoryReadErrors += 1;
      getLogger().debug(
        `[CodexScanner] Error scanning directory ${dir}: ${error instanceof Error ? error.message : error}`,
      );
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /**
   * Read just the first line of a session file to extract metadata.
   * Reads only the first 4KB to avoid loading large session files.
   */
  private async readSessionMeta(
    filePath: string,
    metrics: CodexScannerMetrics,
  ): Promise<CodexSessionInfo | null> {
    try {
      const session = await readCodexRolloutMetadata({
        sessionsDir: this.sessionsDir,
        filePath,
        ...(this.discoveryIndex ? { discoveryIndex: this.discoveryIndex } : {}),
        metrics: metrics.discovery,
      });
      if (!session) return null;
      return {
        id: session.id,
        cwd: session.cwd,
        filePath,
        timestamp: session.timestamp,
        mtime: session.mtime,
        isSubagent: session.isSubagent,
      };
    } catch (error) {
      getLogger().debug(
        `[CodexScanner] Error reading ${filePath}: ${error instanceof Error ? error.message : error}`,
      );
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private logScanMetrics(metrics: CodexScannerMetrics): void {
    const payload = {
      event: "codex_scanner_scan",
      ...metrics,
    };
    if (metrics.durationMs >= this.slowLogThresholdMs) {
      getLogger().warn(payload, "CODEX_SCANNER: slow scan");
      return;
    }
    getLogger().debug(payload, "CODEX_SCANNER: scan complete");
  }
}

function createCodexScannerMetrics(sessionsDir: string): CodexScannerMetrics {
  return {
    sessionsDir,
    durationMs: 0,
    sessionsDirExists: false,
    directoriesVisited: 0,
    directoryReadErrors: 0,
    rolloutFilesFound: 0,
    rolloutFilesAfterPrecedence: 0,
    plainRolloutFiles: 0,
    compressedRolloutFiles: 0,
    precedenceSkippedCompressed: 0,
    sessionsParsed: 0,
    failedFiles: 0,
    discovery: createCodexRolloutDiscoveryStats(),
  };
}

function cloneCodexScannerMetrics(
  metrics: CodexScannerMetrics,
): CodexScannerMetrics {
  return {
    ...metrics,
    discovery: { ...metrics.discovery },
  };
}
