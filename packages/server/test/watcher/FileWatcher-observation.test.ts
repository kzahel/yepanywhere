import { EventEmitter } from "node:events";
import { appendFileSync, type FSWatcher, statSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileWatcher,
  type FileWatcherOptions,
} from "../../src/watcher/FileWatcher.js";
import { EventBus, type FileChangeEvent } from "../../src/watcher/EventBus.js";
import * as sharedDirectoryWatcher from "../../src/watcher/SharedDirectoryWatcher.js";

const native = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock("node:fs", async () => ({
  ...(await vi.importActual<typeof import("node:fs")>("node:fs")),
  watch: native.watch,
}));

describe("FileWatcher observation diagnostics", () => {
  it("ceases reporting observation after a lease error or close", async () => {
    const directory = await mkdtemp(join(tmpdir(), "watch-observation-"));
    class ObservationLease extends EventEmitter {
      close() {
        this.emit("close");
      }

      ref() {
        return this;
      }

      unref() {
        return this;
      }
    }
    const lease = new ObservationLease();
    vi.spyOn(sharedDirectoryWatcher, "watchSharedDirectory").mockReturnValue(
      lease,
    );
    const logError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const watcher = new FileWatcher({
      watchDir: directory,
      provider: "claude",
      eventBus: new EventBus(),
    });
    try {
      watcher.start();
      expect(watcher.getObservationDiagnostics()).toMatchObject({
        watching: true,
        baselineState: "scheduled",
        error: null,
      });
      await watcher.waitForInitialBaseline();
      expect(watcher.getObservationDiagnostics()).toMatchObject({
        watching: true,
        baselineState: "complete",
      });
      const error = new Error("test observation failure");
      lease.emit("error", error);
      expect(watcher.getObservationDiagnostics()).toMatchObject({
        watching: false,
        error: "Error",
      });
      expect(logError).toHaveBeenCalledWith("[FileWatcher] Error:", error);
      lease.close();
      expect(watcher.isWatching).toBe(false);
    } finally {
      watcher.stop();
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

class NativeWatch extends EventEmitter {
  private closed = false;

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  ref() {
    return this;
  }

  unref() {
    return this;
  }
}

describe("FileWatcher recovery", () => {
  let directory: string;
  let watcher: FileWatcher | undefined;
  let events: FileChangeEvent[];
  let watches: NativeWatch[];

  function start(options?: Partial<FileWatcherOptions>) {
    const eventBus = new EventBus();
    eventBus.subscribe((event) => {
      if (event.type === "file-change") events.push(event);
    });
    watcher = new FileWatcher({
      watchDir: directory,
      provider: "claude",
      debounceMs: 10,
      eventBus,
      ...options,
    });
    watcher.start();
    return watcher;
  }

  function scanError(code: string) {
    return Object.assign(
      new Error(`${code}: scandir '${join(directory, "subagents")}'`),
      { code },
    );
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "watch-recovery-"));
    events = [];
    watches = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    native.watch.mockImplementation((_path, _options, listener) => {
      const watch = new NativeWatch();
      watch.on("change", listener);
      watches.push(watch);
      return watch;
    });
  });

  afterEach(async () => {
    watcher?.stop();
    watcher = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    native.watch.mockReset();
    await rm(directory, { recursive: true, force: true });
  });

  it("recovers an ENOENT scandir failure and emits gap changes and live events", async () => {
    const root = join(directory, "sessions");
    await mkdir(root);
    const updated = join(root, "updated.jsonl");
    const removed = join(root, "removed.jsonl");
    const created = join(root, "created.jsonl");
    const companion = join(directory, "companion.jsonl");
    await Promise.all(
      [updated, removed, companion].map((file) => writeFile(file, "{}\n")),
    );
    const instance = start({
      watchDir: root,
      watchFiles: ["updated.jsonl"],
      companionWatchDir: { dir: directory, files: ["companion.jsonl"] },
    });
    await instance.waitForInitialBaseline();
    const originalEpoch = instance.getObservationEpoch();
    expect(originalEpoch).not.toBeNull();
    const firstWatchCount = native.watch.mock.calls.length;
    const error = scanError("ENOENT");
    watches[0]!.emit("error", error);
    expect(instance.getObservationDiagnostics()).toMatchObject({
      watching: false,
      error: error.code,
      recovering: true,
    });
    expect(instance.getObservationEpoch()).toBeNull();
    await Promise.all([
      writeFile(created, "{}\n"),
      appendFile(updated, '{"updated":true}\n'),
      rm(removed),
      appendFile(companion, '{"companion":true}\n'),
    ]);
    await vi.advanceTimersByTimeAsync(249);
    expect(native.watch).toHaveBeenCalledTimes(firstWatchCount);
    expect(events).toEqual([]);

    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    native.watch.mockImplementationOnce(realFs.watch);
    await vi.advanceTimersByTimeAsync(1);
    await instance.waitForInitialBaseline();
    expect(native.watch).toHaveBeenCalledTimes(firstWatchCount * 2);
    expect(instance.getObservationDiagnostics()).toMatchObject({
      watching: true,
      error: null,
    });
    expect(instance.getObservationEpoch()).toBeGreaterThan(originalEpoch!);
    expect(events).toHaveLength(4);
    expect(events).toEqual(
      expect.arrayContaining(
        [
          [created, "create"],
          [updated, "modify"],
          [removed, "delete"],
          [companion, "modify"],
        ].map(([path, changeType]) =>
          expect.objectContaining({ path, changeType }),
        ),
      ),
    );

    await appendFile(created, '{"live":true}\n');
    await vi.waitFor(() => expect(events).toHaveLength(5));
    expect(events.at(-1)).toMatchObject({
      path: created,
      changeType: "modify",
    });
  });

  it("discards an interrupted baseline and covers the gap after an unexpected close", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const readdir = vi.spyOn(realFs.promises, "readdir");
    const { promise: scanStarted, resolve: notifyScanStarted } =
      Promise.withResolvers<void>();
    const { promise: finishScan, resolve: releaseScan } =
      Promise.withResolvers<void>();
    readdir.mockImplementationOnce(async () => {
      notifyScanStarted();
      await finishScan;
      return [];
    });

    try {
      const instance = start();
      const abandonedBaseline = instance.waitForInitialBaseline();
      await scanStarted;
      watches[0]!.close();
      expect(instance.getObservationDiagnostics()).toMatchObject({
        watching: false,
        error: "WATCH_CLOSED",
        recovering: true,
      });
      const created = join(directory, "early.jsonl");
      await writeFile(created, "{}\n");

      await vi.advanceTimersByTimeAsync(250);
      expect(native.watch).toHaveBeenCalledTimes(2);
      expect(readdir).toHaveBeenCalledOnce();
      expect(instance.getObservationEpoch()).toBeNull();
      releaseScan();

      expect(await abandonedBaseline).toBeNull();
      await instance.waitForInitialBaseline();
      expect(instance.getObservationEpoch()).not.toBeNull();
      expect(events).toEqual([
        expect.objectContaining({ path: created, changeType: "create" }),
      ]);
    } finally {
      releaseScan();
    }
  });

  it.each(["EMFILE", "ENFILE", "ENOSPC", "ENOMEM", "EACCES", "EPERM"])(
    "opens a circuit on %s without scheduling a retry",
    async (code) => {
      const instance = start();
      await instance.waitForInitialBaseline();
      const error = scanError(code);
      watches[0]!.emit("error", error);
      expect(instance.getObservationDiagnostics()).toMatchObject({
        watching: false,
        error: error.code,
        circuitOpen: true,
      });
      expect(instance.getObservationEpoch()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      instance.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(native.watch).toHaveBeenCalledOnce();
    },
  );

  it("cancels the pending recovery on stop", async () => {
    const instance = start();
    watches[0]!.emit("error", scanError("ENOENT"));
    expect(vi.getTimerCount()).toBe(1);
    instance.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(native.watch).toHaveBeenCalledOnce();
    expect(instance.getObservationEpoch()).toBeNull();
  });

  it("backs off across failed attachments and short-lived watches and caps retries", async () => {
    const instance = start();
    const error = scanError("ENOENT");
    watches[0]!.emit("error", error);
    native.watch.mockImplementationOnce(() => {
      throw error;
    });

    for (const [index, delay] of [250, 500, 1000, 2000, 4000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(native.watch).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(native.watch).toHaveBeenCalledTimes(index + 2);
      if (index > 0) watches.at(-1)!.close();
    }

    expect(instance.getObservationDiagnostics()).toMatchObject({
      watching: false,
      circuitOpen: true,
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(native.watch).toHaveBeenCalledTimes(6);
  });

  it("resets backoff after an attachment stays healthy", async () => {
    const instance = start();
    watches[0]!.close();
    await vi.advanceTimersByTimeAsync(250);
    await instance.waitForInitialBaseline();
    await vi.advanceTimersByTimeAsync(30_000);
    watches[1]!.close();
    await vi.advanceTimersByTimeAsync(250);
    await instance.waitForInitialBaseline();
    expect(native.watch).toHaveBeenCalledTimes(3);
    expect(instance.getObservationEpoch()).not.toBeNull();
  });
});

describe("FileWatcher publication freshness", () => {
  let directory: string;
  let file: string;
  let watcher: FileWatcher;
  let observed: NativeWatch;
  let published: { at: number; size: number | undefined }[];
  const line = '{"type":"assistant"}\n';

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "watch-freshness-"));
    file = join(directory, "session.jsonl");
    await writeFile(file, line);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    native.watch.mockImplementation((path, _options, listener) => {
      const watch = new NativeWatch();
      watch.on("change", listener);
      if (path.endsWith(basename(directory))) observed = watch;
      return watch;
    });
    published = [];
    const eventBus = new EventBus();
    eventBus.subscribe((event) => {
      if (event.type === "file-change")
        published.push({ at: performance.now(), size: event.size });
    });
    // Production cadence: no maximum wait is passed, as no owner passes one.
    watcher = new FileWatcher({
      watchDir: directory,
      provider: "claude",
      debounceMs: 200,
      eventBus,
    });
    watcher.start();
    await watcher.waitForInitialBaseline();
  });

  afterEach(async () => {
    watcher.stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    native.watch.mockReset();
    await rm(directory, { recursive: true, force: true });
  });

  const write = () => {
    appendFileSync(file, line);
    observed.emit("change", "change", "session.jsonl");
  };

  it("publishes the first append to a known transcript after one debounce", async () => {
    const at = performance.now();
    write();
    await vi.advanceTimersByTimeAsync(199);
    expect(published).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(published).toEqual([{ at: at + 200, size: statSync(file).size }]);
    expect(watcher.getLastRescanMetrics()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("publishes a path that never pauses, and its last write", async () => {
    const start = performance.now();
    for (let index = 0; index < 60; index++) {
      if (index) await vi.advanceTimersByTimeAsync(100);
      write();
    }
    const during = published.length;
    // Coalesced to about one a second, not one a write.
    expect(during).toBeGreaterThanOrEqual(5);
    expect(during).toBeLessThanOrEqual(6);
    let previous = start;
    for (const { at } of published) {
      expect(at - previous).toBeLessThanOrEqual(1_100);
      previous = at;
    }

    await vi.advanceTimersByTimeAsync(200);
    expect(published).toHaveLength(during + 1);
    expect(published.at(-1)!.size).toBe(statSync(file).size);
    // A quiet path owns no timer.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finds a write lost when another macOS watch rebuilt the shared stream", async () => {
    vi.stubGlobal(
      "process",
      Object.create(process, {
        platform: { value: "darwin" },
      }),
    );
    const other = await mkdtemp(join(tmpdir(), "watch-sibling-"));
    let sibling: FSWatcher | undefined;
    const attach = () => {
      sibling = sharedDirectoryWatcher.watchSharedDirectory(
        other,
        { recursive: true },
        () => {},
      );
    };
    try {
      for (const rebuild of [attach, () => sibling!.close()]) {
        published = [];
        // The native event for this write never arrives.
        await appendFile(file, line);
        rebuild();
        await vi.advanceTimersByTimeAsync(400);
        await vi.waitFor(() => expect(published).toHaveLength(1));
        expect(published[0]!.size).toBe(statSync(file).size);
      }
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("rescans during unnamed events that never pause", async () => {
    await appendFile(file, line);
    // The storm outlasts the wait, so only its deadline can start the rescan.
    // Each step yields a real turn for the walk's filesystem calls.
    for (let step = 0; step < 2_000 && published.length === 0; step++) {
      observed.emit("change", "rename", null);
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(published).toHaveLength(1);
    expect(published[0]!.size).toBe(statSync(file).size);
  });
});
