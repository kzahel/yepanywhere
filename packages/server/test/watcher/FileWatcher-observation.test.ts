import { EventEmitter } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        error: error.message,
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
      error: error.message,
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
        error: "Directory watcher closed unexpectedly",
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
        error: error.message,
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
