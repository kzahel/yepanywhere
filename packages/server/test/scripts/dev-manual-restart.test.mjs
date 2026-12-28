import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDevManualRestartStatus } from "../../../../scripts/dev-manual-restart.mjs";
import { readDevRuntimeSource } from "../../../../scripts/dev-runtime-source.mjs";
import {
  captureProcessIdentity,
  createProviderHostSourceIdentity,
  providerHostIdentityMismatch,
  writeProviderHostDescriptor,
} from "../../../../scripts/provider-runtime-discovery.mjs";
import { createDevRoutes } from "../../src/routes/dev.js";
import {
  getDevManualRestartNotice,
  watchDevManualRestart,
} from "../../src/watcher/DevManualRestartWatcher.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { SourceWatcher } from "../../src/watcher/SourceWatcher.js";

let root;
let paths;
let identity;
let env;
let silentWatches;
const resolutions = [];
const inspectRuntime = vi.fn(readDevManualRestartStatus);

// A loaded host can take seconds to schedule watches and process probes.
vi.setConfig({ testTimeout: 60_000 });
const poll = (read) => expect.poll(read, { timeout: 15_000 });

vi.mock("../../src/dev-reload-dependencies.js", () => ({
  getDevReloadSourceRoot: () => root,
  readDevDependencyDrift: async () => undefined,
  coverDevDependencyDrift: () => () => {},
  checkDevDependencies: async () => ({ skipped: false, drift: undefined }),
  getDevManualRestartDescriptorPath: () => env.YEP_PROVIDER_RUNTIME_DESCRIPTOR,
  readDevManualRestartStatus: (signal) => inspectRuntime(root, env, signal),
}));

vi.mock("../../src/watcher/SharedDirectoryWatcher.js", async (original) => {
  const actual = await original();
  return {
    ...actual,
    resolveSharedDirectory: (directory) => {
      const resolution = actual.resolveSharedDirectory(directory);
      resolutions.push(resolution);
      return resolution;
    },
    watchSharedDirectory: (...args) => {
      if (!silentWatches) return actual.watchSharedDirectory(...args);
      // Like the shared macOS stream, closing one watch leaves the rest a gap.
      const watch = Object.assign(new EventEmitter(), {
        close() {
          silentWatches.delete(watch);
          for (const sibling of silentWatches) sibling.emit("observation-gap");
        },
      });
      silentWatches.add(watch);
      return watch;
    },
  };
});

const wrapper = "scripts/dev.js";
const wrapperHelper = "scripts/dev-build-helper.mjs";
const host = "scripts/provider-runtime-host.mjs";
const hostHelper = "packages/server/src/sdk/providers/host-helper.mjs";
const worker = "packages/server/src/sdk/providers/provider-runtime-worker.ts";
const adapter = "packages/server/src/sdk/providers/adapter.ts";

async function write(path, contents) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

function publishHost(owner, sourceIdentity = identity.sourceIdentity) {
  writeProviderHostDescriptor(paths, {
    ...identity,
    descriptorId: "fixture",
    hostProtocolVersion: 3,
    features: [],
    owner,
    startedAt: new Date().toISOString(),
    controlSocketPath: paths.controlSocketPath,
    tokenFilePath: paths.tokenPath,
    sourceIdentity,
  });
}

beforeEach(async () => {
  inspectRuntime.mockReset();
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-runtime-")));
  await Promise.all([
    write("package.json", '{"type":"module","version":"1.0.0"}'),
    write(wrapper, 'import "./dev-entry.mjs";'),
    write(
      "scripts/dev-entry.mjs",
      'export { helper } from "./dev-build-helper.mjs";',
    ),
    write(wrapperHelper, "export const helper = 1;"),
    write(
      host,
      'import "../packages/server/src/sdk/providers/host-helper.mjs";',
    ),
    write(hostHelper, "export {};"),
    write(worker, 'import "./adapter.js";'),
    write(adapter, "export {};"),
    mkdir(join(root, "host"), { mode: 0o700 }),
  ]);
  paths = {
    runtimeDir: join(root, "host"),
    descriptorPath: join(root, "host/host.json"),
    controlSocketPath: join(root, "host/control.sock"),
    tokenPath: join(root, "host/token"),
  };
  env = {
    YEP_DEV_WRAPPER_IDENTITY: readDevRuntimeSource(root, "wrapper")
      .dependencySha256,
    YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: "none",
  };
});

