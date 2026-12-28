import { spawn, execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertProviderSocketPath,
  captureProcessIdentity,
  isOwnedProcessGroupAlive,
  isSameProviderProcess,
  processGroupAlive,
  processGroupIdentityState,
  processIdentityState,
  providerHostCapability,
  providerHostEnabled,
  readProcessStartTime,
  windowsProviderHostCapability,
} from "../../../../scripts/provider-process-identity.mjs";
import {
  acquireProviderHostLock,
  createControlPipePath,
  createProviderHostToken,
  createWorkerPipePath,
  discoverProviderHost,
  ensurePrivateProviderHostDirectory,
  finishLegacyProviderHostMigration,
  providerHostPipePrefix,
  readProviderHostToken,
  recoverProviderHost,
  resolveProviderHostPaths,
  writeProviderHostDescriptor,
} from "../../../../scripts/provider-runtime-discovery.mjs";
import {
  WindowsJobManager,
  assertPrivateWindowsStorageAsync,
  ensurePrivateWindowsDirectory,
  formatWindowsJobName,
  isNamedWindowsJobAlive,
  isPrivateWindowsAccess,
  readWindowsProcessStartTime,
  readWindowsProcessStartTimeAsync,
  resetVerifiedWindowsDirectories,
  terminateNamedWindowsJob,
  windowsPowerShellPath,
} from "../../../../scripts/provider-windows-process.mjs";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFileSync: vi.fn(actual.execFileSync),
    spawn: vi.fn(actual.spawn),
  };
});
afterEach(() => {
  vi.mocked(execFileSync).mockClear();
  vi.mocked(spawn).mockClear();
  vi.unstubAllEnvs();
});

it("keeps armed Jobs when a read times out and starts queued deadlines at dispatch", async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => child.emit("exit", null, "SIGTERM")),
  });
  child.stdin.once("finish", () => child.emit("exit", 0, null));
  const writes = [];
  child.stdin.on("data", (chunk) => writes.push(chunk.toString()));
  const reply = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  const lastRequest = () => JSON.parse(writes.at(-1));
  vi.mocked(spawn).mockReturnValueOnce(child);
  const manager = new WindowsJobManager();
  const unexpectedExit = vi.fn();
  manager.onUnexpectedExit(unexpectedExit);
  const name = formatWindowsJobName("stage1", "test", "queued");

  try {
    const started = manager.start();
    reply({ type: "ready" });
    await started;
    const assign = manager.createAndAssignUnarmed(name, 42);
    reply({
      id: lastRequest().id,
      result: { jobName: name, alive: true, startTime: "win32:42" },
    });
    await assign;
    const arm = manager.armKillOnClose(name);
    reply({ id: lastRequest().id, result: null });
    await arm;

    const query = manager.queryJobPids(name);
    const timedOut = expect(query).rejects.toThrow(
      "Windows Job helper query timed out",
    );
    const queryRequest = lastRequest();
    await vi.advanceTimersByTimeAsync(4_000);
    const identity = manager.readProcessStartTime(42);
    const answered = expect(identity).resolves.toBe("win32:42");
    expect(lastRequest()).toEqual(queryRequest);

    await vi.advanceTimersByTimeAsync(1_000);
    await timedOut;
    const identityRequest = lastRequest();
    expect(identityRequest.op).toBe("identity");

    // Past the deadline the identity read would have had while queued.
    await vi.advanceTimersByTimeAsync(4_000);
    reply({ id: queryRequest.id, result: [42] });
    reply({ id: identityRequest.id, result: "win32:42" });
    await answered;
    expect(manager.running).toBe(true);
    expect(manager.isJobAlive(name)).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    expect(unexpectedExit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await manager.close();
  }
});

