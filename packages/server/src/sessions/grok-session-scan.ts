import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createLruMap, refreshLruMap } from "../lib/lruCollections.js";
import { mapConcurrent } from "../lib/mapConcurrent.js";
import { registerIdleSweep } from "../lib/processIdleSweep.js";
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

interface ScannedSession extends Readonly<GrokSessionInfo> {
  sourceVersion: string;
}

interface GrokSessionsDirScan {
  /** Its place among every walk this process has begun. */
  readonly walk: number;
  readonly startedAt: number;
  /** When a lookup last had the store walked again for what it missed. */
  missWalkAt: number;
  usedAt: number;
  settled: boolean;
  /** A summary has been seen to say something else since. */
  stale: boolean;
  done: Promise<void>;
  /** By project identity and session id; empty until the walk settles. */
  byProject: Map<string, Map<string, ScannedSession>>;
  /** Last settled result by summary path; spares unchanged files a read. */
  byPath: Map<string, ScannedSession>;
}

/** Whose sessions, and where they are kept. */
export interface GrokSessionScope {
  sessionsDir: string;
  /** None for every project's. */
  projectIdentityKey?: string;
}

const GROK_SCAN_TTL_MS = 5000;
const GROK_SCAN_CONCURRENCY = 16;
/** Past the TTL a walk only spares the next one its reads. */
const GROK_SCAN_IDLE_MS = 5 * 60_000;
const MAX_GROK_SCANS = 8;

/**
 * One enumeration per sessions directory, shared by every reader. Readers are
 * per project, but Grok stores every project's sessions under one directory,
 * so a walk per reader costs a list over N projects N walks, and a project
 * without Grok sessions repeated its walk on every call.
 *
 * Bounded to the eight directories used last, normally one. Each holds one
 * small record for each session its last walk found, and is released once
 * unused for five minutes. Readers take copies and keep none.
 */
const grokScans = createLruMap<string, GrokSessionsDirScan>();
let unregisterIdleSweep: (() => void) | undefined;
let walks = 0;

function releaseIdleGrokScans(now: number): void {
  for (const [sessionsDir, scan] of grokScans)
    if (scan.settled && now - scan.usedAt >= GROK_SCAN_IDLE_MS)
      grokScans.delete(sessionsDir);
  if (grokScans.size) return;
  unregisterIdleSweep?.();
  unregisterIdleSweep = undefined;
}

function retainGrokScan(sessionsDir: string, scan: GrokSessionsDirScan): void {
  scan.usedAt = Date.now();
  refreshLruMap(grokScans, sessionsDir, scan);
  for (const oldest of grokScans.keys()) {
    if (grokScans.size <= MAX_GROK_SCANS) break;
    grokScans.delete(oldest);
  }
  unregisterIdleSweep ??= registerIdleSweep(releaseIdleGrokScans);
}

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
  // The last of several directories claiming one id is found, as in the
  // catalog, so their order must not be the filesystem's.
  return found
    .filter((info) => info !== undefined)
    .sort((a, b) => (a.dirPath < b.dirPath ? -1 : 1));
}

function addScannedSession(
  scan: GrokSessionsDirScan,
  info: ScannedSession,
): void {
  scan.byPath.set(info.summaryPath, info);
  const key = getProjectIdentityKey(info.cwd);
  const project = scan.byProject.get(key);
  if (project) project.set(info.id, info);
  else scan.byProject.set(key, new Map([[info.id, info]]));
}

function startGrokScan(sessionsDir: string): GrokSessionsDirScan {
  const now = Date.now();
  const previous = grokScans.get(sessionsDir);
  const scan: GrokSessionsDirScan = {
    walk: ++walks,
    startedAt: now,
    missWalkAt: previous?.missWalkAt ?? Number.NEGATIVE_INFINITY,
    usedAt: now,
    settled: false,
    stale: false,
    done: Promise.resolve(),
    byProject: new Map(),
    byPath: previous?.byPath ?? new Map(),
  };
  scan.done = walkGrokSessionsDir(sessionsDir, scan.byPath).then(
    (found) => {
      scan.byPath = new Map();
      for (const info of found) addScannedSession(scan, info);
      scan.settled = true;
    },
    (error: unknown) => {
      // A store never used is empty; one that could not be read is unknown.
      if (provesAbsence(error)) scan.byPath = new Map();
      else scan.stale = true;
      scan.settled = true;
    },
  );
  retainGrokScan(sessionsDir, scan);
  return scan;
}

/** A walk reused for five seconds, whatever it found. */
async function sharedGrokScan(
  sessionsDir: string,
): Promise<GrokSessionsDirScan> {
  let scan = grokScans.get(sessionsDir);
  if (
    scan &&
    !scan.stale &&
    (!scan.settled || Date.now() - scan.startedAt < GROK_SCAN_TTL_MS)
  )
    retainGrokScan(sessionsDir, scan);
  else scan = startGrokScan(sessionsDir);
  await scan.done;
  return scan;
}

