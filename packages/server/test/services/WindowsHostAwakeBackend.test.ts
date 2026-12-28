import assert from "node:assert/strict";
import {
  ChildProcess,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostAwakeUnsupportedError } from "../../src/services/host-awake/HostAwakeBackend.js";
import {
  WINDOWS_HELPER_START_TIMEOUT_MS,
  WINDOWS_HOST_AWAKE_BOOTSTRAP_COMMAND,
  WINDOWS_HOST_AWAKE_HELPER_SOURCE,
  WindowsHostAwakeBackend,
} from "../../src/services/host-awake/WindowsHostAwakeBackend.js";

vi.mock("node:child_process", { spy: true });

type PipedChild = ChildProcessWithoutNullStreams & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

function fakeChild(onInput: (child: PipedChild) => void): PipedChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams["stdio"] = [
    stdin,
    stdout,
    stderr,
    null,
    null,
  ];
  const child = Object.assign(new ChildProcess(), {
    stdin,
    stdout,
    stderr,
    stdio,
    kill: vi.fn(() => {
      child.emit("exit", 0, null);
      return true;
    }),
  });
  stdin.once("finish", () => queueMicrotask(() => onInput(child)));
  return child;
}

describe("WindowsHostAwakeBackend", () => {
  const spawnProcess = vi.mocked(spawn);

  afterEach(() => {
    vi.restoreAllMocks();
    spawnProcess.mockReset();
  });

  it("parses the complete stdin helper without policy bypass or script files", async () => {
    let helperSource = "";
    spawnProcess.mockImplementationOnce(() =>
      fakeChild((process) => {
        helperSource = process.stdin.read()?.toString() ?? "";
        process.stdout.write(
          `${JSON.stringify({
            kind: "snapshot",
            hasInternalBattery: false,
            powerSource: "external",
            powerObservedAt: 123,
          })}\n`,
        );
        process.emit("exit", 0, null);
      }),
    );
    const backend = new WindowsHostAwakeBackend({
      powershellPath: "C:\\Windows\\powershell.exe",
      parentPid: 1234,
    });

    await expect(backend.probe()).resolves.toMatchObject({
      hasInternalBattery: false,
      powerSource: "external",
    });

    const [call] = spawnProcess.mock.calls;
    assert(call, "Expected a PowerShell spawn");
    const [executable, args, options] = call;
    expect(executable).toBe("C:\\Windows\\powershell.exe");
    expect(args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      WINDOWS_HOST_AWAKE_BOOTSTRAP_COMMAND,
    ]);
    expect(args).not.toContain("-ExecutionPolicy");
    expect(args).not.toContain("-File");
    expect(options).toMatchObject({ windowsHide: true });
    expect(helperSource).toBe(WINDOWS_HOST_AWAKE_HELPER_SOURCE);
    expect(WINDOWS_HOST_AWAKE_HELPER_SOURCE).not.toMatch(/add-type/i);
    expect(WINDOWS_HOST_AWAKE_HELPER_SOURCE).not.toMatch(/convertto-json/i);
  });

  it("maps Constrained Language Mode and policy failures to unsupported", async () => {
    const policyErrors = [
      "Cannot invoke method. Method invocation is supported only on core types in this language mode.",
      "ConstrainedLanguage mode blocked script execution",
      "AppLocker prevented execution of the helper",
      "DefineDynamicAssembly is blocked by host policy",
      "Add-Type is not allowed in this environment",
      "Windows Application Control policy blocked the operation",
    ];
    const backend = new WindowsHostAwakeBackend({
      powershellPath: "C:\\Windows\\powershell.exe",
    });

    for (const stderrMessage of policyErrors) {
      spawnProcess.mockImplementationOnce(() =>
        fakeChild((child) => {
          child.stderr.write(`${stderrMessage}\n`);
          child.emit("exit", 1, null);
        }),
      );
      await expect(backend.probe()).rejects.toThrow(HostAwakeUnsupportedError);

      spawnProcess.mockImplementationOnce(() =>
        fakeChild((child) => {
          child.stderr.write(`${stderrMessage}\n`);
          child.emit("exit", 1, null);
        }),
      );
      await expect(backend.probe()).rejects.toThrow(
        "Windows application policy blocked the required power APIs",
      );
    }

    spawnProcess.mockImplementationOnce(() =>
      fakeChild((child) => {
        child.stderr.write("Unexpected failure\n");
        child.emit("exit", 1, null);
      }),
    );
    await expect(backend.probe()).rejects.toThrow(
      "Windows PowerShell power APIs are unavailable",
    );
  });

  it.skipIf(process.platform !== "win32")(
    "executes the real Windows PowerShell probe",
    async () => {
      const startedAt = performance.now();
      const probe = new WindowsHostAwakeBackend().probe();
      const child = spawnProcess.mock.results.at(-1)?.value;
      let stderr = "";
      child?.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4096);
      });
      const snapshot = await probe.catch((error: unknown) => {
        const elapsedMs = Math.round(performance.now() - startedAt);
        throw new Error(
          `Windows power probe failed after ${elapsedMs} ms. PowerShell stderr: ${stderr.trim() || "(empty)"}`,
          { cause: error },
        );
      });

      expect([true, false, "unknown"]).toContain(snapshot.hasInternalBattery);
      expect(["battery", "external", "unknown"]).toContain(
        snapshot.powerSource,
      );
      expect(snapshot.powerObservedAt).toBeGreaterThan(0);
    },
    WINDOWS_HELPER_START_TIMEOUT_MS + 5_000,
  );

  it.skipIf(process.platform !== "win32")(
    "acquires, clears, and releases a real Windows power request without Add-Type",
    async () => {
      const onStatus = vi.fn();
      const startedAt = performance.now();
      const acquirePromise = new WindowsHostAwakeBackend().acquire(
        { mode: "idle", batteryFloorPercent: 10 },
        onStatus,
      );
      const liveChild = spawnProcess.mock.results.at(-1)?.value as
        | ChildProcessWithoutNullStreams
        | undefined;
      let liveStderr = "";
      liveChild?.stderr?.on("data", (chunk: Buffer) => {
        liveStderr = (liveStderr + chunk.toString()).slice(-4096);
      });
      const lease = await acquirePromise.catch((error: unknown) => {
        const elapsedMs = Math.round(performance.now() - startedAt);
        throw new Error(
          `Windows power acquire failed after ${elapsedMs} ms. PowerShell stderr: ${liveStderr.trim() || "(empty)"}`,
          { cause: error },
        );
      });
      try {
        expect(["active", "paused-low-battery"]).toContain(
          lease.status().state,
        );
        expect(lease.status().powerObservedAt).toBeGreaterThan(0);
      } finally {
        await lease.release();
      }
      if (
        liveChild &&
        liveChild.exitCode === null &&
        liveChild.signalCode === null
      ) {
        await new Promise<void>((resolve) =>
          liveChild.once("exit", () => resolve()),
        );
      }
      expect(
        liveChild?.exitCode !== null || liveChild?.signalCode !== null,
      ).toBe(true);
      expect(onStatus).not.toHaveBeenCalled();

      // Verify parent-exit path runs PowerClearRequest, CloseHandle, and FreeHGlobal cleanly.
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const watchedParent = spawn(
        process.execPath,
        ["-e", "process.stdin.resume()"],
        {
          stdio: ["pipe", "ignore", "ignore"],
          windowsHide: true,
        },
      );
      let watchedLease: Awaited<
        ReturnType<WindowsHostAwakeBackend["acquire"]>
      > | null = null;
      try {
        assert(watchedParent.pid, "Expected watched parent PID");
        const parentAcquire = new WindowsHostAwakeBackend({
          parentPid: watchedParent.pid,
        }).acquire({ mode: "idle", batteryFloorPercent: 10 }, vi.fn());
        const watchedHelper = spawnProcess.mock.results.at(-1)?.value as
          | ChildProcessWithoutNullStreams
          | undefined;
        assert(watchedHelper, "Expected PowerShell helper child");
        let watchedStderr = "";
        watchedHelper.stderr.on("data", (chunk: Buffer) => {
          watchedStderr = (watchedStderr + chunk.toString()).slice(-4096);
        });
        const helperExit = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => {
          watchedHelper.once("exit", (code, signal) =>
            resolve({ code, signal }),
          );
        });

        watchedLease = await parentAcquire;
        expect(["active", "paused-low-battery"]).toContain(
          watchedLease.status().state,
        );

        watchedParent.stdin.end();
        const result = await helperExit;
        expect(result).toEqual({ code: 0, signal: null });
        expect(watchedStderr.trim()).toBe("");
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        if (
          watchedParent.exitCode === null &&
          watchedParent.signalCode === null
        ) {
          watchedParent.kill();
        }
        await watchedLease?.release();
        warn.mockRestore();
      }
    },
    WINDOWS_HELPER_START_TIMEOUT_MS + 10_000,
  );

  it("owns a PID-bound SystemRequired request and releases its helper", async () => {
    const child = fakeChild((process) => {
      process.stdout.write(
        `${JSON.stringify({
          kind: "status",
          state: "active",
          hasInternalBattery: true,
          powerSource: "battery",
          batteryPercent: 80,
          powerObservedAt: 456,
        })}\n`,
      );
    });
    spawnProcess.mockReturnValueOnce(child);
    const backend = new WindowsHostAwakeBackend({
      powershellPath: "powershell.exe",
      parentPid: 9876,
    });

    const lease = await backend.acquire(
      { mode: "idle", batteryFloorPercent: 10 },
      vi.fn(),
    );

    expect(lease.status()).toMatchObject({
      state: "active",
      batteryPercent: 80,
    });
    const [call] = spawnProcess.mock.calls;
    assert(call, "Expected a PowerShell spawn");
    const [, , options] = call;
    expect(options.env).toMatchObject({
      YEP_HOST_AWAKE_PROBE_ONLY: "0",
      YEP_HOST_AWAKE_PARENT_PID: "9876",
      YEP_HOST_AWAKE_FLOOR_PERCENT: "10",
    });
    expect(WINDOWS_HOST_AWAKE_HELPER_SOURCE).toContain(
      "PowerRequestSystemRequired",
    );
    expect(WINDOWS_HOST_AWAKE_HELPER_SOURCE).not.toContain(
      "PowerRequestDisplayRequired",
    );

    await lease.release();
    expect(child.kill).toHaveBeenCalled();
  });

  it("reports an unexpected helper failure once without restarting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onStatus = vi.fn();
    const child = fakeChild((process) => {
      process.stdout.write(
        `${JSON.stringify({
          kind: "status",
          state: "active",
          hasInternalBattery: false,
          powerSource: "external",
          powerObservedAt: 456,
        })}\n`,
      );
    });
    spawnProcess.mockReturnValueOnce(child);
    const backend = new WindowsHostAwakeBackend({
      powershellPath: "powershell.exe",
    });
    const lease = await backend.acquire(
      { mode: "idle", batteryFloorPercent: 10 },
      onStatus,
    );

    child.emit("error", new Error("helper failed"));
    child.emit("exit", 1, null);

    expect(onStatus).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({ state: "error" }),
    );
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await lease.release();
    warn.mockRestore();
  });
});