it("keeps unsupported platforms and unverified Bun hosts on the ordinary provider path", () => {
  const supported = (platform, bun = false) =>
    providerHostCapability({ platform, bun, probe: false }).supported;
  expect(supported("win32")).toBe(true);
  expect(supported("win32", true)).toBe(false);
  expect(supported("darwin", true)).toBe(false);
  expect(supported("freebsd")).toBe(false);
  expect(resolveProviderHostPaths({}, { platform: "freebsd" })).toBeNull();
});
it("defaults the provider host off on Mac and on for Linux", () => {
  expect(providerHostEnabled({ env: {}, platform: "darwin" })).toBe(false);
  expect(providerHostEnabled({ env: {}, platform: "linux" })).toBe(true);
  expect(providerHostEnabled({ env: {}, platform: "win32" })).toBe(false);
});
it("lets explicit provider-host configuration override platform defaults", () => {
  expect(
    providerHostEnabled({
      env: { YEP_PROVIDER_HOST_ENABLED: "true" },
      platform: "darwin",
    }),
  ).toBe(true);
  expect(
    providerHostEnabled({
      env: { YEP_PROVIDER_HOST_ENABLED: "false" },
      platform: "linux",
    }),
  ).toBe(false);
  expect(() =>
    providerHostEnabled({
      env: { YEP_PROVIDER_HOST_ENABLED: "sometimes" },
      platform: "linux",
    }),
  ).toThrow("must be true or false");
});
it("shares the Mac default across profiles and respects explicit directory overrides", () => {
  const mac = { platform: "darwin", homeDir: "/Users/test", uid: 501 };
  const defaultDir = resolve(mac.homeDir, ".yep-anywhere", "provider-host");
  expect(resolveProviderHostPaths({}, mac)).toMatchObject({
    runtimeDir: defaultDir,
    legacyPaths: {
      runtimeDir: join("/tmp", "yep-anywhere-501", "provider-host"),
    },
  });
  expect(
    resolveProviderHostPaths(
      {
        XDG_RUNTIME_DIR: "/ignored",
        YEP_DATA_DIR: "/another-data-directory",
        YEP_PROFILE: "dev",
      },
      mac,
    ).runtimeDir,
  ).toBe(defaultDir);
  const longHome = { ...mac, homeDir: join(mac.homeDir, "x".repeat(80)) };
  expect(() => resolveProviderHostPaths({}, longHome)).toThrow(
    "shorter private directory",
  );
  const explicit = resolveProviderHostPaths(
    { YEP_PROVIDER_HOST_RUNTIME_DIR: "/tmp/custom-host" },
    longHome,
  );
  expect(explicit.runtimeDir).toBe(resolve("/tmp/custom-host"));
  expect(explicit.legacyPaths).toBeUndefined();
  expect(() =>
    resolveProviderHostPaths(
      { YEP_PROVIDER_HOST_RUNTIME_DIR: `/tmp/${"x".repeat(80)}` },
      { platform: "darwin" },
    ),
  ).toThrow("shorter private directory");
});

it("names an unpredictable Windows pipe for one directory shared across profiles", () => {
  const windows = { platform: "win32", homeDir: tmpdir() };
  const defaultDir = resolve(tmpdir(), ".yep-anywhere", "provider-host");
  const paths = resolveProviderHostPaths(
    { YEP_DATA_DIR: "/another-data-directory", YEP_PROFILE: "dev" },
    windows,
  );
  expect(paths.runtimeDir).toBe(defaultDir);
  expect(paths.legacyPaths).toBeUndefined();
  const prefix = providerHostPipePrefix(defaultDir);
  expect(providerHostPipePrefix(defaultDir.toUpperCase())).toBe(prefix);
  expect(paths.controlSocketPath.startsWith(prefix)).toBe(true);
  expect(paths.controlSocketPath.slice(prefix.length)).toMatch(
    /^[0-9a-f]{16}-ctrl$/,
  );
  expect(resolveProviderHostPaths({}, windows).controlSocketPath).not.toBe(
    paths.controlSocketPath,
  );
  const worker = createWorkerPipePath(
    defaultDir,
    "01234567-89ab-cdef-0123-456789abcdef",
  );
  expect(worker.startsWith(`${prefix}0123456789abcdef-`)).toBe(true);
  expect(worker).not.toBe(paths.controlSocketPath);

  const requested = (path) =>
    resolveProviderHostPaths({ YEP_PROVIDER_RUNTIME_SOCKET: path }, windows)
      .controlSocketPath;
  expect(requested(paths.controlSocketPath)).toBe(paths.controlSocketPath);
  for (const foreign of [
    createControlPipePath(join(defaultDir, "other")),
    join(defaultDir, "control.sock"),
    `${prefix}${"x".repeat(256)}`,
  ])
    expect(requested(foreign)).not.toBe(foreign);

  for (const invalid of [
    join(defaultDir, "control.sock"),
    `\\\\.\\pipe\\${"x".repeat(248)}`,
  ])
    expect(() => assertProviderSocketPath(invalid, "win32")).toThrow();
  expect(() =>
    assertProviderSocketPath(`\\\\.\\pipe\\${"x".repeat(247)}`, "win32"),
  ).not.toThrow();
});

it("keeps the Linux XDG location and migrates only the old temp fallback", () => {
  vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", "/tmp");
  const linux = {
    platform: "linux",
    homeDir: "/home/test",
    uid: 1000,
    readLinuxScope: () => ({ bootId: "fixture" }),
  };
  const xdg = { XDG_RUNTIME_DIR: "/run/user/1000" };
  const temp = join(tmpdir(), "yep-anywhere-1000", "provider-host");
  const xdgPaths = resolveProviderHostPaths(xdg, linux);
  expect(xdgPaths.runtimeDir).toBe(
    resolve(xdg.XDG_RUNTIME_DIR, "yep-anywhere", "provider-host"),
  );
  expect(xdgPaths.legacyPaths).toBeUndefined();
  expect(
    resolveProviderHostPaths(
      { YEP_PROFILE: "dev", YEP_DATA_DIR: "/other-data" },
      linux,
    ),
  ).toMatchObject({
    runtimeDir: resolve(linux.homeDir, ".yep-anywhere", "provider-host"),
    legacyPaths: { runtimeDir: temp },
  });
  const unscoped = resolveProviderHostPaths(
    {},
    { ...linux, readLinuxScope: () => null },
  );
  expect(unscoped.runtimeDir).toBe(temp);
  expect(unscoped.legacyPaths).toBeUndefined();
  const explicit = resolveProviderHostPaths(
    { ...xdg, YEP_PROVIDER_HOST_RUNTIME_DIR: "/local/host" },
    linux,
  );
  expect(explicit.runtimeDir).toBe(resolve("/local/host"));
  expect(explicit.legacyPaths).toBeUndefined();
});

