import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkDevDependencyDrift,
  checkDevDependencyDriftAsync,
  dependencyManifestPaths,
  installedLock,
  rootLock,
  shouldSkipDevReloadPreflightAsync,
  skipDevReloadPreflightEnv,
} from "../../../../scripts/dev-reload-dependencies.mjs";
import { checkDevDependencies } from "../../src/dev-reload-dependencies.js";
import { DevDependencyBaseline } from "../../src/watcher/DevDependencyWatcher.js";
import {
  EventBus,
  type SourceChangeEvent,
} from "../../src/watcher/EventBus.js";
import { SourceTreeBaseline } from "../../src/watcher/SourceTreeBaseline.js";
import { SourceWatcher } from "../../src/watcher/SourceWatcher.js";

class SilentWatch extends EventEmitter {
  constructor(readonly directory: string) {
    super();
  }
  close() {
    watches.delete(this);
    // Like the shared macOS stream, closing one watch leaves the rest a gap.
    for (const sibling of watches) sibling.emit("observation-gap");
  }
}

const DEBOUNCE_MS = 100;
const SETTLED_MS = 30_000;
const watches = new Set<SilentWatch>();
const heldResolutions = new Map<string, Promise<void>>();
const { adopt } = SourceTreeBaseline.prototype;
const { takeChanges } = DevDependencyBaseline.prototype;
const scans = vi.spyOn(SourceTreeBaseline.prototype, "scan");
const adoptions = vi.spyOn(SourceTreeBaseline.prototype, "adopt");
const dependencyReads = vi.spyOn(
  DevDependencyBaseline.prototype,
  "takeChanges",
);
const reads = [scans, adoptions, dependencyReads];
let root: string;
let sourceDir: string;
let watcher: SourceWatcher;
let events: SourceChangeEvent[];
let coverage: { recheck?: () => void } | undefined;

vi.mock("../../src/watcher/SharedDirectoryWatcher.js", () => ({
  resolveSharedDirectory: async (directory: string) => {
    await heldResolutions.get(directory);
    return { path: directory, identity: directory };
  },
  watchSharedDirectory: (
    directory: string,
    _options: object,
    listener: (event: string, name: string | null) => void,
  ) => {
    const watch = new SilentWatch(directory).on("change", listener);
    watches.add(watch);
    return watch;
  },
}));

vi.mock("../../src/dev-reload-dependencies.js", () => ({
  getDevReloadSourceRoot: () => root,
  checkDevDependencies: vi.fn(async (signal) => {
    const skipped = await shouldSkipDevReloadPreflightAsync(root, signal);
    return {
      skipped,
      drift: skipped
        ? undefined
        : await checkDevDependencyDriftAsync(root, signal),
    };
  }),
  coverDevDependencyDrift: (recheck?: () => void) => {
    const covering = { recheck };
    coverage = covering;
    return () => {
      if (coverage === covering) coverage = undefined;
    };
  },
  getDevManualRestartDescriptorPath: () => undefined,
  readDevManualRestartStatus: async () => ({ files: ["scripts/*"] }),
}));

function write(path: string, contents: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}

const lock = (serverDependencies = "{}") =>
  `importers:
  .: {}
  packages/client: {}
  packages/shared: {}
  packages/server: ${serverDependencies}
`;
const staleLock = lock(
  "{ dependencies: { hono: { specifier: ^4.0.0, version: 4.0.0 } } }",
);

/** Advances the fake clock without outrunning the real file reads. */
async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += DEBOUNCE_MS) {
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await finishReads();
  }
}

async function settle() {
  const startedAt = performance.now();
  while (vi.getTimerCount() > 0 && performance.now() - startedAt < SETTLED_MS) {
    await vi.advanceTimersToNextTimerAsync();
    await finishReads();
  }
  expect(performance.now() - startedAt).toBeLessThanOrEqual(SETTLED_MS);
}

async function finishReads() {
  const started = () =>
    reads.flatMap((read) => read.mock.results.map(({ value }) => value));
  let finished = -1;
  while (finished !== started().length) {
    finished = started().length;
    await Promise.all(started());
    // Let the watcher act on what it read.
    await vi.advanceTimersByTimeAsync(0);
  }
}

function watchOf(directory: string) {
  const watch = [...watches].find((entry) => entry.directory === directory);
  if (!watch) throw new Error(`No watch on ${directory}`);
  return watch;
}

