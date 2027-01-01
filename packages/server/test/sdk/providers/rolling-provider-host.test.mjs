import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureProcessIdentity,
  createProviderHostToken,
  ensurePrivateProviderHostDirectory,
  inspectRollingProviderHost,
  readProviderHostDescriptor,
  removeDeadRollingSlot,
  requestProviderHost,
  resolveRollingSlotPaths,
  writeProviderHostDescriptor,
} from "../../../../../scripts/provider-runtime-discovery.mjs";
import { ProviderRuntimeHost } from "../../../../../scripts/provider-runtime-host.mjs";

const project = fileURLToPath(
  new URL("../../../../../", import.meta.url),
).slice(0, -1);
const inspect = { expectedProjectRoot: project };
const auth = { token: "test", protocolVersion: 3 };
let root;
let paths;
function host(options = {}) {
  return new ProviderRuntimeHost({
    ...paths,
    ...auth,
    rolling: true,
    ...options,
  });
}

describe.skipIf(process.platform !== "linux")("rolling provider host", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "roll-"));
    paths = resolveRollingSlotPaths(root, "r-11223344");
    ensurePrivateProviderHostDirectory(paths.runtimeDir);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects path traversal and overlong worker sockets before spawn", () => {
    expect(() => resolveRollingSlotPaths(root, "../r-11223344")).toThrow(
      "Invalid",
    );
    expect(() =>
      resolveRollingSlotPaths(join(root, "z".repeat(79)), "r-11223344"),
    ).toThrow("exceeds 107 bytes");
  });

  it.each([{ headless: false }, { headless: true }])(
    "rejects rolling wrapper IPC launches with headless=$headless",
    async ({ headless }) => {
      const args = headless ? ["--headless"] : [];
      const child = spawn(
        process.execPath,
        [
          join(project, "scripts/provider-runtime-host.mjs"),
          ...args,
          "--rolling",
        ],
        {
          env: {
            ...process.env,
            YEP_PROVIDER_HOST_RUNTIME_DIR: paths.runtimeDir,
            YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
          },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        },
      );
      let message = "";
      child.stderr.on("data", (chunk) => {
        message += chunk;
      });
      try {
        expect(await once(child, "exit")).toEqual([1, null]);
        expect(message).toContain(
          "--rolling requires --headless without wrapper IPC",
        );
      } finally {
        if (child.exitCode === null) child.kill();
      }
    },
  );

  it("rejects retirement on ordinary hosts and drains a launch blocked on admission", async () => {
    const retire = { ...auth, op: "retire" };
    await expect(
      host({ rolling: false }).handleRequest(retire),
    ).rejects.toThrow("Only rolling");
    const exit = vi.fn();
    const owner = host({ onIdleExit: exit });
    const admission = Promise.withResolvers();
    owner.memoryBudget.reserve = () => admission.promise;
    const launch = owner.launch({
      auxiliaryOwned: true,
      providerName: "claude",
      projectPath: root,
    });
    expect(await owner.handleRequest({ ...auth, op: "status" })).toMatchObject({
      activeLaunchCount: 1,
      rolling: true,
    });
    await expect(
      owner.handleRequest({ ...retire, token: "bad" }),
    ).rejects.toThrow("Unauthorized");
    expect(await owner.handleRequest(retire)).toEqual({
      retired: true,
      exiting: false,
    });
    for (const op of ["launch", "launchOrClaim"]) {
      await expect(owner.handleRequest({ ...auth, op })).rejects.toMatchObject({
        outcome: "host_retired",
      });
    }
    expect(exit).not.toHaveBeenCalled();
    admission.reject(new Error("refused"));
    await expect(launch).rejects.toThrow("refused");
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).toHaveBeenCalledOnce();
  });

  it("counts closing workers, retained groups, project service and pending turns until release", async () => {
    const exit = vi.fn();
    const owner = host({ onIdleExit: exit });
    owner.runtimes.set("worker", { state: "closing" });
    owner.turnLedger.submissions.set("turn", { state: "pending" });
    owner.projectServices.child = {};
    owner.retainedProcessGroups.set(2147483646, { processGroupId: 2147483646 });
    expect(await owner.handleRequest({ ...auth, op: "status" })).toMatchObject({
      closingRuntimeCount: 1,
      retainedGroupCount: 1,
      activeSessionTurnCount: 1,
      projectServiceWorker: true,
    });
    expect((await owner.handleRequest({ ...auth, op: "retire" })).exiting).toBe(
      false,
    );
    owner.runtimes.clear();
    owner.projectServices.child = null;
    owner.projectServices.releaseGroup(2147483646);
    expect(owner.isTrulyIdle()).toBe(false);
    owner.turnLedger.submissions.get("turn").state = "terminal";
    owner.turnLedger.onTerminal(null, "failed");
    await new Promise((resolve) => setImmediate(resolve));
    expect(exit).toHaveBeenCalledOnce();
  });

  it("gives an orphan a fresh minute after registration closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const exit = vi.fn();
    const owner = host({ onIdleExit: exit });
    await owner.start();
    try {
      vi.advanceTimersByTime(59_999);
      expect(exit).not.toHaveBeenCalled();
      await requestProviderHost(
        { ...paths, ...auth },
        { op: "registerServer", generation: "new" },
      );
      expect(owner.orphanTimer).toBeUndefined();
      while (owner.registeredServers.size)
        await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(59_999);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith("orphaned rolling host");
    } finally {
      await owner.shutdown();
    }
  });

  it("adopts a real host across worker and wrapper drift and removes only the retired slot", async () => {
    const child = spawn(
      process.execPath,
      [
        join(project, "scripts/provider-runtime-host.mjs"),
        "--headless",
        "--rolling",
      ],
      {
        env: {
          ...process.env,
          YEP_PROVIDER_HOST_RUNTIME_DIR: paths.runtimeDir,
          YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
        },
        stdio: "inherit",
      },
    );
    const done = once(child, "exit");
    try {
      await expect
        .poll(() => existsSync(paths.descriptorPath), { timeout: 10000 })
        .toBe(true);
      const descriptor = readProviderHostDescriptor(paths);
      Object.assign(descriptor.sourceIdentity, {
        launcherSha256: "old",
        workerSha256: "old",
      });
      writeProviderHostDescriptor(paths, descriptor);
      expect(
        (await inspectRollingProviderHost(paths, { expectedProjectRoot: root }))
          .state,
      ).toBe("incompatible");
      const result = await inspectRollingProviderHost(paths, inspect);
      expect(result.state).toBe("available");
      expect(
        await requestProviderHost(
          { ...paths, token: result.token, protocolVersion: 3 },
          { op: "retire" },
        ),
      ).toEqual({ retired: true, exiting: true });
      expect(await done).toEqual([0, null]);
      expect(existsSync(paths.runtimeDir)).toBe(false);
      expect(existsSync(root)).toBe(true);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await done;
    }
    // Starts and stops a real host. 24 CI runs to 2027-01-01 passed in
    // 2104-4626ms or were killed at vitest's 5000ms default (three of them);
    // this host takes about 800ms.
  }, 20_000);

  it("never reaps a slow owner and recognizes a previous home-scoped boot", async () => {
    vi.stubEnv("HOME", root);
    const dir = join(root, ".yep-anywhere/provider-host/r-abcdef12");
    paths = {
      ...paths,
      runtimeDir: dir,
      descriptorPath: join(dir, "host.json"),
      tokenPath: join(dir, "token"),
      controlSocketPath: join(dir, "control.sock"),
      lockPath: join(dir, "host.lock"),
    };
    ensurePrivateProviderHostDirectory(paths.runtimeDir);
    const publish = (owner) =>
      writeProviderHostDescriptor(paths, {
        owner,
        descriptorId: "test",
        buildIdentity: "test",
        features: [],
        sourceIdentity: { projectRoot: project },
        startedAt: new Date().toISOString(),
        hostProtocolVersion: 3,
        tokenFilePath: paths.tokenPath,
        controlSocketPath: paths.controlSocketPath,
      });
    publish(captureProcessIdentity());
    createProviderHostToken(paths.tokenPath);
    const server = createServer((socket) => socket.resume());
    server.listen(paths.controlSocketPath);
    await once(server, "listening");
    try {
      const slow = await inspectRollingProviderHost(paths, {
        ...inspect,
        timeoutMs: 20,
      });
      expect(slow.state).toBe("unresponsive-live");
      expect(slow.descriptor.linuxHostScope.bootId).toBeTruthy();
      expect(existsSync(paths.descriptorPath)).toBe(true);
      slow.descriptor.linuxHostScope.bootId =
        "11111111-1111-1111-1111-111111111111";
      writeFileSync(paths.descriptorPath, JSON.stringify(slow.descriptor));
      expect((await inspectRollingProviderHost(paths, inspect)).state).toBe(
        "dead-owner",
      );
      publish({ pid: 2147483646, startTime: "absent" });
      const dead = await inspectRollingProviderHost(paths, inspect);
      expect(dead.state).toBe("dead-owner");
      removeDeadRollingSlot(paths, dead.descriptor);
      expect(existsSync(paths.runtimeDir)).toBe(false);
    } finally {
      server.close();
    }
  });
});