it.skipIf(process.platform !== "linux")(
  "recovers records from a previous Linux boot without signaling matching local processes",
  async () => {
    const home = await mkdtemp("/tmp/ya-host-scope-");
    vi.stubEnv("HOME", home);
    const paths = resolveProviderHostPaths({});
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    const exited = once(child, "exit");
    try {
      const owner = captureProcessIdentity(child.pid);
      const identity = { sourceIdentity: {}, buildIdentity: "test" };
      const release = acquireProviderHostLock(paths, owner);
      const lock = JSON.parse(await readFile(paths.lockPath, "utf8"));
      release();
      writeProviderHostDescriptor(paths, {
        ...identity,
        descriptorId: "previous-boot",
        hostProtocolVersion: 3,
        features: [],
        controlSocketPath: paths.controlSocketPath,
        tokenFilePath: paths.tokenPath,
        owner,
        startedAt: new Date().toISOString(),
        processGroups: [
          { processGroupId: owner.pid, leaderStartTime: owner.startTime },
        ],
      });
      const descriptor = JSON.parse(
        await readFile(paths.descriptorPath, "utf8"),
      );
      const previousScope = {
        ...descriptor.linuxHostScope,
        bootId: "11111111-1111-4111-8111-111111111111",
      };
      const foreign = {
        ...descriptor,
        linuxHostScope: { ...previousScope, machineId: "f".repeat(64) },
      };
      await writeFile(paths.descriptorPath, JSON.stringify(foreign));
      await expect(
        discoverProviderHost(paths, { expectedIdentity: identity }),
      ).resolves.toMatchObject({ state: "ownership-unknown" });

      await writeFile(
        paths.descriptorPath,
        JSON.stringify({
          ...descriptor,
          linuxHostScope: previousScope,
        }),
      );
      const previousLock =
        JSON.stringify({
          ...lock,
          linuxHostScope: previousScope,
        }) + "\n";
      await writeFile(paths.lockPath, previousLock, { mode: 0o600 });
      await writeFile(paths.recoveryLockPath, previousLock, { mode: 0o600 });
      const discovery = await discoverProviderHost(paths, {
        expectedIdentity: identity,
      });
      expect(discovery.state).toBe("unresponsive");
      expect(discovery.error).toContain("earlier Linux boot");
      await recoverProviderHost(paths, discovery.descriptor);
      expect(processIdentityState(owner)).toBe("same");
      await expect(
        discoverProviderHost(paths, { expectedIdentity: identity }),
      ).resolves.toEqual({ state: "absent" });
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
      await exited;
      await rm(home, { recursive: true, force: true });
    }
  },
);

