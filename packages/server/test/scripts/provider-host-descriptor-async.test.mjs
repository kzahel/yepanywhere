import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readDevManualRestartStatus } from "../../../../scripts/dev-manual-restart.mjs";
import { readDevRuntimeSource } from "../../../../scripts/dev-runtime-source.mjs";
import {
  captureProcessIdentity,
  createControlPipePath,
  createProviderHostSourceIdentity,
  readProviderHostDescriptor,
  readProviderHostDescriptorAsync,
  writeProviderHostDescriptor,
} from "../../../../scripts/provider-runtime-discovery.mjs";

const reads = vi.hoisted(() => ({ sync: 0, async: 0, fail: () => undefined }));
vi.mock("node:fs", async (original) => {
  const actual = await original();
  const readFileSync = (path, ...args) => {
    if (String(path).endsWith("host.json")) reads.sync++;
    return actual.readFileSync(path, ...args);
  };
  return { ...actual, readFileSync };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original();
  const readFile = async (path, ...args) => {
    if (String(path).endsWith("host.json")) {
      reads.async++;
      const code = reads.fail();
      if (code) throw Object.assign(new Error(code), { code });
    }
    return actual.readFile(path, ...args);
  };
  return { ...actual, readFile };
});

let root;
let paths;
let env;
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const actAsWindows = () =>
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ya-descriptor-")));
  for (const [path, contents] of [
    ["package.json", '{"type":"module","version":"1.0.0"}'],
    ["scripts/dev.js", "export {};"],
    ["scripts/provider-runtime-host.mjs", "export {};"],
    ["scripts/worker.mjs", "export {};"],
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), contents);
  }
  const runtimeDir = join(root, "host");
  paths = {
    runtimeDir,
    descriptorPath: join(runtimeDir, "host.json"),
    controlSocketPath: join(runtimeDir, "control.sock"),
    tokenPath: join(runtimeDir, "token"),
  };
  env = {
    YEP_DEV_WRAPPER_IDENTITY: readDevRuntimeSource(root, "wrapper")
      .dependencySha256,
    YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: "wrapper",
    YEP_PROVIDER_RUNTIME_DIR: runtimeDir,
    YEP_PROVIDER_RUNTIME_DESCRIPTOR: paths.descriptorPath,
    YEP_PROVIDER_RUNTIME_SOCKET: paths.controlSocketPath,
    YEP_PROVIDER_RUNTIME_TOKEN_FILE: paths.tokenPath,
  };
  if (process.platform === "win32") {
    paths.controlSocketPath = createControlPipePath(runtimeDir);
  }
  writeProviderHostDescriptor(paths, {
    ...createProviderHostSourceIdentity({
      projectRoot: root,
      launcherPath: join(root, "scripts/dev.js"),
      hostPath: join(root, "scripts/provider-runtime-host.mjs"),
      workerPath: join(root, "scripts/worker.mjs"),
    }),
    descriptorId: "fixture",
    hostProtocolVersion: 3,
    features: [],
    owner: captureProcessIdentity(),
    startedAt: new Date().toISOString(),
    controlSocketPath: paths.controlSocketPath,
    tokenFilePath: paths.tokenPath,
  });
  Object.assign(reads, { sync: 0, async: 0, fail: () => undefined });
});

afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  await rm(root, { recursive: true, force: true });
});

it("keeps the event loop running while Windows briefly holds the descriptor", async () => {
  const codes = ["EBUSY", "EPERM", "EACCES"];
  let ticksDuringRetries = 0;
  const ticker = setInterval(() => ticksDuringRetries++, 1);
  reads.fail = () => codes.shift();
  actAsWindows();
  try {
    const status = await readDevManualRestartStatus(root, env);
    expect(status.notice).toBeUndefined();
    expect(status.files).toContain("scripts/provider-runtime-host.mjs");
  } finally {
    clearInterval(ticker);
  }
  expect(reads).toMatchObject({ sync: 0, async: 4 });
  expect(ticksDuringRetries).toBeGreaterThan(0);
});

it("stops retrying on abort and reports a hold that outlasts the limit", async () => {
  actAsWindows();
  reads.fail = () => "EBUSY";
  const controller = new AbortController();
  const aborted = readProviderHostDescriptorAsync(paths, controller.signal);
  const rejected = expect(aborted).rejects.toMatchObject({
    name: "AbortError",
  });
  await vi.waitFor(() => expect(reads.async).toBeGreaterThan(1));
  controller.abort();
  await rejected;
  const attempts = reads.async;

  // An unreadable descriptor must not pass for an absent host.
  const startedAt = performance.now();
  vi.spyOn(performance, "now").mockImplementation(
    () => startedAt + (reads.async - attempts) * 600,
  );
  try {
    await expect(readDevManualRestartStatus(root, env)).rejects.toMatchObject({
      code: "EBUSY",
    });
    expect(reads.async - attempts).toBe(3);
  } finally {
    vi.restoreAllMocks();
  }
});

it("returns the synchronous reader's result and treats a missing descriptor as no host", async () => {
  expect(await readProviderHostDescriptorAsync(paths)).toEqual(
    readProviderHostDescriptor(paths),
  );
  await rm(paths.descriptorPath);
  await expect(readProviderHostDescriptorAsync(paths)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await readDevManualRestartStatus(root, env)).notice).toBeUndefined();
});

it.skipIf(process.platform === "win32")(
  "refuses a descriptor that others can read before opening it",
  async () => {
    await chmod(paths.descriptorPath, 0o644);
    await expect(readProviderHostDescriptorAsync(paths)).rejects.toThrow(
      "not private",
    );
    expect(reads.async).toBe(0);
  },
);