/**
 * A walk begun after walk `after`, for a lookup that found nothing in older
 * ones. None when another lookup had the store walked within the last five
 * seconds, so a session under another name than its id can go unseen that
 * long.
 */
async function grokScanForMiss(
  sessionsDir: string,
  after: number,
): Promise<GrokSessionsDirScan | undefined> {
  const running = grokScans.get(sessionsDir);
  if (running && running.walk <= after && !running.settled) await running.done;
  let scan = grokScans.get(sessionsDir);
  if (!scan || scan.walk <= after || scan.stale) {
    const now = Date.now();
    if (scan && now - scan.missWalkAt < GROK_SCAN_TTL_MS) return undefined;
    scan = startGrokScan(sessionsDir);
    scan.missWalkAt = now;
  }
  await scan.done;
  return scan;
}

function scannedSession(
  scan: GrokSessionsDirScan,
  scope: GrokSessionScope,
  sessionId: string,
): GrokSessionInfo | undefined {
  let found: ScannedSession | undefined;
  if (scope.projectIdentityKey !== undefined)
    found = scan.byProject.get(scope.projectIdentityKey)?.get(sessionId);
  else
    for (const project of scan.byProject.values())
      found = project.get(sessionId) ?? found;
  return found && { ...found };
}

/** The scope's sessions as of a walk at most five seconds old. */
export async function listGrokSessions(
  scope: GrokSessionScope,
): Promise<GrokSessionInfo[]> {
  const { byProject } = await sharedGrokScan(scope.sessionsDir);
  const projects =
    scope.projectIdentityKey === undefined
      ? [...byProject.values()]
      : [byProject.get(scope.projectIdentityKey) ?? new Map()];
  const sessions = new Map<string, GrokSessionInfo>();
  for (const project of projects)
    for (const info of project.values()) sessions.set(info.id, { ...info });
  return [...sessions.values()];
}

/** What the last walk knows of one session, without waiting for another. */
export function peekGrokSession(
  scope: GrokSessionScope,
  sessionId: string,
): GrokSessionInfo | undefined {
  const scan = grokScans.get(scope.sessionsDir);
  return scan && scannedSession(scan, scope, sessionId);
}

/**
 * One session by id, however recently it was written. One the shared walk
 * misses is looked for in the directory of its own name, which is where Grok
 * puts it. A summary can give another id than its directory, so only then is
 * the store walked again, reading the summaries that changed. Lookups that
 * miss together share that walk, and it answers for later ones too, whatever
 * they look for: absent ids cost a store one such walk in five seconds.
 */
export async function findGrokSession(
  scope: GrokSessionScope,
  sessionId: string,
  options: {
    /** The encoded cwds to look under first; none for all of them. */
    encodedCwds?: readonly string[];
    isCancelled(): boolean;
  },
): Promise<GrokSessionInfo | undefined> {
  const { sessionsDir } = scope;
  const before = walks;
  const scan = await sharedGrokScan(sessionsDir);
  const info = scannedSession(scan, scope, sessionId);
  if (info || options.isCancelled()) return info;
  // The id may come from a request, and names a directory below. No session
  // has one that cannot, so it is not worth a walk either.
  if (["", ".", ".."].includes(sessionId) || basename(sessionId) !== sessionId)
    return undefined;
  const located = await locateGrokSession(
    sessionsDir,
    sessionId,
    options.encodedCwds,
  );
  if (options.isCancelled()) return undefined;
  if (
    located &&
    (scope.projectIdentityKey === undefined ||
      getProjectIdentityKey(located.cwd) === scope.projectIdentityKey)
  ) {
    const current = grokScans.get(sessionsDir);
    if (current?.settled) addScannedSession(current, located);
    return { ...located };
  }
  // The walk was this call's own, so it saw everything the call can expect.
  if (scan.walk > before) return undefined;
  const newer = await grokScanForMiss(sessionsDir, before);
  return newer && scannedSession(newer, scope, sessionId);
}

/** Walk again on the next scan: a summary no longer says what it did. */
export function invalidateGrokSessionsDir(sessionsDir: string): void {
  const scan = grokScans.get(sessionsDir);
  if (scan) scan.stale = true;
}

/**
 * The session in the directory of its own name, under each encoded cwd given
 * or under all of them. Lists no sessions.
 */
async function locateGrokSession(
  sessionsDir: string,
  sessionId: string,
  encodedCwds?: readonly string[],
): Promise<ScannedSession | undefined> {
  const found = await mapConcurrent(
    encodedCwds ?? (await readdir(sessionsDir).catch(() => [])),
    GROK_SCAN_CONCURRENCY,
    (encoded) => readSummaryInfo(sessionsDir, encoded, sessionId),
  );
  return found.find((info) => info?.id === sessionId);
}
