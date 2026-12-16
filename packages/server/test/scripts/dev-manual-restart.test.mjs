import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { EventBus } from "../../src/watcher/EventBus.js";
import { SourceWatcher } from "../../src/watcher/SourceWatcher.js";

let root;
let paths;
let identity;
let env;

vi.mock("../../src/dev-reload-dependencies.js", () => ({
  getDevReloadSourceRoot: () => root,
  getDevDependencyDrift: () => undefined,
  getDevManualRestartStatus: () => readDevManualRestartStatus(root, env),
  isDevReloadPreflightSkipped: () => false,
}));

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
    YEP_DEV_PROVIDER_HOST_OWNERSHIP: "none",
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("detects changes, deletion and restoration of a transitive wrapper helper with no provider host", async () => {
  expect(readDevManualRestartStatus(root, env).notice).toBeUndefined();
  await rm(join(root, wrapperHelper));
  expect(readDevManualRestartStatus(root, env)).toMatchObject({
    files: expect.arrayContaining([wrapperHelper]),
    notice: { components: ["wrapper"], ownership: "wrapper" },
  });
  await write(wrapperHelper, "export const helper = 1;");
  expect(readDevManualRestartStatus(root, env).notice).toBeUndefined();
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
        YEP_DEV_PROVIDER_HOST_OWNERSHIP: "wrapper",
        YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
        YEP_PROVIDER_RUNTIME_DESCRIPTOR: paths.descriptorPath,
        YEP_PROVIDER_RUNTIME_SOCKET: paths.controlSocketPath,
        YEP_PROVIDER_RUNTIME_TOKEN_FILE: paths.tokenPath,
      });
    });

    it("scopes the host digest to code loaded by the host", async () => {
      await write(worker, 'import "./adapter.js"; // Worker edit');
      await write(adapter, "export const changed = true;");
      expect(readDevManualRestartStatus(root, env)).toMatchObject({
        notice: undefined,
      });
      expect(readDevManualRestartStatus(root, env).files).not.toContain(worker);
      expect(readDevManualRestartStatus(root, env).files).not.toContain(
        adapter,
      );

      await write(hostHelper, "export const changed = true;");
      expect(readDevManualRestartStatus(root, env).notice).toEqual({
        components: ["provider-host"],
        ownership: "wrapper",
      });
      env.YEP_DEV_PROVIDER_HOST_OWNERSHIP = "external";
      await write(wrapperHelper, "export const helper = 2;");
      expect(readDevManualRestartStatus(root, env).notice).toEqual({
        components: ["wrapper", "provider-host"],
        ownership: "external",
      });

      publishHost({ ...owner, startTime: "different-process" });
      expect(readDevManualRestartStatus(root, env).notice?.components).toEqual([
        "wrapper",
      ]);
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
      delete env.YEP_DEV_PROVIDER_HOST_OWNERSHIP;
      env.YEP_DEV_WRAPPER_PID = String(process.ppid);
      expect(readDevManualRestartStatus(root, env).notice).toBeUndefined();
      await write(wrapper, "export {};");
      await write(host, "export {};");
      expect(readDevManualRestartStatus(root, env).notice).toEqual({
        components: ["wrapper", "provider-host"],
        ownership: "wrapper",
      });
      env.YEP_DEV_WRAPPER_PID = String(process.pid);
      expect(readDevManualRestartStatus(root, env).notice?.ownership).toBe(
        "external",
      );
    });

    it("publishes and clears runtime staleness without making the backend dirty", async () => {
      const eventBus = new EventBus();
      const events = [];
      const unsubscribe = eventBus.subscribe((event) => events.push(event));
      const routes = createDevRoutes({ eventBus });
      const status = async () => (await routes.request("/status")).json();
      const watcher = new SourceWatcher({ eventBus, debounceMs: 20 });
      watcher.start();
      try {
        expect(await status()).toMatchObject({ backendDirty: false });
        await write("scripts/new.mjs", "export {};");
        await rename(join(root, "scripts/new.mjs"), join(root, host));
        const manualRestartNotice = {
          components: ["provider-host"],
          ownership: "wrapper",
        };
        await expect
          .poll(() => events.at(-1))
          .toMatchObject({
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
        await expect
          .poll(() => events.at(-1))
          .toMatchObject({
            type: "dev-manual-restart-changed",
            manualRestartNotice: null,
          });
        expect(await status()).not.toHaveProperty("manualRestartNotice");

        await write(wrapperHelper, "export const helper = 2;");
        const wrapperNotice = { components: ["wrapper"], ownership: "wrapper" };
        await expect
          .poll(() => events.at(-1))
          .toMatchObject({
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