afterEach(async () => {
  vi.useRealTimers();
  silentWatches = undefined;
  resolutions.length = 0;
  await rm(root, { recursive: true, force: true });
});

it("detects changes, deletion and restoration of a transitive wrapper helper with no provider host", async () => {
  expect((await readDevManualRestartStatus(root, env)).notice).toBeUndefined();
  await rm(join(root, wrapperHelper));
  expect(await readDevManualRestartStatus(root, env)).toMatchObject({
    files: expect.arrayContaining([wrapperHelper]),
    notice: { components: ["wrapper"], ownership: "wrapper" },
  });
  await write(wrapperHelper, "export const helper = 1;");
  expect((await readDevManualRestartStatus(root, env)).notice).toBeUndefined();
});

it("keeps the checkout's provider adapters and worker out of the host source graph", () => {
  const checkout = fileURLToPath(new URL("../../../../", import.meta.url));
  const { paths: files } = readDevRuntimeSource(checkout, "provider-host");
  expect(files).toContain(host);
  expect(files).toContain(
    "packages/server/src/sdk/providers/provider-memory-budget.mjs",
  );
  expect(files).not.toContain(worker);
  for (const adapterName of [
    "claude",
    "codex",
    "antigravity",
    "opencode",
    "pi",
  ]) {
    expect(files).not.toContain(
      `packages/server/src/sdk/providers/${adapterName}.ts`,
    );
  }
});

it("recovers from an initial read error and preserves a published notice through a later read error", async () => {
  const eventBus = new EventBus();
  const events = [];
  const unsubscribe = eventBus.subscribe((event) => events.push(event));
  const routes = createDevRoutes({ eventBus });
  const readStatus = async () => (await routes.request("/status")).json();
  const watcher = new SourceWatcher({ eventBus, debounceMs: 20 });
  const helperPath = join(root, wrapperHelper);
  const makeUnreadable = () => {
    rmSync(helperPath);
    mkdirSync(helperPath);
  };
  const failures = () =>
    inspectRuntime.mock.settledResults.filter(({ type }) => type === "rejected")
      .length;
  makeUnreadable();
  await watcher.start(false);
  try {
    await poll(failures).toBeGreaterThan(0);
    await rm(helperPath, { recursive: true });
    await write(wrapperHelper, "export const helper = 2;");

    const notice = { components: ["wrapper"], ownership: "wrapper" };
    await poll(readStatus).toMatchObject({
      manualRestartNotice: notice,
      backendDirty: false,
    });
    const previousFailures = failures();
    makeUnreadable();
    await poll(failures).toBeGreaterThan(previousFailures);

    // The watcher may rescan meanwhile, but a status request never does.
    await poll(async () => {
      const inspections = inspectRuntime.mock.calls.length;
      for (const status of await Promise.all(
        Array.from({ length: 5 }, readStatus),
      )) {
        expect(status).toMatchObject({
          manualRestartNotice: notice,
          backendDirty: false,
        });
      }
      return inspectRuntime.mock.calls.length - inspections;
    }).toBe(0);
    expect(events.map((event) => event.manualRestartNotice)).toEqual([notice]);

    await rm(helperPath, { recursive: true });
    await write(wrapperHelper, "export const helper = 1;");
    await poll(readStatus).not.toHaveProperty("manualRestartNotice");
    expect(events.map((event) => event.manualRestartNotice)).toEqual([
      notice,
      null,
    ]);
  } finally {
    watcher.stop();
    unsubscribe();
  }
});