beforeEach(() => {
  vi.stubEnv(skipDevReloadPreflightEnv, undefined);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
  for (const read of reads) read.mockClear();
  vi.mocked(checkDevDependencies).mockClear();
  watches.clear();
  root = mkdtempSync(join(tmpdir(), "ya-source-watcher-"));
  sourceDir = join(root, "packages/server/src");
  write("packages/server/src/index.ts", "export {};");
  write("packages/server/src/nested/view.tsx", "export {};");
  write(rootLock, lock());
  write(installedLock, lock());
  for (const path of dependencyManifestPaths) write(path, "{}");
  events = [];
  const eventBus = new EventBus();
  eventBus.subscribe((event) => {
    if (event.type === "source-change") events.push(event);
  });
  watcher = new SourceWatcher({
    eventBus,
    debounceMs: DEBOUNCE_MS,
    sourceDir,
  });
});

afterEach(() => {
  watcher.stop();
  heldResolutions.clear();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const drift = (kind: string) => ({
  dependencyDrift: { issues: [{ kind }] },
});

it("drops the dependency baseline result when stopped during an async drift check", async () => {
  const controller = new AbortController();
  const baseline = new DevDependencyBaseline(root, controller.signal);
  write(".env", `${skipDevReloadPreflightEnv}=1`);
  write(rootLock, staleLock);
  const check = vi
    .mocked(checkDevDependencies)
    .mockImplementationOnce(async () => {
      controller.abort();
      return { skipped: true, drift: checkDevDependencyDrift(root) };
    });
  expect(await baseline.takeChanges()).toEqual([]);
  expect(baseline.currentDrift).toBeUndefined();
  expect(check).toHaveBeenCalledWith(controller.signal);
  check.mockClear();
  expect(await baseline.takeChanges()).toEqual([]);
  expect(check).not.toHaveBeenCalled();
});

describe.each([
  {
    name: "a modified source file",
    change: () => write("packages/server/src/nested/view.tsx", "changed"),
    expected: { files: [join("nested", "view.tsx")] },
  },
  {
    name: "a source file in a new directory",
    change: () => write("packages/server/src/distinct/new.ts", "export {};"),
    expected: { files: [join("distinct", "new.ts")] },
  },
  {
    name: "a deleted source file",
    change: () => rmSync(join(sourceDir, "index.ts")),
    expected: { files: ["index.ts"] },
  },
  {
    name: "a lockfile change",
    change: () => write(rootLock, staleLock),
    expected: { files: [rootLock], ...drift("importer") },
  },
  {
    name: "a manifest change",
    change: () =>
      write("packages/server/package.json", '{"dependencies":{"hono":"4"}}'),
    expected: {
      files: ["packages/server/package.json"],
      ...drift("manifest-specifiers"),
    },
  },
  {
    name: "a preflight override in .env",
    change: () => write(".env", `${skipDevReloadPreflightEnv}=1`),
    expected: { files: [".env"], dependencyDrift: null },
  },
])("when no watch reports $name", ({ change, expected }) => {
  it("notices it if made before the watches start", async () => {
    await watcher.start();
    change();
    await settle();
    expect(events).toMatchObject([expected]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["source", () => sourceDir],
    ["dependency", () => root],
  ])("notices it promptly after a gap on the %s watch", async (_name, path) => {
    await watcher.start();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    // The manual restart watch also covers the root, but was attached first.
    const watch = [...watches].findLast(
      ({ directory }) => directory === path(),
    );
    change();
    watch?.emit("observation-gap");
    await advance(2 * DEBOUNCE_MS);
    expect(events).toMatchObject([expected]);
    await settle();
    expect(events).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("emits nothing when rescans find only irrelevant changes", async () => {
  await watcher.start();
  write(rootLock, lock());
  write(".env", "UNRELATED=1");
  write("packages/server/src/notes.md", "notes");
  write("packages/server/src/dist/built.ts", "export {};");
  write("packages/server/src/node_modules/dep/index.ts", "export {};");
  await settle();
  watchOf(sourceDir).emit("observation-gap");
  await settle();
  expect(scans.mock.calls.length).toBeGreaterThan(5);
  expect(events).toEqual([]);
});

it("does not repeat a reported change in later rescans", async () => {
  await watcher.start();
  await settle();
  write("packages/server/src/index.ts", "changed");
  watchOf(sourceDir).emit("change", "change", "index.ts");
  write(rootLock, staleLock);
  for (const watch of watches)
    if (watch.directory === root) watch.emit("change", "change", rootLock);
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([
    { files: ["index.ts", rootLock], ...drift("importer") },
  ]);
  watchOf(sourceDir).emit("observation-gap");
  await settle();
  expect(events).toHaveLength(1);
});

it("ignores spurious native change events for unmodified source files while still reporting real edits once", async () => {
  await watcher.start();
  await settle();

  watchOf(sourceDir).emit("change", "change", "index.ts");
  watchOf(sourceDir).emit("change", "change", join("nested", "view.tsx"));
  watchOf(sourceDir).emit("change", "change", "nested/view.tsx");
  watchOf(sourceDir).emit("change", "rename", "nonexistent.ts");
  await advance(DEBOUNCE_MS);
  expect(events).toEqual([]);

  write("packages/server/src/index.ts", "export const changed = 1;");
  watchOf(sourceDir).emit("change", "change", "index.ts");
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([{ files: ["index.ts"] }]);

  watchOf(sourceDir).emit("observation-gap");
  await settle();
  expect(events).toHaveLength(1);
});

it("reports native source file creations and deletions once without repeating on rescan", async () => {
  await watcher.start();
  await settle();

  const created = join("nested", "created.ts");
  write("packages/server/src/nested/created.ts", "export const created = 1;");
  watchOf(sourceDir).emit("change", "rename", created);
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([{ files: [created] }]);

  rmSync(join(sourceDir, created));
  watchOf(sourceDir).emit("change", "rename", created);
  await advance(DEBOUNCE_MS);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ files: [created] });

  // A follow-up event for the already-deleted file and a gap rescan stay silent.
  watchOf(sourceDir).emit("change", "rename", created);
  await advance(DEBOUNCE_MS);
  watchOf(sourceDir).emit("observation-gap");
  await settle();
  expect(events).toHaveLength(2);
});

it("preserves a scan-verified source file when a native event arrives in the same debounce window", async () => {
  await watcher.start();
  await settle();

  write("packages/server/src/index.ts", "export const changed = 1;");
  watchOf(sourceDir).emit("observation-gap");
  await advance(DEBOUNCE_MS);
  expect(events).toEqual([]);

  watchOf(sourceDir).emit("change", "change", "index.ts");
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([{ files: ["index.ts"] }]);

  await settle();
  expect(events).toHaveLength(1);
});

it("ignores spurious native events on unmodified dependency inputs while preserving real and scan-verified changes", async () => {
  await watcher.start();
  await settle();

  const notifyDir = (directory: string, file: string | null) => {
    for (const watch of watches) {
      if (watch.directory === directory) watch.emit("change", "change", file);
    }
  };

  notifyDir(root, "package.json");
  notifyDir(root, rootLock);
  notifyDir(join(root, "packages/server"), "package.json");
  notifyDir(root, null);
  await advance(DEBOUNCE_MS);
  expect(events).toEqual([]);

  write("packages/server/package.json", '{"dependencies":{"hono":"4"}}');
  notifyDir(join(root, "packages/server"), "package.json");
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([
    {
      files: ["packages/server/package.json"],
      ...drift("manifest-specifiers"),
    },
  ]);

  // A scan-verified dependency change survives a same-window native event.
  write(rootLock, staleLock);
  const dependencyRootWatch = [...watches].findLast(
    ({ directory }) => directory === root,
  );
  dependencyRootWatch?.emit("observation-gap");
  await advance(DEBOUNCE_MS);
  expect(events).toHaveLength(1);

  notifyDir(root, rootLock);
  await advance(DEBOUNCE_MS);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    files: [rootLock],
    dependencyDrift: {
      issues: [{ kind: "importer" }, { kind: "manifest-specifiers" }],
    },
  });

  await settle();
  expect(events).toHaveLength(2);
});

it("batches native dependency notices and publishes the async baseline drift", async () => {
  await watcher.start();
  await settle();
  const notifyRoot = (file: string) => {
    for (const watch of watches)
      if (watch.directory === root) watch.emit("change", "change", file);
  };
  const check = vi.mocked(checkDevDependencies);

  write(".env", "UNRELATED=1");
  notifyRoot(".env");
  await advance(DEBOUNCE_MS);
  expect(events).toEqual([]);

  check.mockClear();
  write(rootLock, staleLock);
  notifyRoot(".env");
  notifyRoot(rootLock);
  await advance(DEBOUNCE_MS);
  expect(events).toMatchObject([{ files: [rootLock], ...drift("importer") }]);
  expect(check).toHaveBeenCalledTimes(1);

  check.mockClear();
  write(".env", `${skipDevReloadPreflightEnv}=1`);
  notifyRoot(".env");
  await advance(DEBOUNCE_MS);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ files: [".env"], dependencyDrift: null });
  expect(check).toHaveBeenCalledTimes(1);
});

describe("dependency coverage", () => {
  // The manual restart notice also watches the root.
  const emitAt = (directory: string, ...event: [string, ...unknown[]]) => {
    for (const watch of [...watches])
      if (watch.directory === join(root, directory)) watch.emit(...event);
  };
  const fail = (directory: string, code: string) =>
    emitAt(
      directory,
      "error",
      Object.assign(new Error("watch failed"), { code }),
    );
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("ends when the root watch fails, even if the root is only missing", async () => {
    await watcher.start();
    expect(coverage).toBeDefined();
    fail(".", "ENOENT");
    expect(coverage).toBeUndefined();
    watcher.stop();
    await watcher.start();
    expect(coverage).toBeDefined();
    watcher.stop();
    expect(coverage).toBeUndefined();
  });

  it("survives a missing child whose parent watch can restore it", async () => {
    await watcher.start();
    rmSync(join(root, "packages/client"), { recursive: true });
    fail("packages/client", "ENOENT");
    expect(coverage).toBeDefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns as a new coverage once a failed child is watched again", async () => {
    await watcher.start();
    const before = coverage;
    fail("packages/client", "EMFILE");
    fail("packages/server", "ENOSPC");
    expect(coverage).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    const reappear = async (name: string) => {
      emitAt("packages", "change", "rename", name);
      await vi.advanceTimersByTimeAsync(0);
    };
    await reappear("client");
    expect(coverage).toBeUndefined();
    await reappear("server");
    // Only a check that starts from here on may be trusted again.
    expect(coverage).toBeDefined();
    expect(coverage).not.toBe(before);
    const check = vi.mocked(checkDevDependencies).mockClear();
    await advance(DEBOUNCE_MS);
    expect(check).toHaveBeenCalled();
  });

  it("is withheld while a replaced directory attaches, then compares it", async () => {
    await watcher.start();
    await settle();
    const client = join(root, "packages/client");
    const resolution = Promise.withResolvers<void>();
    heldResolutions.set(client, resolution.promise);
    emitAt("packages", "change", "rename", "client");
    expect(coverage).toBeUndefined();
    await advance(10 * DEBOUNCE_MS);
    // No watch exists yet to report this write.
    write("packages/client/package.json", '{"dependencies":{"a":"1"}}');
    resolution.resolve();
    await advance(DEBOUNCE_MS);
    expect(coverage).toBeDefined();
    expect(events).toMatchObject([
      {
        files: ["packages/client/package.json"],
        ...drift("manifest-specifiers"),
      },
    ]);
  });

  it("attaches one watch when a directory is replaced again meanwhile", async () => {
    await watcher.start();
    const client = join(root, "packages/client");
    const slow = Promise.withResolvers<void>();
    heldResolutions.set(client, slow.promise);
    emitAt("packages", "change", "rename", "client");
    heldResolutions.delete(client);
    emitAt("packages", "change", "rename", "client");
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...watches].filter((w) => w.directory === client)).toHaveLength(1);
    expect(coverage).toBeDefined();
  });

  it("attaches nothing after a stop during an attachment", async () => {
    const resolution = Promise.withResolvers<void>();
    heldResolutions.set(join(root, "packages"), resolution.promise);
    const started = watcher.start();
    await vi.waitFor(() =>
      expect([...watches].some((w) => w.directory === root)).toBe(true),
    );
    watcher.stop();
    resolution.resolve();
    await started;
    expect(watches.size).toBe(0);
    expect(coverage).toBeUndefined();
  });

  it("restarts at an observation gap", async () => {
    await watcher.start();
    const before = coverage;
    emitAt(".", "observation-gap");
    expect(coverage).toBeDefined();
    expect(coverage).not.toBe(before);
  });

  it("announces a Windows install that only a status read can notice", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await watcher.start();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    await settle();
    write(installedLock, staleLock);
    await advance(10 * DEBOUNCE_MS);
    expect(events).toEqual([]);
    const check = vi.mocked(checkDevDependencies).mockClear();
    // Frequent reads must not postpone the check they ask for.
    for (let read = 0; read < 4; read++) {
      coverage?.recheck?.();
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS / 4);
    }
    await finishReads();
    await vi.waitFor(() =>
      expect(events).toMatchObject([
        { dependencyDrift: { issues: expect.any(Array) } },
      ]),
    );
    expect(check).toHaveBeenCalledTimes(1);
  });
});

