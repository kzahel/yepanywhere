import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { mapConcurrent } from "../lib/mapConcurrent.js";
import { provesAbsence } from "../projects/projectPathTrieModel.js";
import { getProjectIdentityKey } from "../projects/paths.js";
import { catalogFileVersion } from "./catalog-adapters/row.js";

export interface GrokSessionInfo {
  /**
   * The canonical durable ID for this Grok session.
   *
   * summary.json:info.id is the ACP handle. The directory basename is the
   * fallback only for older summaries without that field.
   */
  id: string;

  /** The actual directory name on disk (the most direct locatable key). */
  dirBasename: string;

  dirPath: string;
  cwd: string;
  summaryPath: string;
  mtime: number;
  size: number;
}

/** One walk's sessions by project identity, in directory order. */
export type GrokSessionsByProject = ReadonlyMap<
  string,
  readonly GrokSessionInfo[]
>;

interface ScannedSession extends GrokSessionInfo {
  sourceVersion: string;
}

interface GrokSessionsDirScan {
  startedAt: number;
  settled: boolean;
  sessions: Promise<GrokSessionsByProject>;
  /** Last settled result by summary path; spares unchanged files a read. */
  byPath: ReadonlyMap<string, ScannedSession>;
}

const GROK_SCAN_TTL_MS = 5000;
const GROK_SCAN_CONCURRENCY = 16;

/**
 * One enumeration per sessions directory, shared by every reader. Readers are
 * per project, but Grok stores every project's sessions under one directory,
 * so a walk per reader costs a list over N projects N walks, and a project
 * without Grok sessions repeated its walk on every call. Keys are configured
 * sessions directories, so the map stays small; each entry holds the sessions
 * its last walk found.
 */
const grokSessionsDirScans = new Map<string, GrokSessionsDirScan>();

async function readSummaryInfo(
  sessionsDir: string,
  encoded: string,
  uuid: string,
  previous?: ReadonlyMap<string, ScannedSession>,
): Promise<ScannedSession | undefined> {
  const dirPath = join(sessionsDir, encoded, uuid);
  const summaryPath = join(dirPath, "summary.json");
  try {
    const decodedCwd = decodeURIComponent(encoded);
    const stats = await stat(summaryPath);
    const sourceVersion = catalogFileVersion(stats);
    const known = previous?.get(summaryPath);
    if (known?.sourceVersion === sourceVersion) return known;
    const summary = JSON.parse(await readFile(summaryPath, "utf-8"));
    // Preserve the ACP identity even when its directory spelling differs.
    const id =
      typeof summary.info?.id === "string" && summary.info.id
        ? summary.info.id
        : uuid;
    const cwd =
      typeof summary.info?.cwd === "string" ? summary.info.cwd : decodedCwd;
    if (getProjectIdentityKey(cwd) !== getProjectIdentityKey(decodedCwd))
      return undefined;
    return {
      id,
      dirBasename: uuid,
      dirPath,
      cwd,
      summaryPath,
      mtime: stats.mtimeMs,
      size: stats.size,
      sourceVersion,
    };
  } catch {
    // Not a valid Grok session dir (missing or bad summary.json)
    return undefined;
  }
}

async function walkGrokSessionsDir(
  sessionsDir: string,
  previous: ReadonlyMap<string, ScannedSession>,
): Promise<ScannedSession[]> {
  const cwdDirs = await readdir(sessionsDir);
  const candidates = await mapConcurrent(
    cwdDirs.filter((encoded) => encoded !== "session_search.sqlite"),
    GROK_SCAN_CONCURRENCY,
    async (encoded) => {
      const uuids = await readdir(join(sessionsDir, encoded)).catch(() => []);
      return uuids.map((uuid) => ({ encoded, uuid }));
    },
  );
  const found = await mapConcurrent(
    candidates.flat(),
    GROK_SCAN_CONCURRENCY,
    ({ encoded, uuid }) =>
      readSummaryInfo(sessionsDir, encoded, uuid, previous),
  );
  return found.filter((info) => info !== undefined);
}

/**
 * Every Grok session under `sessionsDir`, by project. A walk is reused for
 * five seconds, whatever it found. Callers share these objects and must not
 * change them.
 */
export function scanGrokSessionsDir(
  sessionsDir: string,
): Promise<GrokSessionsByProject> {
  const now = Date.now();
  const current = grokSessionsDirScans.get(sessionsDir);
  if (
    current &&
    (!current.settled || now - current.startedAt < GROK_SCAN_TTL_MS)
  )
    return current.sessions;
  const scan: GrokSessionsDirScan = {
    startedAt: now,
    settled: false,
    sessions: Promise.resolve(new Map()),
    byPath: current?.byPath ?? new Map(),
  };
  const forget = () => {
    if (grokSessionsDirScans.get(sessionsDir) === scan)
      grokSessionsDirScans.delete(sessionsDir);
  };
  scan.sessions = walkGrokSessionsDir(sessionsDir, scan.byPath).then(
    (found) => {
      scan.settled = true;
      scan.byPath = new Map(found.map((info) => [info.summaryPath, info]));
      const byProject = new Map<string, GrokSessionInfo[]>();
      for (const info of found) {
        const key = getProjectIdentityKey(info.cwd);
        const project = byProject.get(key);
        if (project) project.push(info);
        else byProject.set(key, [info]);
      }
      return byProject;
    },
    (error: unknown) => {
      scan.settled = true;
      // A store never used is empty; one that could not be read is unknown.
      if (!provesAbsence(error)) forget();
      return new Map();
    },
  );
  grokSessionsDirScans.set(sessionsDir, scan);
  return scan.sessions;
}

/** Walk again on the next scan: a summary no longer says what it did. */
export function invalidateGrokSessionsDir(sessionsDir: string): void {
  grokSessionsDirScans.delete(sessionsDir);
}

/**
 * The session in its own directory, for one that started after the shared
 * walk. Reads that directory under each encoded cwd given, or under all of
 * them, and lists no sessions.
 */
export async function locateGrokSession(
  sessionsDir: string,
  sessionId: string,
  encodedCwds?: readonly string[],
): Promise<GrokSessionInfo | undefined> {
  // The id may come from a request; only a directory name can be probed.
  if (["", ".", ".."].includes(sessionId) || basename(sessionId) !== sessionId)
    return undefined;
  const found = await mapConcurrent(
    encodedCwds ?? (await readdir(sessionsDir).catch(() => [])),
    GROK_SCAN_CONCURRENCY,
    (encoded) => readSummaryInfo(sessionsDir, encoded, sessionId),
  );
  return found.find((info) => info?.id === sessionId);
}