describe("with watches that report no writes", () => {
  const notice = { components: ["wrapper"], ownership: "wrapper" };
  let eventBus;
  let stop;

  const start = async (recheckMs = 10_000) => {
    stop = watchDevManualRestart(root, eventBus, 20, recheckMs);
    await finishReads();
  };
  /** The fake clock must not outrun the real file reads. */
  const finishReads = async () => {
    const started = () => [
      ...resolutions,
      ...inspectRuntime.mock.results.map(({ value }) => value),
    ];
    let finished = -1;
    while (finished !== started().length) {
      finished = started().length;
      await Promise.allSettled(started());
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  const advance = async (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 20) {
      await vi.advanceTimersByTimeAsync(20);
      await finishReads();
    }
  };
  const reportGap = () => [...silentWatches].at(-1).emit("observation-gap");

  beforeEach(() => {
    vi.useFakeTimers();
    silentWatches = new Set();
    eventBus = new EventBus();
  });
  afterEach(() => stop?.());

  it("notices a write made before its new watches start", async () => {
    await start();
    // Outlast the scan that directly follows attachment.
    await advance(20);
    expect(inspectRuntime).toHaveBeenCalledTimes(2);
    await write(wrapperHelper, "export const helper = 2;");
    await advance(20_000);
    expect(getDevManualRestartNotice(eventBus)).toEqual(notice);
  });

  it.each([
    ["while its own still settle", 6_000, 1],
    ["after its own have settled", 20_000, 0],
  ])(
    "rescans promptly when other watches change %s",
    async (_when, age, timers) => {
      await start();
      await advance(age);
      expect(vi.getTimerCount()).toBe(timers);
      await write(wrapperHelper, "export const helper = 2;");
      reportGap();
      await advance(20);
      expect(getDevManualRestartNotice(eventBus)).toEqual(notice);
    },
  );

  it.each([
    ["pending", 10_000],
    ["running", 0],
  ])(
    "rescans promptly after a gap while a host check is %s",
    async (phase, recheckMs) => {
      const verifyHost = vi.fn(async () => true);
      inspectRuntime.mockImplementation(async (...args) => ({
        ...(await readDevManualRestartStatus(...args)),
        verifyHost,
      }));
      await start(recheckMs);
      while (!verifyHost.mock.calls.length) {
        await vi.advanceTimersToNextTimerAsync();
        await finishReads();
      }
      await write(wrapperHelper, "export const helper = 2;");
      if (phase === "running") {
        verifyHost.mockImplementationOnce(async () => {
          reportGap();
          return true;
        });
        await vi.advanceTimersToNextTimerAsync();
      } else reportGap();
      await advance(20);
      expect(getDevManualRestartNotice(eventBus)).toEqual(notice);
    },
  );

  it("schedules nothing when stopping closes its watches one by one", async () => {
    env.YEP_PROVIDER_RUNTIME_DESCRIPTOR = paths.descriptorPath;
    await start();
    await advance(20_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(silentWatches.size).toBeGreaterThan(2);
    const inspections = inspectRuntime.mock.calls.length;
    stop();
    expect(silentWatches.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await advance(20_000);
    expect(inspectRuntime).toHaveBeenCalledTimes(inspections);
  });
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "with a provider host descriptor",
  () => {
    let owner;
    beforeEach(() => {
      owner = captureProcessIdentity();
      identity = createProviderHostSourceIdentity({
        projectRoot: root,
        launcherPath: join(root, wrapper),
        hostPath: join(root, host),
        workerPath: join(root, worker),
      });
      publishHost(owner);
      Object.assign(env, {
        YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: "wrapper",
        YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
        YEP_PROVIDER_RUNTIME_DESCRIPTOR: paths.descriptorPath,
        YEP_PROVIDER_RUNTIME_SOCKET: paths.controlSocketPath,
        YEP_PROVIDER_RUNTIME_TOKEN_FILE: paths.tokenPath,
      });
    });

    it("scopes the host digest to code loaded by the host", async () => {
      await write(worker, 'import "./adapter.js"; // Worker edit');
      await write(adapter, "export const changed = true;");
      const afterWorkerEdit = await readDevManualRestartStatus(root, env);
      expect(afterWorkerEdit.notice).toBeUndefined();
      expect(afterWorkerEdit.files).not.toContain(worker);
      expect(afterWorkerEdit.files).not.toContain(adapter);

      await write(hostHelper, "export const changed = true;");
      expect((await readDevManualRestartStatus(root, env)).notice).toEqual({
        components: ["provider-host"],
        ownership: "wrapper",
      });
      env.YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP = "external";
      await write(wrapperHelper, "export const helper = 2;");
      expect((await readDevManualRestartStatus(root, env)).notice).toEqual({
        components: ["wrapper", "provider-host"],
        ownership: "external",
      });

      publishHost({ ...owner, startTime: "different-process" });
      expect(
        (await readDevManualRestartStatus(root, env)).notice?.components,
      ).toEqual(["wrapper"]);
    });

    it("uses the entrypoint hashes and infers ownership for older wrappers and descriptors", async () => {
      const { hostDependencySha256, ...oldSourceIdentity } =
        identity.sourceIdentity;
      expect(hostDependencySha256).toMatch(/^[0-9a-f]{64}$/);
      expect(
        providerHostIdentityMismatch(
          { ...identity, sourceIdentity: oldSourceIdentity },
          identity,
        ),
      ).toBeNull();
      publishHost(owner, oldSourceIdentity);
      delete env.YEP_DEV_WRAPPER_IDENTITY;
      delete env.YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP;
      env.YEP_DEV_WRAPPER_PID = String(process.ppid);
      expect(
        (await readDevManualRestartStatus(root, env)).notice?.components,
      ).toEqual(["provider-host"]);
      expect(
        (
          await readDevManualRestartStatus(
            root,
            env,
            undefined,
            identity.sourceIdentity,
          )
        ).notice,
      ).toBeUndefined();
      await write(wrapper, "export {};");
      expect(
        (
          await readDevManualRestartStatus(
            root,
            env,
            undefined,
            identity.sourceIdentity,
          )
        ).notice?.components,
      ).toEqual(["wrapper"]);
      await write(host, "export {};");
      expect((await readDevManualRestartStatus(root, env)).notice).toEqual({
        components: ["wrapper", "provider-host"],
        ownership: "wrapper",
      });
      env.YEP_DEV_WRAPPER_PID = String(process.pid);
      expect(
        (await readDevManualRestartStatus(root, env)).notice?.ownership,
      ).toBe("external");
    });

    it("clears an external host notice after its owner exits with the descriptor still in place", async () => {
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
        stdio: ["pipe", "ignore", "ignore"],
      });
      const exited = once(child, "exit");
      let stop;
      try {
        await once(child, "spawn");
        publishHost(captureProcessIdentity(child.pid));
        env.YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP = "external";
        await write(hostHelper, "export const changed = true;");
        const eventBus = new EventBus();
        const routes = createDevRoutes({ eventBus });
        const status = async () => (await routes.request("/status")).json();
        stop = watchDevManualRestart(root, eventBus, 20, 40);
        await poll(status).toMatchObject({
          manualRestartNotice: {
            components: ["provider-host"],
            ownership: "external",
          },
        });

        child.stdin.end();
        await exited;
        expect((await stat(paths.descriptorPath)).isFile()).toBe(true);
        await poll(status).not.toHaveProperty("manualRestartNotice");
      } finally {
        stop?.();
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      }
    });

    it("publishes and clears runtime staleness without making the backend dirty", async () => {
      const eventBus = new EventBus();
      const events = [];
      const unsubscribe = eventBus.subscribe((event) => events.push(event));
      const routes = createDevRoutes({ eventBus });
      const status = async () => (await routes.request("/status")).json();
      const watcher = new SourceWatcher({ eventBus, debounceMs: 20 });
      await watcher.start();
      try {
        expect(await status()).toMatchObject({ backendDirty: false });
        await write("scripts/new.mjs", "export {};");
        await rename(join(root, "scripts/new.mjs"), join(root, host));
        const manualRestartNotice = {
          components: ["provider-host"],
          ownership: "wrapper",
        };
        await poll(() => events.at(-1)).toMatchObject({
          type: "dev-manual-restart-changed",
          manualRestartNotice,
        });
        expect(await status()).toMatchObject({
          backendDirty: false,
          manualRestartNotice,
        });
        await write(
          host,
          'import "../packages/server/src/sdk/providers/host-helper.mjs";',
        );
        await poll(() => events.at(-1)).toMatchObject({
          type: "dev-manual-restart-changed",
          manualRestartNotice: null,
        });
        expect(await status()).not.toHaveProperty("manualRestartNotice");

        await write(wrapperHelper, "export const helper = 2;");
        const wrapperNotice = { components: ["wrapper"], ownership: "wrapper" };
        await poll(() => events.at(-1)).toMatchObject({
          type: "dev-manual-restart-changed",
          manualRestartNotice: wrapperNotice,
        });
        expect(await status()).toMatchObject({
          backendDirty: false,
          manualRestartNotice: wrapperNotice,
        });
        expect(events.map(({ type }) => type)).toEqual([
          "dev-manual-restart-changed",
          "dev-manual-restart-changed",
          "dev-manual-restart-changed",
        ]);
      } finally {
        watcher.stop();
        unsubscribe();
      }
    });
  },
);
