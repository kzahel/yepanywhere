import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, globalAgent } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceBridgeService } from "../../src/device/DeviceBridgeService.js";

type DeviceBridgeOverrides = {
  activeBinaryPath?: DeviceBridgeService["activeBinaryPath"];
  available?: DeviceBridgeService["available"];
  downloadAndroidServerAPK?: DeviceBridgeService["downloadAndroidServerAPK"];
  downloadBinary?: DeviceBridgeService["downloadBinary"];
  ensureAndroidServerAPK?: DeviceBridgeService["ensureAndroidServerAPK"];
  ensureStarted?: DeviceBridgeService["ensureStarted"];
  findBinaryCandidate?: DeviceBridgeService["findBinaryCandidate"];
  killStaleProcesses?: DeviceBridgeService["killStaleProcesses"];
  getInstalledBinaryVersion?: DeviceBridgeService["getInstalledBinaryVersion"];
  ipcToken?: DeviceBridgeService["ipcToken"];
  port?: DeviceBridgeService["port"];
  sendToSidecar?: DeviceBridgeService["sendToSidecar"];
  shutdown?: DeviceBridgeService["shutdown"];
};

function createBridge(overrides: DeviceBridgeOverrides): DeviceBridgeService {
  const service = new DeviceBridgeService({
    adbPath: "adb",
    dataDir: "/tmp/yep-anywhere-test",
  });
  return Object.assign(
    service,
    { ensureStarted: async () => undefined },
    overrides,
  );
}

/**
 * Executable stand-in for the Go bridge. The "current" kind enforces the token
 * it reads from stdin on HTTP and WebSocket requests and logs what it admits;
 * "legacy" rejects flags it does not know, as Go's flag package does; "no-auth"
 * accepts the flags but does not declare authentication; "stalled" never
 * answers the WebSocket upgrade and crashes on /shutdown. Starting device
 * "crash" makes any kind exit with an error.
 */
async function writeFakeBridge(
  directory: string,
  kind: "current" | "legacy" | "no-auth" | "stalled",
): Promise<{ binary: string; log: string }> {
  const binary = join(directory, "bridge");
  const log = join(directory, "log");
  const wsPath = createRequire(import.meta.url).resolve("ws");
  await writeFile(
    binary,
    `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const { WebSocketServer } = require(${JSON.stringify(wsPath)});
const kind = ${JSON.stringify(kind)};
const args = process.argv.slice(2);
const log = (line) => fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
log("pid " + process.pid);
if (kind === "legacy" && args.some((a) => a === "--version" || a === "--ipc-token-stdin")) {
  console.error("flag provided but not defined");
  process.exit(2);
}
if (args[0] === "--version") {
  console.log("0.3.0");
  process.exit(0);
}
if (!args.includes("--ipc") || !args.includes("--ipc-token-stdin")) process.exit(2);
const token = fs.readFileSync(0, "utf8").replace(/\\n$/, "");
log("token " + token);
const admitted = (req) =>
  req.headers.authorization === "Bearer " + token && !("origin" in req.headers);
const server = http.createServer((req, res) => {
  if (!admitted(req)) return res.writeHead(401).end();
  log(req.method + " " + req.url);
  if (req.url === "/devices/crash/start") process.exit(1);
  if (kind === "stalled" && req.url === "/shutdown") process.exit(1);
  res.setHeader("Content-Type", "application/json");
  res.end(req.url === "/devices" ? "[]" : "{}");
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (!admitted(req)) return socket.end("HTTP/1.1 401 Unauthorized\\r\\n\\r\\n");
  log("UPGRADE " + req.url);
  if (kind === "stalled") return;
  wss.handleUpgrade(req, socket, head, () => {});
});
server.listen(0, "127.0.0.1", () => {
  const handshake = { port: server.address().port, version: "0.3.0" };
  if (kind !== "no-auth") handshake.auth = true;
  console.log(JSON.stringify(handshake));
});
`,
  );
  await chmod(binary, 0o755);
  return { binary, log };
}

interface BridgeInternals {
  connectingWs: unknown;
  ipcToken: string | null;
  port: number | null;
  process: ChildProcess | null;
  restartTimer: unknown;
}