it("resolves a concurrent second start only once the watches are attached", async () => {
  const first = watcher.start();
  const second = watcher.start();
  expect(watcher.isWatching).toBe(false);
  await second;
  expect(watcher.isWatching).toBe(true);
  expect(watchOf(sourceDir)).toBeDefined();
  await first;
  expect(scans).toHaveBeenCalledTimes(1);
});

describe("stop", () => {
  async function expectSilence() {
    expect(watches.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const scanned = scans.mock.calls.length;
    await finishReads();
    await settle();
    expect(scans).toHaveBeenCalledTimes(scanned);
    expect(vi.getTimerCount()).toBe(0);
    expect(events).toEqual([]);
  }

  it("ignores the gaps that closing its settled watches reports", async () => {
    await watcher.start();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(watches.size).toBeGreaterThan(2);
    write("packages/server/src/index.ts", "changed");
    write(rootLock, staleLock);
    watcher.stop();
    await expectSilence();
  });

  it("drops a pending notice and rescan", async () => {
    await watcher.start();
    write("packages/server/src/index.ts", "changed");
    watchOf(sourceDir).emit("change", "change", "index.ts");
    expect(vi.getTimerCount()).toBeGreaterThan(1);
    watcher.stop();
    await expectSilence();
  });

  const stopDuringSourceRead = () =>
    adoptions.mockImplementationOnce(function (this: SourceTreeBaseline, file) {
      const read = adopt.call(this, file);
      watcher.stop();
      return read;
    });

  it("abandons a scan that is reading a source file", async () => {
    await watcher.start();
    write("packages/server/src/index.ts", "changed");
    stopDuringSourceRead();
    await advance(DEBOUNCE_MS);
    await expectSilence();
  });

  /** Runs after the read resolves to a change and before the scan sees it. */
  const onceSourceReadResolves = (action: () => void) => {
    const differed = vi.fn();
    adoptions.mockImplementationOnce(function (this: SourceTreeBaseline, file) {
      const read = adopt.call(this, file);
      void read.then((result) => {
        differed(result);
        action();
      });
      return read;
    });
    return differed;
  };

  it("drops a change that a scan has read but not yet reported", async () => {
    await watcher.start();
    write("packages/server/src/index.ts", "changed");
    const differed = onceSourceReadResolves(() => watcher.stop());
    await advance(DEBOUNCE_MS);
    expect(differed).toHaveBeenCalledWith(true);
    await expectSilence();
  });

  it("keeps such a change out of a watcher that restarts at once", async () => {
    await watcher.start();
    write("packages/server/src/index.ts", "changed");
    let restarted: Promise<void> | undefined;
    const differed = onceSourceReadResolves(() => {
      watcher.stop();
      restarted = watcher.start();
    });
    await advance(DEBOUNCE_MS);
    expect(differed).toHaveBeenCalledWith(true);
    await restarted;
    expect(watcher.isWatching).toBe(true);
    await settle();
    expect(events).toEqual([]);
  });

  it("starts no further reads once a scan is abandoned", async () => {
    write("packages/server/src/nested/deep/last.ts", "export {};");
    await watcher.start();
    const dependencyReadCount = dependencyReads.mock.calls.length;
    adoptions.mockClear();
    stopDuringSourceRead();
    await advance(DEBOUNCE_MS);
    expect(adoptions).toHaveBeenCalledTimes(1);
    expect(dependencyReads).toHaveBeenCalledTimes(dependencyReadCount);
    await expectSilence();
  });

  it("abandons a scan that is reading dependency inputs", async () => {
    await watcher.start();
    write(rootLock, staleLock);
    dependencyReads.mockImplementationOnce(function (
      this: DevDependencyBaseline,
    ) {
      const read = takeChanges.call(this);
      watcher.stop();
      return read;
    });
    await advance(DEBOUNCE_MS);
    await expectSilence();
  });

  it("drops a notice that is still being prepared", async () => {
    await watcher.start();
    await settle();
    write("packages/server/src/index.ts", "changed");
    watchOf(sourceDir).emit("change", "change", "index.ts");
    stopDuringSourceRead();
    await advance(DEBOUNCE_MS);
    await expectSilence();
  });

  it("attaches nothing when its first baseline is still being read", async () => {
    const started = watcher.start();
    watcher.stop();
    await started;
    await expectSilence();
  });
});