describe.skipIf(!["linux", "darwin"].includes(process.platform))(
  "native provider identity",
  () => {
    it("blocks migration while a legacy descriptor or socket still has a live owner", async () => {
      const directory = await mkdtemp("/tmp/ya-legacy-host-");
      const paths = resolveProviderHostPaths({
        YEP_PROVIDER_HOST_RUNTIME_DIR: directory,
      });
      const server = createServer((socket) => socket.end());
      try {
        writeProviderHostDescriptor(paths, {
          descriptorId: "legacy",
          hostProtocolVersion: 3,
          features: [],
          controlSocketPath: paths.controlSocketPath,
          tokenFilePath: paths.tokenPath,
          owner: captureProcessIdentity(),
          startedAt: new Date().toISOString(),
          sourceIdentity: {},
          buildIdentity: "test",
        });
        await expect(finishLegacyProviderHostMigration(paths)).rejects.toThrow(
          "Stop the provider host",
        );

        await rm(paths.descriptorPath);
        server.listen(paths.controlSocketPath);
        await once(server, "listening");
        await expect(finishLegacyProviderHostMigration(paths)).rejects.toThrow(
          "Stop the provider host",
        );
        await new Promise((resolve) => server.close(resolve));
        await expect(
          finishLegacyProviderHostMigration(paths),
        ).resolves.toBeUndefined();
      } finally {
        if (server.listening)
          await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("distinguishes matching, reused and absent identities", async () => {
      const child = spawn(
        process.execPath,
        ["-e", "setInterval(()=>{},1000)"],
        { stdio: "ignore" },
      );
      try {
        const identity = captureProcessIdentity(child.pid);
        expect(processIdentityState(identity)).toBe("same");
        expect(processIdentityState({ ...identity, startTime: "reused" })).toBe(
          "different",
        );
        child.kill("SIGTERM");
        await once(child, "exit");
        expect(processIdentityState(identity)).toBe("absent");
      } finally {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
      }
    });
    it("cleans up original descendants after their process-group leader exits", async () => {
      const leader = spawn(
        process.execPath,
        [
          "-e",
          `
      const {spawn}=require('node:child_process');
      const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      child.unref(); process.send({pid:child.pid});
      process.on('message',()=>process.exit(0));
    `,
        ],
        { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
      );
      const [{ pid }] = await once(leader, "message");
      const identity = captureProcessIdentity(leader.pid);
      const target = {
        processGroupId: leader.pid,
        leaderStartTime: identity.startTime,
      };
      try {
        leader.send("exit");
        await once(leader, "exit");
        expect(readProcessStartTime(leader.pid)).toBeNull();
        expect(readProcessStartTime(pid)).not.toBeNull();
        expect(isOwnedProcessGroupAlive(target)).toBe(true);
        process.kill(-leader.pid, "SIGTERM");
        await expect
          .poll(() => processGroupAlive(leader.pid), { timeout: 3000 })
          .toBe(false);
      } finally {
        if (processGroupAlive(leader.pid)) process.kill(-leader.pid, "SIGKILL");
      }
    });
    it("rejects insecure and symlink runtime directories", async () => {
      const root = await mkdtemp(join(tmpdir(), "ya-identity-"));
      try {
        const insecure = join(root, "insecure");
        await mkdir(insecure);
        await chmod(insecure, 0o755);
        expect(() => ensurePrivateProviderHostDirectory(insecure)).toThrow(
          "not private",
        );
        await symlink(insecure, join(root, "link"));
        expect(() =>
          ensurePrivateProviderHostDirectory(join(root, "link")),
        ).toThrow("not a directory");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(process.platform !== "darwin")(
  "Darwin identity failures",
  () => {
    it("never mistakes an inaccessible or partial record for absence", () => {
      vi.mocked(execFileSync).mockReturnValueOnce(
        JSON.stringify({ size: 0, data: "" }),
      );
      expect(() => readProcessStartTime(process.pid)).toThrow("Inaccessible");
      vi.mocked(execFileSync).mockReturnValueOnce(
        JSON.stringify({ size: 1, data: "AA==" }),
      );
      expect(() => readProcessStartTime(process.pid)).toThrow("Ambiguous");
      vi.mocked(execFileSync).mockImplementationOnce(() => {
        throw new Error("probe timeout");
      });
      expect(providerHostCapability()).toMatchObject({
        supported: false,
        reason: expect.stringContaining("probe timeout"),
      });
    });
  },
);

describe.skipIf(process.platform !== "win32")(
  "Windows process identity and named Job Objects",
  () => {
    const jobName = () => formatWindowsJobName("stage1", "test", randomUUID());

    function spawnWorker(source = "process.stdin.resume()", ipc = false) {
      const child = spawn(process.execPath, ["-e", source], {
        stdio: ipc
          ? ["ignore", "ignore", "ignore", "ipc"]
          : ["pipe", "ignore", "ignore"],
        detached: false,
        windowsHide: true,
      });
      const closed = once(child, "close");
      closed.catch(() => {});
      return {
        child,
        closed,
        async close() {
          if (child.exitCode === null && child.signalCode === null)
            child.kill();
          await closed;
        },
      };
    }

    function spawnLeader() {
      // libuv's own Job kills its direct non-detached children on parent
      // exit, with silent breakaway for their descendants. Use .NET to start
      // the final hidden process so only the provider Job controls its lifetime.
      const launch = `
        $ErrorActionPreference = 'Stop'
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $env:YA_JOB_FIXTURE_NODE
        $info.Arguments = '-e "setTimeout(() => {}, 60000)"'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $worker = [Diagnostics.Process]::Start($info)
        [Console]::WriteLine($worker.Id)
        $worker.Dispose()
      `;
      return spawnWorker(
        `
        const { spawn } = require('node:child_process');
        process.on('message', (message) => {
          if (message === 'exit') process.exit(0);
          const child = spawn(${JSON.stringify(windowsPowerShellPath())}, [
            '-NoProfile', '-NonInteractive', '-Command', ${JSON.stringify(launch)},
          ], {
            detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
            env: { ...process.env, YA_JOB_FIXTURE_NODE: process.execPath },
          });
          let stdout = '';
          child.stdout.setEncoding('utf8').on('data', (chunk) => {
            stdout += chunk;
            if (!stdout.includes('\\n')) return;
            if (!/^\\d+$/.test(stdout.trim())) process.exit(1);
            process.send(Number(stdout.trim()));
            child.stdout.destroy();
          });
          child.once('error', () => process.exit(1));
        });
      `,
        true,
      );
    }

    async function launchGrandchild(leader) {
      const message = once(leader, "message", {
        signal: AbortSignal.timeout(8_000),
      });
      leader.send("spawn");
      const [pid] = await message;
      expect(pid).toBeGreaterThan(0);
      return pid;
    }

    // Plan 213 recorded 5.2s for a cold Add-Type on this Windows host. These
    // tests may run a 20s startup plus several independent cold probes.
    const nativeTestTimeout = 40_000;

    it(
      "probes native Job capability before offering Windows hosting",
      () => {
        expect(
          formatWindowsJobName(
            "AB/cd-1234z",
            "AB!12CD34",
            "EF01-ba23-0123-aBcD-6789",
          ),
        ).toBe("Local\\ya-ph-abcd1234-ab12cd34-ef01ba230123abcd");
        expect(windowsProviderHostCapability()).toEqual({ supported: true });
        expect(providerHostCapability()).toEqual({ supported: true });
      },
      nativeTestTimeout,
    );

    it(
      "reads identical live identities across cold sync, cold async and warm probes",
      async () => {
        const manager = new WindowsJobManager();
        const worker = spawnWorker(
          "process.stdin.once('data', () => process.exit(259))",
        );
        try {
          await manager.start();
          const identity = captureProcessIdentity(worker.child.pid);
          expect(identity.startTime).toMatch(/^win32:\d+$/);
          await expect(isSameProviderProcess(identity)).resolves.toBe(true);
          await expect(
            manager.readProcessStartTime(worker.child.pid),
          ).resolves.toBe(identity.startTime);
          expect(processIdentityState(identity)).toBe("same");
          expect(
            processIdentityState({ ...identity, startTime: "win32:1" }),
          ).toBe("different");
          worker.child.stdin.end("exit");
          await expect(worker.closed).resolves.toEqual([259, null]);
          expect(processIdentityState(identity)).toBe("absent");
          await expect(
            manager.readProcessStartTime(worker.child.pid),
          ).resolves.toBeNull();
          const cancellation = new AbortController();
          const aborted = isSameProviderProcess(identity, cancellation.signal);
          cancellation.abort();
          await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
        } finally {
          await Promise.all([manager.close(), worker.close()]);
        }
      },
      nativeTestTimeout,
    );

    it(
      "reads the protected System process identity and detects a reused PID",
      async () => {
        const startTime = readWindowsProcessStartTime(4);
        expect(startTime).toMatch(/^win32:\d+$/);
        expect(processIdentityState({ pid: 4, startTime: "win32:1" })).toBe(
          "different",
        );
        await expect(
          isSameProviderProcess({ pid: 4, startTime }),
        ).resolves.toBe(true);
      },
      nativeTestTimeout,
    );

    it("fails closed on malformed identity output and timeout", () => {
      vi.stubEnv("LOCALAPPDATA", undefined);
      for (const output of ["not JSON", '"win32:18446744073709551616"']) {
        vi.mocked(execFileSync).mockReturnValueOnce(output);
        expect(() =>
          processIdentityState({ pid: process.pid, startTime: "win32:1" }),
        ).toThrow("Ambiguous process");
      }
      vi.mocked(execFileSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("probe timed out"), {
          code: "ETIMEDOUT",
        });
      });
      expect(() =>
        processIdentityState({ pid: process.pid, startTime: "win32:1" }),
      ).toThrow("probe timed out");
      expect(execFileSync).toHaveBeenLastCalledWith(
        windowsPowerShellPath(),
        expect.arrayContaining(["-NoLogo", "-NoProfile", "-NonInteractive"]),
        expect.objectContaining({
          timeout: 15_000,
          maxBuffer: 4 * 1024,
          windowsHide: true,
          env: expect.objectContaining({
            LOCALAPPDATA: tmpdir(),
            PSModuleAnalysisCachePath: join(
              tmpdir(),
              "ya-ps-module-analysis-cache",
            ),
          }),
        }),
      );
    });

    it("rejects POSIX group checks on Windows", () => {
      const target = {
        processGroupId: process.pid,
        leaderStartTime: "win32:1",
      };
      expect(() => processGroupAlive(target.processGroupId)).toThrow(
        "POSIX process groups",
      );
      expect(() => processGroupIdentityState(target)).toThrow(
        "POSIX process groups",
      );
      expect(() => isOwnedProcessGroupAlive(target)).toThrow(
        "POSIX process groups",
      );
    });

    it(
      "discards an unarmed Job without terminating its member",
      async () => {
        const manager = new WindowsJobManager();
        const worker = spawnWorker();
        const name = jobName();
        try {
          await manager.start();
          const assignment = await manager.createAndAssignUnarmed(
            name,
            worker.child.pid,
          );
          expect(assignment).toEqual({
            jobName: name,
            startTime: readProcessStartTime(worker.child.pid),
          });
          expect(manager.isJobAlive(name)).toBe(true);
          await expect(
            manager.createAndAssignUnarmed(name, worker.child.pid),
          ).rejects.toThrow("already exists");
          await manager.discardUnarmed(name);
          expect(manager.isJobAlive(name)).toBe(false);
          await expect(
            manager.readProcessStartTime(worker.child.pid),
          ).resolves.toBe(assignment.startTime);
        } finally {
          await Promise.all([manager.close(), worker.close()]);
        }
      },
      nativeTestTimeout,
    );

    it(
      "tracks and reaps a grandchild after the armed Job's leader exits",
      async () => {
        const manager = new WindowsJobManager();
        const leader = spawnLeader();
        const name = jobName();
        try {
          await manager.start();
          await manager.createAndAssignUnarmed(name, leader.child.pid);
          await manager.armKillOnClose(name);
          await expect(manager.discardUnarmed(name)).rejects.toThrow(
            "Cannot discard armed Windows Job",
          );
          const pid = await launchGrandchild(leader.child);
          const startTime = await manager.readProcessStartTime(pid);
          expect(startTime).toMatch(/^win32:\d+$/);
          leader.child.send("exit");
          await expect(leader.closed).resolves.toEqual([0, null]);
          expect(manager.isJobAlive(name)).toBe(true);
          await expect(manager.queryJobPids(name)).resolves.toContain(pid);
          await manager.terminateJob(name);
          expect(manager.isJobAlive(name)).toBe(false);
          await expect.poll(() => manager.readProcessStartTime(pid)).toBeNull();
          expect(processIdentityState({ pid, startTime })).toBe("absent");
        } finally {
          await Promise.all([manager.close(), leader.close()]);
        }
      },
      nativeTestTimeout,
    );

    it(
      "clears cached liveness on an unsolicited IOCP empty notification",
      async () => {
        const manager = new WindowsJobManager();
        const worker = spawnWorker();
        const name = jobName();
        try {
          await manager.start();
          await manager.createAndAssignUnarmed(name, worker.child.pid);
          await manager.armKillOnClose(name);
          expect(manager.isJobAlive(name)).toBe(true);
          worker.child.stdin.end();
          await expect(worker.closed).resolves.toEqual([0, null]);
          await expect.poll(() => manager.isJobAlive(name)).toBe(false);
          await expect(manager.queryJobPids(name)).resolves.toEqual([]);
        } finally {
          await Promise.all([manager.close(), worker.close()]);
        }
      },
      nativeTestTimeout,
    );

    it(
      "reaps an armed worker tree and reports unexpected loss when the helper is killed",
      async () => {
        const manager = new WindowsJobManager();
        const leader = spawnLeader();
        const name = jobName();
        const unexpectedExit = vi.fn();
        manager.onUnexpectedExit(unexpectedExit);
        try {
          await manager.start();
          const helper = vi.mocked(spawn).mock.results.at(-1).value;
          await manager.createAndAssignUnarmed(name, leader.child.pid);
          await manager.armKillOnClose(name);
          const pid = await launchGrandchild(leader.child);
          const startTime = await manager.readProcessStartTime(pid);
          expect(startTime).toMatch(/^win32:\d+$/);
          await expect(manager.queryJobPids(name)).resolves.toEqual(
            expect.arrayContaining([leader.child.pid, pid]),
          );
          expect(helper.kill()).toBe(true);
          await expect(manager.readProcessStartTime(pid)).rejects.toThrow();
          await leader.closed;
          expect(unexpectedExit).toHaveBeenCalledExactlyOnceWith(
            expect.any(Error),
          );
          expect(manager.isJobAlive(name)).toBe(false);
          expect(processIdentityState({ pid, startTime })).toBe("absent");
        } finally {
          await Promise.all([manager.close(), leader.close()]);
        }
      },
      nativeTestTimeout,
    );

    it(
      "opens and reaps a live named Job from a separate helper and tolerates absence",
      async () => {
        const manager = new WindowsJobManager();
        const worker = spawnWorker();
        const name = jobName();
        const missing = jobName();
        try {
          await manager.start();
          await manager.createAndAssignUnarmed(name, worker.child.pid);
          await manager.armKillOnClose(name);
          await expect(isNamedWindowsJobAlive(name)).resolves.toBe(true);
          await terminateNamedWindowsJob(name);
          await worker.closed;
          await expect.poll(() => manager.isJobAlive(name)).toBe(false);
          await expect(isNamedWindowsJobAlive(name)).resolves.toBe(false);
          await expect(isNamedWindowsJobAlive(missing)).resolves.toBe(false);
          await expect(
            terminateNamedWindowsJob(missing),
          ).resolves.toBeUndefined();
        } finally {
          await Promise.all([manager.close(), worker.close()]);
        }
      },
      nativeTestTimeout,
    );
  },
);

describe.skipIf(process.platform !== "win32")(
  "Windows provider host storage",
  () => {
    const user = "S-1-5-21-1-2-3-1001";
    const allow = (sid) => ({ type: "AccessAllowed", sid });
    const everyone = "S-1-1-0";

    async function withDirectory(run) {
      const root = await mkdtemp(join(tmpdir(), "ya-win-storage-"));
      try {
        await run(root);
      } finally {
        resetVerifiedWindowsDirectories();
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }

    /** Holds a file open without sharing until released or `ms` elapses. */
    async function holdExclusively(path, ms) {
      const holder = spawn(
        windowsPowerShellPath(),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$file = [IO.File]::Open($env:YA_HELD_FILE, 'Open', 'Read', 'None')
           [Console]::WriteLine('held')
           Start-Sleep -Milliseconds ${ms}
           $file.Dispose()`,
        ],
        {
          env: { ...process.env, YA_HELD_FILE: path },
          stdio: ["ignore", "pipe", "inherit"],
          windowsHide: true,
        },
      );
      const closed = once(holder, "close");
      await once(holder.stdout, "data", { signal: AbortSignal.timeout(8_000) });
      return async () => {
        holder.kill();
        await closed;
      };
    }

    it("races cold identity reads and private directory creation without compiling", async () => {
      await withDirectory(async (root) => {
        const appData = join(root, "local");
        ensurePrivateWindowsDirectory(appData);
        vi.stubEnv("LOCALAPPDATA", appData);
        const directory = join(appData, "a 'shared' host");
        const probe = `
          import { assertPrivateWindowsStorage, ensurePrivateWindowsDirectory }
            from "${new URL("../../../../scripts/provider-windows-process.mjs", import.meta.url).href}";
          ensurePrivateWindowsDirectory(process.argv[1]);
          assertPrivateWindowsStorage(process.argv[1], [], { fresh: true });
        `;
        const create = () =>
          promisify(execFile)(
            process.execPath,
            ["--input-type=module", "-e", probe, directory],
            { windowsHide: true },
          );
        const [first, second] = await Promise.all([
          readWindowsProcessStartTimeAsync(process.pid),
          readWindowsProcessStartTimeAsync(process.pid),
          create(),
          create(),
        ]);
        expect(first).toMatch(/^win32:\d+$/);
        expect(second).toBe(first);
        expect(readWindowsProcessStartTime(process.pid)).toBe(first);
        expect(await readdir(appData)).toEqual(["a 'shared' host"]);
        const input = vi.mocked(execFileSync).mock.calls[0][2].input;
        expect(Buffer.from(input, "base64").toString()).not.toMatch(
          /icacls|Convert(To|From)-Json|Add-Type/i,
        );
      });
    }, 40_000);

    it("shares one authenticated image and rejects tampering, shared ACLs and junctions", async () => {
      await withDirectory(async (root) => {
        const appData = join(root, "local");
        ensurePrivateWindowsDirectory(appData);
        vi.stubEnv("LOCALAPPDATA", appData);
        const cache = join(appData, "yep-anywhere-provider-interop");
        const name = formatWindowsJobName("cache", "test", randomUUID());
        expect(
          await Promise.all([
            isNamedWindowsJobAlive(name),
            isNamedWindowsJobAlive(name),
          ]),
        ).toEqual([false, false]);
        const images = async () =>
          (await readdir(cache)).filter((file) => file.endsWith(".dll.dpapi"));
        const files = await images();
        expect(files).toHaveLength(1);
        const image = join(cache, files[0]);
        const bytes = await readFile(image);

        // Replay a real cold probe with compilation disabled. A successful
        // fallback must not masquerade as a cache hit (or vice versa).
        expect(windowsProviderHostCapability()).toEqual({ supported: true });
        const [exe, args, options] = vi.mocked(execFileSync).mock.calls.at(-1);
        const script = Buffer.from(options.input, "base64").toString();
        function run(source) {
          return execFileSync(exe, args, {
            ...options,
            input: `${Buffer.from(source).toString("base64")}\n`,
          }).trim();
        }
        // A non-elevated account cannot assign arbitrary owners on disk.
        // Substitute only the owner of each real descriptor read by the probe.
        const withOwner = (sid, condition = "$true") =>
          script.replace(
            /\$raw = .*RawSecurityDescriptor.*/,
            `$&\n  if (${condition}) { $raw.Owner = [Security.Principal.SecurityIdentifier]::new('${sid}') }`,
          );
        const cached = (source = script) =>
          run("function Add-Type { throw 'cache miss' }\n" + source);
        expect(cached()).toMatch(/verified$/);
        expect(cached(withOwner("S-1-5-32-544"))).toMatch(/verified$/);
        expect(cached(withOwner("S-1-5-18"))).toMatch(/verified$/);
        expect(() => cached(withOwner(everyone, "!$directory"))).toThrow(
          "cache miss",
        );
        expect(
          run(
            withOwner("S-1-5-32-544").replace(
              "class YaWindowsJobs",
              "class /* v2 */ YaWindowsJobs",
            ),
          ),
        ).toMatch(/verified$/);
        const versions = await images();
        expect(versions).toHaveLength(2);
        const other = versions.find((file) => file !== files[0]);
        await writeFile(image, await readFile(join(cache, other)));
        expect(cached).toThrow("cache miss");
        await expect(isNamedWindowsJobAlive(name)).resolves.toBe(false);
        await writeFile(image, bytes);

        const moved = join(appData, "moved");
        await rename(cache, moved);
        await symlink(moved, cache, "junction");
        expect(cached).toThrow("cache miss");
        await rm(cache);
        await rename(moved, cache);
        execFileSync("icacls.exe", [image, "/grant", `*${everyone}:R`]);
        expect(cached).toThrow("cache miss");
        execFileSync("icacls.exe", [image, "/remove:g", `*${everyone}`]);
        expect(cached()).toMatch(/verified$/);
        execFileSync("icacls.exe", [cache, "/grant", `*${everyone}:R`]);
        expect(cached).toThrow("cache miss");
        await expect(isNamedWindowsJobAlive(name)).resolves.toBe(false);
      });
    }, 40_000);

    it("accepts only this user, SYSTEM and Administrators", () => {
      const access = {
        reparsePoint: false,
        owner: user,
        rules: [allow(user), allow("S-1-5-18"), allow("S-1-5-32-544")],
      };
      const accepts = (change) =>
        isPrivateWindowsAccess(user, { ...access, ...change });
      expect(accepts({})).toBe(true);
      expect(accepts({ owner: "S-1-5-32-544" })).toBe(true);
      expect(
        accepts({ rules: [{ type: "AccessDenied", sid: everyone }] }),
      ).toBe(true);
      expect(accepts({ owner: everyone })).toBe(false);
      expect(accepts({ reparsePoint: true })).toBe(false);
      expect(accepts({ rules: null })).toBe(false);
      expect(accepts({ rules: [allow(user), allow(everyone)] })).toBe(false);
      expect(
        accepts({ rules: [allow(user), { type: "AccessDenied", sid: user }] }),
      ).toBe(false);
      expect(
        accepts({ rules: [{ type: "AccessAllowedCallback", sid: user }] }),
      ).toBe(false);
    });

    it("creates owner-only storage and refuses, without repair, what others can reach", async () => {
      await withDirectory(async (root) => {
        const directory = join(root, "it’s a host");
        ensurePrivateProviderHostDirectory(directory);
        const tokenPath = join(directory, "token");
        const token = createProviderHostToken(tokenPath);
        expect(readProviderHostToken(tokenPath)).toBe(token);
        expect(await readdir(root)).toEqual(["it’s a host"]);

        // The directory stays verified, but a trust decision reads the file.
        execFileSync("icacls.exe", [tokenPath, "/grant", `*${everyone}:R`]);
        expect(() => readProviderHostToken(tokenPath)).toThrow("not private");

        resetVerifiedWindowsDirectories();
        await assertPrivateWindowsStorageAsync(directory, [tokenPath]);

        const insecure = join(root, "insecure");
        await mkdir(insecure);
        execFileSync("icacls.exe", [insecure, "/grant", `*${everyone}:R`]);
        await expect(
          assertPrivateWindowsStorageAsync(insecure),
        ).rejects.toThrow("not private");
        const rules = () => String(execFileSync("icacls.exe", [insecure]));
        const before = rules();
        expect(() => ensurePrivateProviderHostDirectory(insecure)).toThrow(
          "not private",
        );
        expect(rules()).toBe(before);

        // A junction needs no privilege, unlike a symbolic link.
        const link = join(root, "link");
        await symlink(directory, link, "junction");
        expect(() => ensurePrivateProviderHostDirectory(link)).toThrow(
          "not a directory",
        );
        await expect(assertPrivateWindowsStorageAsync(link)).rejects.toThrow(
          "not a directory",
        );
        ensurePrivateProviderHostDirectory(join(directory, "nested"));
        expect(() =>
          ensurePrivateProviderHostDirectory(join(link, "nested")),
        ).toThrow("passes through a link");
      });
    }, 40_000);

    it("waits out a briefly held file and keeps the old one when it stays held", async () => {
      await withDirectory(async (root) => {
        const directory = join(root, "host");
        const tokenPath = join(directory, "token");
        const first = createProviderHostToken(tokenPath);

        let release = await holdExclusively(tokenPath, 60_000);
        try {
          expect(() => createProviderHostToken(tokenPath)).toThrow(
            /EPERM|EBUSY|EACCES/,
          );
        } finally {
          await release();
        }
        expect(readProviderHostToken(tokenPath)).toBe(first);
        expect(await readdir(directory)).toEqual(["token"]);

        release = await holdExclusively(tokenPath, 400);
        try {
          const second = createProviderHostToken(tokenPath);
          expect(readProviderHostToken(tokenPath)).toBe(second);
        } finally {
          await release();
        }
      });
    }, 40_000);

    it("takes over a lock whose PID was reused and never a live or malformed one", async () => {
      await withDirectory(async (root) => {
        const paths = resolveProviderHostPaths({
          YEP_PROVIDER_HOST_RUNTIME_DIR: join(root, "host"),
        });
        const owner = captureProcessIdentity();
        const release = acquireProviderHostLock(paths, owner);
        expect(() => acquireProviderHostLock(paths, owner)).toThrow(
          "already starting or running",
        );
        // A release must not remove a lock that now belongs to someone else.
        const reused = `${JSON.stringify({ ...owner, startTime: "win32:1" })}\n`;
        await writeFile(paths.lockPath, reused);
        release();
        expect(await readFile(paths.lockPath, "utf8")).toBe(reused);

        acquireProviderHostLock(paths, owner)();
        expect(await readdir(dirname(paths.lockPath))).toEqual([]);

        await writeFile(
          paths.lockPath,
          `${JSON.stringify({ ...owner, startTime: "unknown" })}\n`,
        );
        expect(() => acquireProviderHostLock(paths, owner)).toThrow(
          "PID identity is ambiguous",
        );
      });
    }, 40_000);
  },
);
