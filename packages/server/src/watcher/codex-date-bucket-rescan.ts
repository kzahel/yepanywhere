import path, { type PlatformPath } from "node:path";

const RECENT_DAYS = 3;
const HEALTHY_RECENT_INTERVAL_MS = 60_000;
const BACKUP_INTERVAL_MS = 30_000;
const BACKUP_BATCH_SIZE = 4;
const SLOW_RATIO = 0.2;
const SLOW_CAP_MS = 250;
const SLOW_SCAN_DELAY_FACTOR = 10;
const MAX_RECENT_DELAY_MS = 60_000;
const MAX_BACKUP_DELAY_MS = 5 * 60_000;

export function isCodexDateBucket(
  relativeDir: string,
  separator = path.sep,
): boolean {
  const parts = relativeDir.split(separator);
  return (
    parts.length === 3 &&
    /^\d{4}\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])$/.test(parts.join("/"))
  );
}

function recentBuckets(paths: PlatformPath): Set<string> {
  const day = new Date(Date.now());
  day.setDate(day.getDate() + 1);
  const buckets = new Set<string>();
  for (let offset = -1; offset < RECENT_DAYS; offset++) {
    buckets.add(
      paths.join(
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, "0"),
        String(day.getDate()).padStart(2, "0"),
      ),
    );
    day.setDate(day.getDate() - 1);
  }
  return buckets;
}

type Mode = "codex-recent" | "codex-backup";

export class CodexRescanScope {
  private readonly ancestors = new Set<string>();
  private readonly unreadable = new Set<string>();

  constructor(
    readonly mode: Mode,
    private readonly root: string,
    readonly shallow: ReadonlySet<string>,
    readonly buckets: ReadonlySet<string>,
    readonly minimumDelayMs: number,
    private readonly paths: PlatformPath,
  ) {
    for (const dir of [...shallow, ...buckets]) {
      for (
        let parent = paths.dirname(dir);
        parent !== ".";
        parent = paths.dirname(parent)
      ) {
        this.ancestors.add(parent);
      }
      this.ancestors.add(".");
    }
  }

  private relativePath(fullPath: string): string {
    return this.paths.relative(this.root, fullPath) || ".";
  }

  private inBucket(dir: string): boolean {
    for (const bucket of this.buckets)
      if (dir === bucket || dir.startsWith(`${bucket}${this.paths.sep}`))
        return true;
    return false;
  }

  visitsDirectory(fullPath: string): boolean {
    const dir = this.relativePath(fullPath);
    return (
      this.ancestors.has(dir) || this.shallow.has(dir) || this.inBucket(dir)
    );
  }

  covers(fullPath: string): boolean {
    const suffix = this.relativePath(fullPath);
    return (
      this.shallow.has(this.paths.dirname(suffix)) ||
      this.shallow.has(suffix) ||
      this.inBucket(suffix)
    );
  }

  markUnreadable(fullPath: string): void {
    this.unreadable.add(this.relativePath(fullPath));
  }

  isUnreadable(fullPath: string): boolean {
    const suffix = this.relativePath(fullPath);
    for (const entry of this.unreadable) {
      if (
        entry === "." ||
        entry === suffix ||
        suffix.startsWith(`${entry}${this.paths.sep}`)
      )
        return true;
    }
    return false;
  }
}

interface ScanPace {
  finishedAt: number;
  delayMs: number;
}

export interface CodexRescanMetrics {
  scanMode: Mode;
  dateBucketsVisited: number;
  knownDateBuckets: number;
  scopeRescanNextMs: number;
  scopeRescanBackoffReason:
    | "overlap"
    | "slow"
    | "recovered"
    | "hint-backoff"
    | "unchanged";
}

/** One attachment's rolling backup cursor and index of paths by scan scope. */
export class CodexDateBucketRescan {
  private readonly recent: ScanPace;
  private readonly backup: ScanPace;
  private readonly children = new Map<string, Set<string>>();
  private readonly filesByGroup = new Map<string, Set<string>>();
  private readonly knownBuckets = new Set<string>();
  private readonly pending: string[] = [];