function internals(service: DeviceBridgeService): BridgeInternals {
  return service as unknown as BridgeInternals;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("DeviceBridgeService", () => {
  const originalFetch = global.fetch;
  const originalUseApkForEmulator =
    process.env.DEVICE_BRIDGE_USE_APK_FOR_EMULATOR;

  afterEach(() => {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
    if (originalUseApkForEmulator === undefined) {
      process.env.DEVICE_BRIDGE_USE_APK_FOR_EMULATOR = undefined;
    } else {
      process.env.DEVICE_BRIDGE_USE_APK_FOR_EMULATOR =
        originalUseApkForEmulator;
    }
  });

  it("sends session.start with deviceId only (no legacy emulatorId)", async () => {
    const sendToSidecar = vi.fn<DeviceBridgeService["sendToSidecar"]>();
    const service = createBridge({ sendToSidecar });

    await service.startStream(
      {
        type: "device_stream_start",
        sessionId: "session-1",
        deviceId: "emulator-5554",
        options: { maxFps: 20, maxWidth: 480, quality: 28 },
      },
      vi.fn(),
    );

    expect(sendToSidecar).toHaveBeenCalledTimes(1);
    const payload = sendToSidecar.mock.calls[0]?.[0];
    expect(payload).toEqual({
      type: "session.start",
      sessionId: "session-1",
      deviceId: "emulator-5554",
      options: { maxFps: 20, maxWidth: 480, quality: 28 },
    });
    expect(payload).not.toHaveProperty("emulatorId");
  });

  it("does not fall back to /emulators when /devices returns 404", async () => {
    const requests: unknown[] = [];
    const sidecar = createServer((req, res) => {
      requests.push([req.method, req.url, req.headers.authorization]);
      res.writeHead(404).end("not found");
    });
    sidecar.listen(0, "127.0.0.1");
    await once(sidecar, "listening");
    try {
      const service = createBridge({
        port: (sidecar.address() as AddressInfo).port,
        ipcToken: "test-token",
      });
      await expect(service.listDevices()).rejects.toThrow("Sidecar error: 404");
      expect(requests).toEqual([["GET", "/devices", "Bearer test-token"]]);
    } finally {
      sidecar.close();
    }
  });

  it("sends nothing when no sidecar is running", async () => {
    await expect(createBridge({}).listDevices()).rejects.toThrow(
      "Device bridge is not running",
    );
  });

  it("ensures Android APK before starting a physical Android stream", async () => {
    const sendToSidecar = vi.fn<DeviceBridgeService["sendToSidecar"]>();
    const ensureAndroidServerAPK = vi.fn(
      async () => "/tmp/yep-device-server.apk",
    );
    const ensureStarted = vi.fn(async () => undefined);
    const service = createBridge({
      ensureAndroidServerAPK,
      ensureStarted,
      sendToSidecar,
    });

    await service.startStream(
      {
        type: "device_stream_start",
        sessionId: "session-android",
        deviceId: "R3CN90ABCDE",
      },
      vi.fn(),
    );

    expect(ensureAndroidServerAPK).toHaveBeenCalledTimes(1);
    expect(ensureStarted).toHaveBeenCalledTimes(1);
    expect(ensureAndroidServerAPK.mock.invocationCallOrder[0]).toBeLessThan(
      ensureStarted.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
    expect(sendToSidecar).toHaveBeenCalledWith({
      type: "session.start",
      sessionId: "session-android",
      deviceId: "R3CN90ABCDE",
      options: undefined,
    });
  });

  it("does not ensure Android APK for default emulator streams", async () => {
    process.env.DEVICE_BRIDGE_USE_APK_FOR_EMULATOR = undefined;

    const ensureAndroidServerAPK = vi.fn(
      async () => "/tmp/yep-device-server.apk",
    );
    const service = createBridge({
      ensureAndroidServerAPK,
      sendToSidecar: vi.fn<DeviceBridgeService["sendToSidecar"]>(),
    });

    await service.startStream(
      {
        type: "device_stream_start",
        sessionId: "session-emu",
        deviceId: "emulator-5554",
      },
      vi.fn(),
    );

    expect(ensureAndroidServerAPK).not.toHaveBeenCalled();
  });

  it("ensures Android APK for emulator streams when APK override mode is enabled", async () => {
    process.env.DEVICE_BRIDGE_USE_APK_FOR_EMULATOR = "true";

    const ensureAndroidServerAPK = vi.fn(
      async () => "/tmp/yep-device-server.apk",
    );
    const service = createBridge({
      ensureAndroidServerAPK,
      sendToSidecar: vi.fn<DeviceBridgeService["sendToSidecar"]>(),
    });

    await service.startStream(
      {
        type: "device_stream_start",
        sessionId: "session-emu-apk",
        deviceId: "emulator-5554",
      },
      vi.fn(),
    );

    expect(ensureAndroidServerAPK).toHaveBeenCalledTimes(1);
  });

  it("reports update-available for stale managed binaries", async () => {
    const service = createBridge({
      findBinaryCandidate: () => ({
        path: "/tmp/yep-anywhere-test/bin/device-bridge-darwin-arm64",
        source: "prod",
      }),
      getInstalledBinaryVersion: async () => "0.1.0",
    });

    global.fetch = vi.fn((url) => {
      if (String(url) === "https://updates.yepanywhere.com/bridge/version") {
        return Promise.resolve(
          new Response(JSON.stringify({ version: "0.2.0" }), { status: 200 }),
        );
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });

    await expect(service.getBridgeStatus()).resolves.toEqual({
      state: "update-available",
      installedVersion: "0.1.0",
      latestVersion: "0.2.0",
    });
  });

  it("reports update-available when managed binary version probe fails", async () => {
    const service = createBridge({
      findBinaryCandidate: () => ({
        path: "/tmp/yep-anywhere-test/bin/device-bridge-darwin-arm64",
        source: "prod",
      }),
      getInstalledBinaryVersion: async () => null,
    });

    global.fetch = vi.fn((url) => {
      if (String(url) === "https://updates.yepanywhere.com/bridge/version") {
        return Promise.resolve(
          new Response(JSON.stringify({ version: "0.2.0" }), { status: 200 }),
        );
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });

    await expect(service.getBridgeStatus()).resolves.toEqual({
      state: "update-available",
      installedVersion: null,
      latestVersion: "0.2.0",
    });
  });

  it("restarts a running managed sidecar after downloading updates", async () => {
    const shutdown = vi.fn(async () => undefined);
    const ensureStarted = vi.fn(async () => undefined);
    const getProdBinaryPath = "getProdBinaryPath";
    global.fetch = vi.fn(async () => Response.json({ version: "0.3.0" }));
    const service = createBridge({
      ensureStarted,
      available: true,
      shutdown,
    });
    const prodBinaryPath = service[getProdBinaryPath]();
    const apkPath = "/tmp/yep-anywhere-test/bin/yep-device-server.apk";
    Object.assign(service, {
      activeBinaryPath: prodBinaryPath,
      downloadBinary: async () => prodBinaryPath,
      downloadAndroidServerAPK: async () => apkPath,
    } satisfies DeviceBridgeOverrides);

    await expect(service.downloadRuntimeDependencies()).resolves.toEqual({
      binaryPath: prodBinaryPath,
      apkPath,
    });

    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(ensureStarted).toHaveBeenCalledTimes(1);
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      ensureStarted.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER,
    );
  });

  it("does not start a sidecar when shut down while looking for stale ones", async () => {
    const scanning = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = new DeviceBridgeService({
      adbPath: "adb",
      dataDir: "/tmp/yep-anywhere-test",
    });
    Object.assign(service, {
      findBinaryCandidate: () => ({ path: process.execPath, source: "dev" }),
      killStaleProcesses: () => {
        scanning.resolve();
        return release.promise;
      },
    } satisfies DeviceBridgeOverrides);

    const started = expect(service.ensureStarted()).rejects.toThrow(
      "shut down while starting",
    );
    await scanning.promise;
    await service.shutdown();
    release.resolve();
    await started;
    expect((service as unknown as { process: unknown }).process).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "terminates a sidecar left by a previous server",
    async () => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const directory = await mkdtemp(join(tmpdir(), "yep-device-bridge-"));
      const binary = join(directory, "bridge");
      await writeFile(binary, "#!/bin/sh\necho ready\nread -r _\n");
      await chmod(binary, 0o755);
      const stale = spawn(binary, { stdio: ["pipe", "pipe", "ignore"] });
      try {
        await once(stale.stdout, "data");
        const exited = once(stale, "exit");
        const service = new DeviceBridgeService({
          adbPath: "adb",
          dataDir: directory,
        });
        await (
          service as unknown as {
            killStaleProcesses(path: string): Promise<void>;
          }
        ).killStaleProcesses(binary);
        expect(await exited).toEqual([null, "SIGTERM"]);
      } finally {
        stale.kill("SIGKILL");
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(["0.2.3", "0.3.0-rc.1", "latest"])(
    "refuses a bridge release (%s) that cannot authenticate IPC",
    async (version) => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      const dataDir = await mkdtemp(join(tmpdir(), "yep-device-bridge-"));
      try {
        const fetchMock = vi.fn<typeof fetch>(async () =>
          Response.json({ version }),
        );
        global.fetch = fetchMock;
        const service = new DeviceBridgeService({ adbPath: "adb", dataDir });
        const refusal = `Device bridge release v${version} does not support authenticated IPC (requires v0.3.0 or newer)`;

        await expect(service.downloadBinary()).rejects.toThrow(refusal);
        await expect(service.downloadRuntimeDependencies()).rejects.toThrow(
          refusal,
        );
        expect(
          new Set(fetchMock.mock.calls.map(([url]) => String(url))),
        ).toEqual(new Set(["https://updates.yepanywhere.com/bridge/version"]));
        expect(await readdir(dataDir)).toEqual([]);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  describe.skipIf(process.platform === "win32")("sidecar IPC", () => {
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), "yep-device-bridge-"));
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      return () => rm(directory, { recursive: true, force: true });
    });

    function serviceFor(
      binary: string,
      source: "dev" | "prod" = "dev",
    ): DeviceBridgeService {
      const service = new DeviceBridgeService({
        adbPath: "adb",
        dataDir: directory,
      });
      return Object.assign(service, {
        findBinaryCandidate: () => ({ path: binary, source }),
      } satisfies DeviceBridgeOverrides);
    }

    it("authenticates HTTP, WebSocket and shutdown with a per-process token", async () => {
      const { binary, log } = await writeFakeBridge(directory, "current");
      const service = serviceFor(binary);
      // Node may route both of these through HTTP_PROXY.
      const proxied = [
        vi.spyOn(globalThis, "fetch"),
        vi.spyOn(
          globalAgent as unknown as { addRequest(): void },
          "addRequest",
        ),
      ];
      const run = async () => {
        await writeFile(log, "");
        try {
          await expect(service.listDevices()).resolves.toEqual([]);
          expect(service.isAvailable()).toBe(true);
        } finally {
          await service.shutdown();
        }
        const lines = (await readFile(log, "utf8")).trim().split("\n");
        expect(lines.slice(2)).toEqual([
          "UPGRADE /ws",
          "GET /devices",
          "POST /shutdown",
        ]);
        return lines[1];
      };

      const first = await run();
      expect(first).toMatch(/^token [0-9a-f]{64}$/);
      expect(await run()).not.toBe(first);
      for (const spy of proxied) expect(spy).not.toHaveBeenCalled();
    });

    it("joins a scheduled restart already in flight", async () => {
      const { binary, log } = await writeFakeBridge(directory, "current");
      const service = serviceFor(binary);
      const state = internals(service);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await service.ensureStarted();
        const firstToken = state.ipcToken;
        const crashed = once(state.process as ChildProcess, "exit");
        await expect(service.startDevice("crash")).rejects.toThrow();
        await crashed;
        expect(state.restartTimer).not.toBeNull();

        vi.advanceTimersByTime(1000);
        await service.ensureStarted();
        expect(service.isAvailable()).toBe(true);
        expect(state.port).toBeGreaterThan(0);
        expect(state.ipcToken).toMatch(/^[0-9a-f]{64}$/);
        expect(state.ipcToken).not.toBe(firstToken);
        expect((await readFile(log, "utf8")).match(/^pid /gm)).toHaveLength(2);
      } finally {
        vi.useRealTimers();
        await service.shutdown();
      }
    });

    it("cancels a pending WebSocket upgrade on shutdown without restarting", async () => {
      const { binary, log } = await writeFakeBridge(directory, "stalled");
      const service = serviceFor(binary);
      const state = internals(service);

      const started = expect(service.ensureStarted()).rejects.toThrow(
        "shut down while starting",
      );
      await vi.waitFor(async () =>
        expect(await readFile(log, "utf8")).toContain("UPGRADE"),
      );
      const sidecar = state.process as ChildProcess;
      const exited = once(sidecar, "exit");
      await service.shutdown();
      await started;
      await exited;

      expect(state).toMatchObject({
        connectingWs: null,
        ipcToken: null,
        port: null,
        process: null,
        restartTimer: null,
      });
      expect(service.isAvailable()).toBe(false);
    });

    it.each(["legacy", "no-auth"] as const)(
      "refuses and stops a %s bridge",
      async (kind) => {
        const { binary, log } = await writeFakeBridge(directory, kind);
        const service = serviceFor(binary);

        await expect(service.ensureStarted()).rejects.toThrow(
          /Update the device bridge binary/,
        );
        expect(service.isAvailable()).toBe(false);

        const [first = ""] = (await readFile(log, "utf8")).split("\n");
        const pid = Number(first.replace("pid ", ""));
        expect(pid).toBeGreaterThan(0);
        await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
      },
    );

    it.each([
      ["current", "available", "0.3.0"],
      ["legacy", "update-available", null],
    ] as const)(
      "reports a %s managed bridge as %s without starting IPC",
      async (kind, state, installedVersion) => {
        const { binary, log } = await writeFakeBridge(directory, kind);
        global.fetch = vi.fn(async () => Response.json({ version: "0.3.0" }));

        await expect(
          serviceFor(binary, "prod").getBridgeStatus(),
        ).resolves.toMatchObject({ state, installedVersion });
        expect(await readFile(log, "utf8")).not.toContain("token");
      },
    );
  });
});
