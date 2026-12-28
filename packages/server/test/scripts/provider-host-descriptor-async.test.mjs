import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDevManualRestartStatus } from "../../../../scripts/dev-manual-restart.mjs";
import {
  readDevRuntimeSource,
  readDevRuntimeSourceAsync,
} from "../../../../scripts/dev-runtime-source.mjs";
import {
  captureProcessIdentity,
  createControlPipePath,
  createProviderHostSourceIdentity,
  providerHostFileIdentity,
  readProviderHostDescriptor,
  readProviderHostDescriptorAsync,
  writeProviderHostDescriptor,
} from "../../../../scripts/provider-runtime-discovery.mjs";
import { watchDevInputs } from "../../src/watcher/DevDependencyWatcher.js";
import { retryWindowsFileContentionAsync } from "../../../../scripts/windows-file-contention.mjs";

const files = vi.hoisted(() => ({
  root: undefined,
  sync: [],
  opens: 0,
  /** Runs before each descriptor open; may throw or replace the entry. */
  beforeOpen: async () => {},
}));
vi.mock("node:fs", async (original) => {
  const actual = await original();
  const recorded =
    (name) =>
    (path, ...args) => {
      if (files.root && String(path).startsWith(files.root))
        files.sync.push(`${name} ${path}`);
      return actual[name](path, ...args);
    };
  return {
    ...actual,
    ...Object.fromEntries(
      [
        "readFileSync",
        "realpathSync",
        "lstatSync",
        "statSync",
        "existsSync",
      ].map((name) => [name, recorded(name)]),
    ),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original();
  const open = async (path, ...args) => {
    if (String(path).endsWith("host.json")) {
      files.opens++;
      await files.beforeOpen();
    }
    return actual.open(path, ...args);
  };
  return { ...actual, open };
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
  Object.assign(files, {
    root,
    sync: [],
    opens: 0,
    beforeOpen: async () => {},
  });
});

afterEach(async () => {
  files.root = undefined;
  Object.defineProperty(process, "platform", platform);
  await rm(root, { recursive: true, force: true });
});

const contention = (code) => Object.assign(new Error(code), { code });

/** Replaces the entry the way a writer does, so the path names a new file. */
async function replaceDescriptor(descriptorId, mode = 0o600) {
  const next = join(paths.runtimeDir, "next.json");
  const descriptor = JSON.parse(await readFile(paths.descriptorPath, "utf8"));
  await writeFile(next, JSON.stringify({ ...descriptor, descriptorId }));
  await chmod(next, mode);
  await rename(next, paths.descriptorPath);
}

it("reads the manual restart status with no synchronous I/O while Windows holds the descriptor", async () => {
  const codes = ["EBUSY", "EPERM", "EACCES"];
  files.beforeOpen = async () => {
    const code = codes.shift();
    if (code) throw contention(code);
  };
  let ticksDuringRetries = 0;
  const ticker = setInterval(() => ticksDuringRetries++, 1);
  actAsWindows();
  try {
    const status = await readDevManualRestartStatus(root, env);
    expect(status.notice).toBeUndefined();
    expect(status.files).toContain("scripts/provider-runtime-host.mjs");
  } finally {
    clearInterval(ticker);
  }
  expect(files.sync).toEqual([]);
  expect(files.opens).toBe(4);
  expect(ticksDuringRetries).toBeGreaterThan(0);
});

it("fingerprints the same source graph as the wrapper's synchronous reader", async () => {
  await writeFile(
    join(root, "scripts/dev.js"),
    'import "./helper.mjs"; import "./missing.mjs"; import "node:fs";',
  );
  await writeFile(
    join(root, "scripts/helper.mjs"),
    'export * from "./dev.js"; import "./provider-runtime-host.mjs";',
  );
  for (const component of ["wrapper", "provider-host"]) {
    expect(await readDevRuntimeSourceAsync(root, component)).toEqual(
      readDevRuntimeSource(root, component),
    );
  }
});

it("starts nothing once aborted, stops retrying on abort and reports a lasting hold", async () => {
  actAsWindows();
  files.beforeOpen = async () => {
    throw contention("EBUSY");
  };
  const gone = AbortSignal.abort();
  await expect(readProviderHostDescriptorAsync(paths, gone)).rejects.toBe(
    gone.reason,
  );
  expect(files.opens).toBe(0);

  const controller = new AbortController();
  const aborted = readProviderHostDescriptorAsync(paths, controller.signal);
  const rejected = expect(aborted).rejects.toMatchObject({
    name: "AbortError",
  });
  await vi.waitFor(() => expect(files.opens).toBeGreaterThan(1));
  controller.abort();
  await rejected;
  const opens = files.opens;

  // An unreadable descriptor must not pass for an absent host.
  const startedAt = performance.now();
  vi.spyOn(performance, "now").mockImplementation(
    () => startedAt + (files.opens - opens) * 600,
  );
  try {
    await expect(readDevManualRestartStatus(root, env)).rejects.toMatchObject({
      code: "EBUSY",
    });
    expect(files.opens - opens).toBe(3);
  } finally {
    vi.restoreAllMocks();
  }
});

it("never invokes a retried operation for an aborted signal", async () => {
  const operation = vi.fn();
  const gone = AbortSignal.abort();
  await expect(retryWindowsFileContentionAsync(operation, gone)).rejects.toBe(
    gone.reason,
  );
  expect(operation).not.toHaveBeenCalled();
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

it("reads a replacement that lands between the path checks and the open", async () => {
  files.beforeOpen = async () => {
    if (files.opens === 1) await replaceDescriptor("replacement");
  };
  expect(await readProviderHostDescriptorAsync(paths)).toMatchObject({
    descriptorId: "replacement",
  });
  expect(files.opens).toBe(2);
});

it("names a file by volume and ID for every libuv's Windows stat", () => {
  const ino = (1n << 60n) + 1n;
  const windows = (dev, id = ino) =>
    providerHostFileIdentity({ dev, ino: id }, "win32");
  // Before libuv 1.51 only a path reported the upper half of the serial.
  expect(windows(0x1234_5678_9abc_def0n)).toBe(windows(0x9abc_def0n));
  expect(windows(0x9abc_def1n)).not.toBe(windows(0x9abc_def0n));
  // Doubles cannot tell these two IDs apart.
  expect(windows(1n, ino + 1n)).not.toBe(windows(1n));
  const posix = (dev) => providerHostFileIdentity({ dev, ino }, "linux");
  expect(posix((1n << 32n) + 1n)).not.toBe(posix(1n));
  for (const ambiguous of [() => windows(0n), () => windows(1n, 0n)])
    expect(ambiguous).toThrow("no usable file identity");
});

it("attaches and reattaches input watches with no synchronous I/O", async () => {
  const input = "scripts/provider-runtime-host.mjs";
  const changed = vi.fn();
  const { ready, stop } = watchDevInputs(root, [input], changed);
  try {
    await ready;
    await rename(join(root, "scripts"), join(root, "previous"));
    await mkdir(join(root, "scripts"));
    await expect.poll(() => changed.mock.calls.length).toBeGreaterThan(0);
    // The new directory's own watch reports this, at the latest by the
    // comparison its attachment asks for.
    await writeFile(join(root, input), "export const next = 1;");
    changed.mockClear();
    await expect
      .poll(async () => {
        await writeFile(join(root, input), `export const at = ${Date.now()};`);
        return changed.mock.calls.length;
      })
      .toBeGreaterThan(0);
    expect(files.sync).toEqual([]);
  } finally {
    stop();
  }
});

describe.skipIf(process.platform === "win32")("with POSIX permissions", () => {
  it("refuses a descriptor that others can read before opening it", async () => {
    await chmod(paths.descriptorPath, 0o644);
    await expect(readProviderHostDescriptorAsync(paths)).rejects.toThrow(
      "not private",
    );
    expect(files.opens).toBe(0);
  });

  it.each([
    [
      "a shared file",
      "not private",
      () => replaceDescriptor("replacement", 0o644),
    ],
    [
      "a link",
      "not a file",
      async () => {
        const target = join(paths.runtimeDir, "target.json");
        await rename(paths.descriptorPath, target);
        await symlink(target, paths.descriptorPath);
      },
    ],
  ])(
    "checks the entry again when %s replaces it during backoff",
    async (_name, message, replace) => {
      actAsWindows();
      files.beforeOpen = async () => {
        if (files.opens > 1) return;
        await replace();
        throw contention("EBUSY");
      };
      await expect(readProviderHostDescriptorAsync(paths)).rejects.toThrow(
        message,
      );
      expect(files.opens).toBe(1);
    },
  );
});