  constructor(
    private readonly root: string,
    private readonly intervalMs: number,
    private readonly maxDelayMs: number,
    private readonly paths: PlatformPath = path,
  ) {
    this.recent = { finishedAt: performance.now(), delayMs: intervalMs };
    this.backup = {
      finishedAt: performance.now(),
      delayMs: BACKUP_INTERVAL_MS,
    };
  }

  resetFiles(paths: Iterable<string>): void {
    this.filesByGroup.clear();
    this.children.clear();
    this.knownBuckets.clear();
    for (const fullPath of paths) this.noteFile(fullPath);
  }

  private fileGroup(fullPath: string): string | undefined {
    const { dirname, isAbsolute, relative, sep } = this.paths;
    const suffix = relative(this.root, dirname(fullPath));
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`))
      return undefined;
    const bucket = suffix.split(sep, 3).join(sep);
    return isCodexDateBucket(bucket, sep) ? bucket : suffix || ".";
  }

  *knownPaths(scope: CodexRescanScope): Iterable<string> {
    for (const dir of [...scope.shallow, ...scope.buckets]) {
      // A directory may itself have a fingerprint from a native event.
      if (dir !== ".") yield this.paths.join(this.root, dir);
      yield* this.filesByGroup.get(dir) ?? [];
    }
  }

  forgetFile(fullPath: string): void {
    const group = this.fileGroup(fullPath);
    if (group === undefined) return;
    const files = this.filesByGroup.get(group);
    if (!files?.delete(fullPath) || files.size) return;
    this.filesByGroup.delete(group);
    this.knownBuckets.delete(group);
    for (let dir = group; dir !== "."; dir = this.paths.dirname(dir)) {
      if (this.children.has(dir) || this.filesByGroup.has(dir)) break;
      const parent = this.paths.dirname(dir);
      const siblings = this.children.get(parent);
      siblings?.delete(dir);
      if (siblings?.size === 0) this.children.delete(parent);
    }
  }

  /** Remember paths even if their whole day (or month) vanishes before backup. */
  noteFile(fullPath: string): void {
    const group = this.fileGroup(fullPath);
    if (group === undefined) return;
    const files = this.filesByGroup.get(group);
    if (files) {
      files.add(fullPath);
      return;
    }
    this.filesByGroup.set(group, new Set([fullPath]));
    if (group === ".") return;
    if (isCodexDateBucket(group, this.paths.sep)) this.knownBuckets.add(group);
    for (let dir = group; dir !== "."; dir = this.paths.dirname(dir)) {
      const parent = this.paths.dirname(dir);
      let entries = this.children.get(parent);
      if (!entries) {
        entries = new Set();
        this.children.set(parent, entries);
      }
      entries.add(dir);
    }
  }

  plan(fallback: boolean, hintBackoffMs: number): CodexRescanScope | undefined {
    const now = performance.now();
    const backupDelay = this.backupDelay(hintBackoffMs);
    const backupDue = now - this.backup.finishedAt >= backupDelay;
    const recentMinimum = Math.max(
      this.intervalMs,
      fallback ? 0 : HEALTHY_RECENT_INTERVAL_MS,
      hintBackoffMs,
    );
    const recentDue =
      now - this.recent.finishedAt >=
      Math.max(this.recent.delayMs, recentMinimum);
    if (
      recentDue &&
      (!backupDue || this.recent.finishedAt <= this.backup.finishedAt)
    ) {
      return new CodexRescanScope(
        "codex-recent",
        this.root,
        new Set(["."]),
        recentBuckets(this.paths),
        recentMinimum,
        this.paths,
      );
    }
    if (backupDue) {
      const recent = recentBuckets(this.paths);
      const batch = this.pending.length
        ? this.pending.slice(-BACKUP_BATCH_SIZE).reverse()
        : ["."];
      const { sep } = this.paths;
      return new CodexRescanScope(
        "codex-backup",
        this.root,
        new Set(batch.filter((dir) => !isCodexDateBucket(dir, sep))),
        new Set(
          batch.filter(
            (dir) => isCodexDateBucket(dir, sep) && !recent.has(dir),
          ),
        ),
        backupDelay,
        this.paths,
      );
    }
    return undefined;
  }

  complete(
    scope: CodexRescanScope,
    seenDirectories: ReadonlySet<string>,
    durationMs: number,
    overlap: boolean,
    hintBackoffMs: number,
  ): CodexRescanMetrics {
    const backup = scope.mode === "codex-backup";
    if (backup) this.advanceBackup(scope, seenDirectories);
    const pace = backup ? this.backup : this.recent;
    const minimum = backup
      ? Math.max(this.intervalMs, BACKUP_INTERVAL_MS)
      : this.intervalMs;
    const previous = pace.delayMs;
    const slow = durationMs >= Math.min(SLOW_CAP_MS, minimum * SLOW_RATIO);
    pace.finishedAt = performance.now();
    if (overlap || slow) {
      const maximum = Math.min(
        this.maxDelayMs,
        backup ? MAX_BACKUP_DELAY_MS : MAX_RECENT_DELAY_MS,
      );
      pace.delayMs = Math.min(
        Math.max(minimum, maximum),
        Math.max(2 * minimum, Math.ceil(durationMs * SLOW_SCAN_DELAY_FACTOR)),
      );
    } else {
      pace.delayMs = Math.max(minimum, Math.ceil(previous / 2));
    }
    let bucketsVisited = 0;
    for (const bucket of scope.buckets)
      if (seenDirectories.has(this.paths.join(this.root, bucket)))
        bucketsVisited++;
    return {
      scanMode: scope.mode,
      dateBucketsVisited: bucketsVisited,
      knownDateBuckets: this.knownBuckets.size,
      scopeRescanNextMs: backup
        ? this.backupDelay(hintBackoffMs)
        : Math.max(pace.delayMs, scope.minimumDelayMs),
      scopeRescanBackoffReason: overlap
        ? "overlap"
        : slow
          ? "slow"
          : hintBackoffMs > 0
            ? "hint-backoff"
            : pace.delayMs < previous
              ? "recovered"
              : "unchanged",
    };
  }

  private backupDelay(hintBackoffMs: number): number {
    return Math.max(
      this.intervalMs,
      this.backup.delayMs,
      hintBackoffMs > 0 ? 2 * BACKUP_INTERVAL_MS : 0,
    );
  }

  private advanceBackup(
    scope: CodexRescanScope,
    seenDirectories: ReadonlySet<string>,
  ): void {
    this.pending.splice(Math.max(0, this.pending.length - BACKUP_BATCH_SIZE));
    const found = new Map<string, Set<string>>();
    for (const fullPath of seenDirectories) {
      const dir = this.paths.relative(this.root, fullPath);
      const parent = this.paths.dirname(dir);
      if (!scope.shallow.has(parent)) continue;
      let entries = found.get(parent);
      if (!entries) {
        entries = new Set();
        found.set(parent, entries);
      }
      entries.add(dir);
    }
    const next: string[] = [];
    for (const dir of scope.shallow) {
      const observed = found.get(dir) ?? new Set<string>();
      if (scope.isUnreadable(this.paths.join(this.root, dir))) continue;
      // Known fingerprints keep their directory eligible even after it goes
      // missing or a previous pass could not read it.
      for (const child of new Set([
        ...observed,
        ...(this.children.get(dir) ?? []),
      ]))
        next.push(child);
    }
    // The stack takes its newest date paths from the end.
    next.sort((left, right) => left.localeCompare(right));
    for (const dir of next) this.pending.push(dir);
  }
}
