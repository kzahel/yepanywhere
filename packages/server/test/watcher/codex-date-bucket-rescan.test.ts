import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { codexSessionWatcherSpec } from "../../src/sessions/codex-thread-index.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import { FileWatcher } from "../../src/watcher/FileWatcher.js";
import * as sharedDirectoryWatcher from "../../src/watcher/SharedDirectoryWatcher.js";
import { isCodexDateBucket } from "../../src/watcher/codex-date-bucket-rescan.js";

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

  async function harness() {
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
    const fileWatcher = new FileWatcher({
      ...codexSessionWatcherSpec(dir, 5_000),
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
          wallClock.mockReturnValue(day + ms);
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

  it("repairs cold buckets in bounded slices even with healthy hints", async () => {
    const h = await harness();
    const paths = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        h.file("2025", "11", `0${i + 1}`, "rollout-old.jsonl"),
      ),
    );
    const removedMonth = await h.file("2025", "12", "01", "rollout-gone.jsonl");
    await h.start();
    const created = await h.file("2025", "11", "12", "rollout-import.jsonl");
    await rm(dirname(dirname(removedMonth)), { recursive: true });
    await rm(paths[0]!);
    for (const path of paths.slice(1))
      await writeFile(path, '{"changed":true}\n');

    h.hintState.paths = [];
    expect(await h.tick(5_000)).toBeNull();
    const batches: number[] = [];
    for (let tick = 10_000; tick <= 200_000; tick += 5_000) {
      const before = h.events.length;
      const metrics = await h.tick(tick);
      if (h.events.length === before) continue;
      expect(metrics).toMatchObject({ scanMode: "codex-backup" });
      expect(metrics!.dateBucketsVisited).toBeLessThanOrEqual(4);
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
    for (let tick = 205_000; tick <= 400_000 && !h.events.length; tick += 5_000)
      await h.tick(tick);
    expect(h.events).toEqual([
      expect.objectContaining({ path: paths[1], changeType: "modify" }),
    ]);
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

  it("backs off after a 300 ms scan and recovers after a cheap pass", async () => {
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
    expect(await h.tick(15_000)).toMatchObject({
      scopeRescanNextMs: 5_000,
      scopeRescanBackoffReason: "recovered",
    });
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
