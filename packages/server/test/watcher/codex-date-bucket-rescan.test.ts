import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, sep, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { codexSessionWatcherSpec } from "../../src/sessions/codex-thread-index.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import { FileWatcher } from "../../src/watcher/FileWatcher.js";
import * as sharedDirectoryWatcher from "../../src/watcher/SharedDirectoryWatcher.js";
import {
  CodexDateBucketRescan,
  isCodexDateBucket,
} from "../../src/watcher/codex-date-bucket-rescan.js";

interface WatcherAccess {
  rescanAndEmit(reason: "fallback"): Promise<void>;
  runPeriodicCheck(): Promise<void>;
}

class SilentWatch extends EventEmitter {
  close() {}
}

describe("Codex periodic date-bucket reconciliation", () => {
  let watcher: FileWatcher | undefined;
  let root: string | undefined;

  async function harness({ trailingSeparator = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "codex-date-rescan-"));
    root = dir;
    const day = new Date(2027, 0, 1, 0, 30).getTime();
    const wallClock = vi.spyOn(Date, "now").mockReturnValue(day);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.spyOn(sharedDirectoryWatcher, "watchSharedDirectory").mockReturnValue(
      new SilentWatch() as unknown as ReturnType<
        typeof sharedDirectoryWatcher.watchSharedDirectory
      >,
    );
    const eventBus = new EventBus();
    const events: FileChangeEvent[] = [];
    eventBus.subscribe((event) => {
      if (event.type === "file-change") events.push(event);
    });
    const hintState = {
      paths: null as readonly string[] | null,
      backoffMs: 0,
    };
    const watchDir = trailingSeparator ? `${dir}${sep}` : dir;
    const fileWatcher = new FileWatcher({
      ...codexSessionWatcherSpec(watchDir, 5_000),
      eventBus,
      periodicRescanHints: () => ({
        changedPaths: async () => hintState.paths,
        readBackoffMs: () => hintState.backoffMs,
      }),
    });
    watcher = fileWatcher;
    const access = fileWatcher as unknown as WatcherAccess;
    return {
      watcher: fileWatcher,
      events,
      hintState,
      watchDir,
      setDate: (date: Date) => wallClock.mockReturnValue(date.getTime()),
      async file(...segments: string[]) {
        const path = join(dir, ...segments);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "{}\n");
        return path;
      },
      async start() {
        fileWatcher.start();
        expect(fileWatcher.getObservationEpoch()).toBeNull();
        return fileWatcher.waitForInitialBaseline();
      },
      async tick(ms: number) {
        clock.mockReturnValue(ms);
        await access.runPeriodicCheck();
        return fileWatcher.getLastRescanMetrics();
      },
      forceFull: () => access.rescanAndEmit("fallback"),
      elapseDuringNextScan(ms: number) {
        const readdir = fs.promises.readdir;
        vi.spyOn(fs.promises, "readdir").mockImplementationOnce((...args) => {
          wallClock.mockReturnValue(Date.now() + ms);
          return readdir(...args);
        });
      },
    };
  }

  afterEach(async () => {
    watcher?.stop();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    watcher = undefined;
    root = undefined;
  });

  it("checks recent days across New Year and root files, preserving unseen history", async () => {
    const h = await harness();
    const keep = await h.file("2027", "01", "01", "rollout-kept.jsonl");
    const removed = await h.file("2026", "12", "30", "rollout-deleted.jsonl");
    const cold = await h.file("2026", "01", "01", "rollout-cold.jsonl");
    const direct = await h.file("rollout-direct.jsonl");
    expect(await h.start()).toMatchObject({ filesIndexed: 4 });
    const epoch = h.watcher.getObservationEpoch();
    expect(epoch).toEqual(expect.any(Number));

    const created = await h.file("2026", "12", "31", "rollout-created.jsonl");
    await rm(dirname(removed), { recursive: true });
    await writeFile(keep, '{"changed":true}\n');
    await writeFile(direct, '{"changed":true}\n');
    await rm(cold);
    expect(await h.tick(5_000)).toMatchObject({
      scanMode: "codex-recent",
      dateBucketsVisited: 2,
      filesScanned: 3,
      knownFilesAfter: 4,
      deleteEvents: 1,
    });
    expect(h.events.map(({ path, changeType }) => [path, changeType])).toEqual(
      expect.arrayContaining([
        [keep, "modify"],
        [created, "create"],
        [direct, "modify"],
        [removed, "delete"],
      ]),
    );
    expect(h.events).toHaveLength(4);
    expect(h.watcher.getObservationEpoch()).toBe(epoch);

    h.events.length = 0;
    await h.forceFull();
    expect(h.events).toEqual([
      expect.objectContaining({ path: cold, changeType: "delete" }),
    ]);
    expect(h.watcher.getLastRescanMetrics()).toMatchObject({
      scanMode: "full",
    });
  });

  it("repairs newest cold buckets first and picks up mid-sweep imports on the next sweep", async () => {
    const h = await harness();
    const paths = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        h.file("2025", "11", `0${i + 1}`, "rollout-old.jsonl"),
      ),
    );
    const removedMonth = await h.file("2025", "12", "01", "rollout-gone.jsonl");
    await h.start();
    const created = await h.file("2025", "11", "12", "rollout-import.jsonl");
    h.hintState.paths = [];
    expect(await h.tick(5_000)).toBeNull();
    for (let tick = 10_000; tick <= 95_000; tick += 5_000) await h.tick(tick);
    expect(h.events).toEqual([]);

    // The current sweep has already discovered November and December.
    const importedLater = await h.file(
      "2025",
      "11",
      "13",
      "rollout-late.jsonl",
    );
    await rm(dirname(dirname(removedMonth)), { recursive: true });
    await rm(paths[0]!);
    for (const path of paths.slice(1))
      await writeFile(path, '{"changed":true}\n');

    const batches: number[] = [];
    for (let tick = 100_000; tick <= 200_000; tick += 5_000) {
      const before = h.events.length;
      const metrics = await h.tick(tick);
      if (h.events.length === before) continue;
      expect(metrics).toMatchObject({ scanMode: "codex-backup" });
      expect(metrics!.dateBucketsVisited).toBeLessThanOrEqual(4);
      if (batches.length === 0) {
        expect(h.events.map(({ path }) => path)).toContain(paths[8]);
        expect(h.events.map(({ path }) => path)).not.toContain(paths[0]);
      }
      batches.push(metrics!.filesScanned);
    }
    expect(batches).toEqual([3, 4, 2]);
    expect(h.events.map(({ path, changeType }) => [path, changeType])).toEqual(
      expect.arrayContaining([
        [removedMonth, "delete"],
        [paths[0], "delete"],
        [created, "create"],
        ...paths.slice(1).map((path) => [path, "modify"]),
      ]),
    );
    expect(h.events).toHaveLength(11);

    h.events.length = 0;
    await writeFile(paths[1]!, '{"changed":"again"}\n');
    for (
      let tick = 205_000;
      tick <= 445_000 && h.events.length < 2;
      tick += 5_000
    )
      await h.tick(tick);
    expect(h.events.map(({ path, changeType }) => [path, changeType])).toEqual([
      [importedLater, "create"],
      [paths[1], "modify"],
    ]);
  });

  it("shifts the recent window at local midnight and includes tomorrow's nested files", async () => {
    const h = await harness();
    h.setDate(new Date(2027, 0, 1, 23, 59, 55));
    const agingOut = await h.file("2026", "12", "30", "rollout-old.jsonl");
    await h.start();
    const tomorrow = await h.file(
      "2027",
      "01",
      "02",
      "nested",
      "rollout-next.jsonl",
    );
    const later = await h.file("2027", "01", "03", "rollout-later.jsonl");

    expect(await h.tick(5_000)).toMatchObject({
      createEvents: 1,
      deleteEvents: 0,
    });
    expect(h.events).toEqual([
      expect.objectContaining({ path: tomorrow, changeType: "create" }),
    ]);

    h.events.length = 0;
    h.setDate(new Date(2027, 0, 2, 0, 0, 5));
    await rm(agingOut);
    expect(await h.tick(10_000)).toMatchObject({
      createEvents: 1,
      deleteEvents: 0,
    });
    expect(h.events).toEqual([
      expect.objectContaining({ path: later, changeType: "create" }),
    ]);
  });

  it("discovers nested files in legacy directories through shallow backup passes", async () => {
    const h = await harness();
    const removed = await h.file(
      "imports",
      "previous",
      "rollout-deleted.jsonl",
    );
    await h.start();
    await rm(dirname(removed), { recursive: true });
    const created = await h.file(
      "imports",
      "new",
      "nested",
      "rollout-imported.jsonl",
    );
    expect(await h.tick(5_000)).toMatchObject({
      filesScanned: 0,
      deleteEvents: 0,
    });
    for (
      let tick = 10_000;
      tick <= 180_000 && h.events.length < 2;
      tick += 5_000
    )
      await h.tick(tick);
    expect(h.events.map(({ path, changeType }) => [path, changeType])).toEqual(
      expect.arrayContaining([
        [removed, "delete"],
        [created, "create"],
      ]),
    );
    expect(h.events).toHaveLength(2);
  });

  it("retains known files when a selected bucket cannot be read", async () => {
    const h = await harness();
    const recent = await h.file("2027", "01", "01", "rollout-recent.jsonl");
    await h.start();
    const readdir = fs.promises.readdir;
    const read = vi
      .spyOn(fs.promises, "readdir")
      .mockImplementation((...args) => {
        if (args[0] === dirname(recent))
          return Promise.reject(
            Object.assign(new Error("locked"), { code: "EACCES" }),
          );
        return readdir(...args);
      });
    expect(await h.tick(5_000)).toMatchObject({
      deleteEvents: 0,
      directoryReadErrors: 1,
    });
    expect(h.events).toEqual([]);
    read.mockRestore();
    await rm(recent);
    await h.tick(10_000);
    expect(h.events).toEqual([
      expect.objectContaining({ path: recent, changeType: "delete" }),
    ]);
  });

  it("retains root and recent files when a root with a trailing separator is unreadable", async () => {
    const h = await harness({ trailingSeparator: true });
    const recent = await h.file("2027", "01", "01", "rollout-recent.jsonl");
    await h.file("rollout-direct.jsonl");
    await h.start();

    const read = vi
      .spyOn(fs.promises, "readdir")
      .mockImplementationOnce((dir) =>
        Promise.reject(
          Object.assign(new Error("locked"), { code: "EPERM", path: dir }),
        ),
      );
    expect(await h.tick(5_000)).toMatchObject({
      deleteEvents: 0,
      directoryReadErrors: 1,
      knownFilesAfter: 2,
    });
    expect(read).toHaveBeenCalledWith(h.watchDir, { withFileTypes: true });
    expect(h.events).toEqual([]);
    read.mockRestore();

    await rm(recent);
    await h.tick(10_000);
    expect(h.events).toEqual([
      expect.objectContaining({ path: recent, changeType: "delete" }),
    ]);
  });

  it("spaces recent and cold work while SQLite reads cool down", async () => {
    const h = await harness();
    await h.file("2027", "01", "01", "rollout-recent.jsonl");
    await h.start();
    const first = await h.tick(5_000);
    h.hintState.backoffMs = 30_000;
    for (let tick = 10_000; tick <= 30_000; tick += 5_000) {
      expect(await h.tick(tick)).toEqual(first);
    }
    expect(await h.tick(35_000)).toMatchObject({
      scanMode: "codex-recent",
      scopeRescanNextMs: 30_000,
      scopeRescanBackoffReason: "hint-backoff",
    });
    expect(await h.tick(60_000)).toMatchObject({
      scanMode: "codex-backup",
      scopeRescanNextMs: 60_000,
      scopeRescanBackoffReason: "hint-backoff",
    });
  });

  it("holds repeated 300 ms scans at a 10 second cadence and recovers on a cheap pass", async () => {
    const h = await harness();
    await h.file("2027", "01", "01", "rollout-recent.jsonl");
    await h.start();
    h.elapseDuringNextScan(300);
    const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const slow = await h.tick(5_000);
    expect(slow).toMatchObject({
      durationMs: 300,
      scopeRescanNextMs: 10_000,
      scopeRescanBackoffReason: "slow",
    });
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "file_watcher_rescan",
        scanMode: "codex-recent",
        scopeRescanBackoffReason: "slow",
      }),
      "FILE_WATCHER: slow rescan",
    );
    expect(await h.tick(10_000)).toEqual(slow);
    for (const tick of [15_000, 25_000, 35_000, 45_000, 55_000, 65_000]) {
      if (tick === 35_000 || tick === 65_000) {
        expect(await h.tick(tick - 5_000)).toMatchObject({
          scanMode: "codex-backup",
        });
      }
      h.elapseDuringNextScan(300);
      expect(await h.tick(tick)).toMatchObject({
        durationMs: 300,
        scopeRescanNextMs: 10_000,
        scopeRescanBackoffReason: "slow",
      });
    }
    expect(await h.tick(75_000)).toMatchObject({
      scopeRescanNextMs: 5_000,
      scopeRescanBackoffReason: "recovered",
    });
  });

  it("caps sustained expensive recent and cold passes separately", async () => {
    const h = await harness();
    await h.start();
    const warning = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    h.elapseDuringNextScan(60_000);
    expect(await h.tick(5_000)).toMatchObject({
      scanMode: "codex-recent",
      scopeRescanNextMs: 60_000,
      scopeRescanBackoffReason: "slow",
    });
    h.elapseDuringNextScan(60_000);
    expect(await h.tick(30_000)).toMatchObject({
      scanMode: "codex-backup",
      scopeRescanNextMs: 300_000,
      scopeRescanBackoffReason: "slow",
    });
    expect(warning).toHaveBeenCalledTimes(2);
  });

  it("reconciles Windows paths with mixed separators and protects an unreadable root", () => {
    const watchDir = "C:/Users/Codex/.codex/sessions/";
    const today = win32.join(watchDir, "2027", "01", "01");
    const nested = win32.join(today, "child", "rollout-nested.jsonl");
    const sibling = win32.join(today, "child-other", "rollout-sibling.jsonl");
    const cold = win32.join(
      watchDir,
      "2001",
      "11",
      "08",
      "rollout-older.jsonl",
    );
    const direct = win32.join(watchDir, "rollout-direct.jsonl");
    vi.spyOn(Date, "now").mockReturnValue(new Date(2027, 0, 1, 15).getTime());
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const backup = new CodexDateBucketRescan(watchDir, 5_000, 300_000, win32);
    backup.resetFiles([nested, sibling, cold, direct]);

    clock.mockReturnValue(5_000);
    const scope = backup.plan(true, 0)!;
    expect(scope.visitsDirectory(today.replaceAll("\\", "/"))).toBe(true);
    expect(scope.covers(nested)).toBe(true);
    expect(scope.covers(cold)).toBe(false);
    const known = [...backup.knownPaths(scope)];
    expect(known).toEqual(expect.arrayContaining([nested, sibling, direct]));
    expect(known).not.toContain(cold);

    scope.markUnreadable(`${today.replaceAll("\\", "/")}/child/`);
    expect(scope.isUnreadable(nested)).toBe(true);
    expect(scope.isUnreadable(sibling)).toBe(false);
    scope.markUnreadable(watchDir);
    expect(scope.isUnreadable(direct)).toBe(true);
    expect(scope.isUnreadable(sibling)).toBe(true);
  });

  it.each([
    ["POSIX", posix],
    ["Windows", win32],
  ] as const)("recognizes %s date directories", (_platform, path) => {
    expect(isCodexDateBucket(path.join("2026", "12", "31"), path.sep)).toBe(
      true,
    );
    expect(isCodexDateBucket(path.join("2026", "13", "31"), path.sep)).toBe(
      false,
    );
    expect(
      isCodexDateBucket(path.join("other", "2026", "12", "31"), path.sep),
    ).toBe(false);
  });
});
