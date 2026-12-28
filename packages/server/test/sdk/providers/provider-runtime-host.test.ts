import { legacyGatewayServiceEntry } from "@yep-anywhere/shared";
import { ClaudeGatewayProvider } from "../../../src/sdk/providers/claude-gateway.js";
import { getProvider } from "../../../src/sdk/providers/index.js";
import { SessionMetadataService } from "../../../src/metadata/SessionMetadataService.js";
import { Supervisor } from "../../../src/supervisor/Supervisor.js";
import {
  nativeSessionRef,
  parseNativeSessionId,
  parseYaSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import type { AgentProvider } from "../../../src/sdk/providers/types.js";
import { openSqliteOrThrow } from "../../../src/storage/sqlite.js";
import { migrateDiscoveryDatabase } from "../../../src/storage/discovery-sqlite.js";
import { ApiReceiptStore } from "../../../src/core-api/receipt-store.js";
import { SessionCommands } from "../../../src/core-api/session-commands.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  ProviderRuntimeHost,
  resolveProviderRuntimeWorkerPath,
  withAgentLaunchEnvironment,
} from "../../../../../scripts/provider-runtime-host.mjs";
import {
  captureProcessIdentity,
  consumeProviderHostRecentRuntimes,
  createControlPipePath,
  createProviderHostSourceIdentity,
  createProviderHostToken,
  discoverProviderHost,
  finishLegacyProviderHostMigration,
  readProcessStartTime,
  readProviderHostReceipts,
  recoverProviderHost,
  requestProviderHost,
  resolveProviderHostPaths,
  writeProviderHostDescriptor,
  writeProviderHostRecentRuntimes,
  writeProviderHostReceipts,
} from "../../../../../scripts/provider-runtime-discovery.mjs";
import {
  WindowsJobManager,
  assertPrivateWindowsStorage,
  formatWindowsJobName,
  windowsPowerShellPath,
} from "../../../../../scripts/provider-windows-process.mjs";
import {
  closeProviderRuntimeHostRegistration,
  ensureProviderRuntimeHost,
  initializeProviderRuntimeHost,
  assertHostedCreationSupport,
  ProviderHostOutdated,
  startHostedProviderSession,
  getProviderHostInventory,
  revokeHostedAgentApiAccess,
  revokeHostedPeerAgentApiAccess,
} from "../../../src/sdk/providers/provider-runtime-host.js";
import { isProviderHostDegraded } from "../../../src/sdk/providers/provider-host-status.js";
import { CoreApi, CoreApiError } from "../../../src/core-api/service.js";
import { getLogger } from "../../../src/logging/logger.js";
import { ProviderMemoryBudget } from "../../../src/sdk/providers/provider-memory-budget.mjs";
import { controlledProvider } from "../../support/scripted-provider.js";

const temporaryPaths: string[] = [];
const fixtureWorker = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures/fake-provider-runtime-worker.mjs",
);
const providerHostEntrypoint = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../../scripts/provider-runtime-host.mjs",
);
const projectRoot = join(dirname(providerHostEntrypoint), "..");
const expectedProviderHostIdentity = createProviderHostSourceIdentity({
  projectRoot,
  launcherPath: join(projectRoot, "scripts/dev.js"),
  hostPath: providerHostEntrypoint,
  workerPath: fixtureWorker,
});

const GiB = 2 ** 30;
const isWindows = process.platform === "win32";
const nativeHostSupported =
  isWindows || process.platform === "linux" || process.platform === "darwin";
const runtimeTmpDir = process.platform === "darwin" ? "/tmp" : tmpdir();
// Every Windows host compiles its Job helper with Add-Type before it is ready.
// Plan 213 measured 5.2 s cold and allows 20 s, so each case that starts one
// gets that allowance beyond its own budget.
const caseTimeout = (ms: number) => (isWindows ? ms + 20_000 : ms);
// Inventory runs the native identity probe, which is bounded at 3 s on macOS.
// Intel CI job 141809011326 exhausted the 1 s default. Use the system test's
// inventory budget, established after the same failure in run 36820386055.
const INVENTORY_TIMEOUT_MS = 4_000;

describe("resolveProviderRuntimeWorkerPath", () => {
  it("uses an explicit absolute worker path for harness-controlled runtimes", () => {
    expect(
      resolveProviderRuntimeWorkerPath({
        YEP_PROVIDER_RUNTIME_WORKER_PATH: fixtureWorker,
      }),
    ).toBe(fixtureWorker);
  });

  it("keeps the production worker as the default", () => {
    expect(resolveProviderRuntimeWorkerPath({})).toMatch(
      /provider-runtime-worker\.ts$/,
    );
  });
});

describe("withAgentLaunchEnvironment", () => {
  it("publishes the current server URL and clears a stale outer launcher URL", () => {
    const ambient = { AGENT_SERVER_URL: "http://outer.invalid/" };
    expect(
      withAgentLaunchEnvironment("pi", {}, ambient).AGENT_SERVER_URL,
    ).toBeUndefined();
    expect(
      withAgentLaunchEnvironment(
        "pi",
        {
          staticAgentEnvironment: {
            AGENT_SERVER_URL: "http://localhost:4010/",
          },
        },
        ambient,
      ).AGENT_SERVER_URL,
    ).toBe("http://localhost:4010/");
  });
  it("replaces inherited markers with the provider launch facts", () => {
    expect(
      withAgentLaunchEnvironment(
        "claude-gateway",
        { model: "gpt-5.6-sol", effort: "high" },
        {
          KEEP_ME: "yes",
          AGENT_LAUNCHER: "someone-else",
          AGENT_LAUNCH_HARNESS: "codex",
          AGENT_LAUNCH_MODEL: "ambient-model",
          AGENT_LAUNCH_EFFORT: "ambient-effort",
        },
      ),
    ).toEqual({
      KEEP_ME: "yes",
      AGENT_LAUNCHER: "yepanywhere",
      AGENT_LAUNCH_HARNESS: "claude",
      AGENT_LAUNCH_MODEL: "gpt-5.6-sol",
      AGENT_LAUNCH_EFFORT: "high",
    });
  });

  it("publishes the resolved launch model instead of its alias", () => {
    expect(
      withAgentLaunchEnvironment(
        "claude",
        { model: "opus", launchModel: "claude-opus-5-5" },
        {},
      ).AGENT_LAUNCH_MODEL,
    ).toBe("claude-opus-5-5");
    expect(
      withAgentLaunchEnvironment("claude", { model: "opus" }, {})
        .AGENT_LAUNCH_MODEL,
    ).toBe("opus");
  });

  it("removes unavailable optional launch facts", () => {
    expect(
      withAgentLaunchEnvironment(
        "pi",
        {},
        {
          AGENT_LAUNCH_MODEL: "ambient-model",
          AGENT_LAUNCH_EFFORT: "ambient-effort",
        },
      ),
    ).toEqual({ AGENT_LAUNCHER: "yepanywhere", AGENT_LAUNCH_HARNESS: "pi" });
  });

  it("removes the markers' pre-rename names so a nested launch cannot lie", () => {
    expect(
      withAgentLaunchEnvironment(
        "pi",
        {},
        {
          YEP_AGENT_HARNESS: "codex",
          YEP_AGENT_INITIAL_MODEL: "ambient-model",
          YEP_AGENT_INITIAL_EFFORT: "ambient-effort",
        },
      ),
    ).toEqual({ AGENT_LAUNCHER: "yepanywhere", AGENT_LAUNCH_HARNESS: "pi" });
  });
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForChildExit(
  child: ReturnType<typeof spawn>,
  timeoutMs = 10_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("child exit timed out"));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
}

function hostEndpoint(runtimeRoot: string): string {
  return isWindows
    ? createControlPipePath(runtimeRoot, "test")
    : join(runtimeRoot, "host.sock");
}

/** Windows refuses a directory it did not create, such as one from mkdtemp. */
function stableDirectory(runtimeRoot: string): string {
  return isWindows ? join(runtimeRoot, "host") : runtimeRoot;
}

/** Ends a foreground host cleanly. Windows signals terminate without cleanup. */
function stopHost(host: ChildProcess): void {
  if (isWindows) host.send({ type: "shutdown", reason: "test stop" });
  else host.kill("SIGTERM");
}

async function endpointClosed(path: string): Promise<boolean> {
  if (!isWindows) return !existsSync(path);
  return await new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ENOENT"),
    );
  });
}

const hostDiagnostics = new WeakMap<
  ChildProcess,
  { output: string; error?: Error }
>();
function spawnHeadlessHost(runtimeRoot: string): ChildProcess {
  const child = spawn(
    process.execPath,
    [providerHostEntrypoint, "--headless"],
    {
      cwd: dirname(providerHostEntrypoint),
      env: {
        ...process.env,
        YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
        YEP_PROVIDER_RUNTIME_WORKER_PATH: fixtureWorker,
      },
      stdio: ["ignore", "pipe", "pipe", ...(isWindows ? ["ipc" as const] : [])],
    },
  );
  const diagnostics: { output: string; error?: Error } = { output: "" };
  hostDiagnostics.set(child, diagnostics);
  const capture = (chunk: Buffer) => {
    diagnostics.output = `${diagnostics.output}${chunk}`.slice(-16_384);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  child.on("error", (error) => {
    diagnostics.error = error;
  });
  return child;
}

async function waitForAvailableHost(
  paths: NonNullable<ReturnType<typeof resolveProviderHostPaths>>,
  child: ChildProcess,
  timeoutMs = caseTimeout(10_000),
) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (true) {
    const diagnostics = hostDiagnostics.get(child);
    if (
      diagnostics?.error ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      throw new Error(
        `Provider host exited before readiness (${child.exitCode}/${child.signalCode}): ${diagnostics?.error?.message ?? ""}\n${diagnostics?.output ?? ""}`,
      );
    const discovery = await discoverProviderHost(paths, {
      expectedIdentity: expectedProviderHostIdentity,
      timeoutMs: 250,
    });
    if (discovery.state === "available") {
      const { descriptor, token } = discovery;
      assert(descriptor && token);
      return { descriptor, token };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `provider host stayed ${discovery.state} after ${Date.now() - started}ms (${child.exitCode}/${child.signalCode})\n${hostDiagnostics.get(child)?.output ?? ""}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("provider host source identity", () => {
  it("distinguishes checkouts and hashes imported source changes", async () => {
    const firstRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-source-first-"),
    );
    const secondRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-source-second-"),
    );
    temporaryPaths.push(firstRoot, secondRoot);
    const writeFixture = async (root: string) => {
      await Promise.all([
        writeFile(join(root, "package.json"), '{"version":"1.0.0"}\n'),
        writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n"),
        writeFile(join(root, "launcher.mjs"), 'import "./host.mjs";\n'),
        writeFile(join(root, "host.mjs"), 'import "./host-helper.mjs";\n'),
        writeFile(join(root, "host-helper.mjs"), "export const host = 1;\n"),
        writeFile(join(root, "worker.ts"), 'import "./worker-helper.js";\n'),
        writeFile(join(root, "worker-helper.ts"), "export const worker = 1;\n"),
      ]);
    };
    await writeFixture(firstRoot);
    await writeFixture(secondRoot);
    const identityFor = (root: string) =>
      createProviderHostSourceIdentity({
        projectRoot: root,
        launcherPath: join(root, "launcher.mjs"),
        hostPath: join(root, "host.mjs"),
        workerPath: join(root, "worker.ts"),
      });

    const first = identityFor(firstRoot);
    const second = identityFor(secondRoot);
    expect(first.sourceIdentity.projectRoot).not.toBe(
      second.sourceIdentity.projectRoot,
    );
    expect(first.sourceIdentity.dependencySha256).toBe(
      second.sourceIdentity.dependencySha256,
    );

    await writeFile(
      join(firstRoot, "worker-helper.ts"),
      "export const worker = 2;\n",
    );
    const changedImport = identityFor(firstRoot);
    expect(changedImport.sourceIdentity.workerSha256).toBe(
      first.sourceIdentity.workerSha256,
    );
    expect(changedImport.sourceIdentity.dependencySha256).not.toBe(
      first.sourceIdentity.dependencySha256,
    );

    await writeFile(
      join(firstRoot, "unimported.ts"),
      "export const value = 1;\n",
    );
    expect(identityFor(firstRoot).sourceIdentity.dependencySha256).toBe(
      changedImport.sourceIdentity.dependencySha256,
    );
  });
});

async function collectProviderHostStream(
  connection: {
    descriptor: { controlSocketPath: string; hostProtocolVersion: number };
    token: string;
  },
  request: Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const socket = createConnection(connection.descriptor.controlSocketPath);
  socket.setEncoding("utf8");
  let buffer = "";
  const records: Array<Record<string, unknown>> = [];
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("provider host stream timed out"));
    }, 5_000);
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          id: "test-request",
          token: connection.token,
          protocolVersion: connection.descriptor.hostProtocolVersion,
          ...request,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as Record<string, unknown>;
        records.push(record);
        if (record.type === "terminal" || record.type === "error") {
          clearTimeout(timeout);
          socket.destroy();
          resolve(records);
        }
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.on("close", () => {
      if (
        records.some(
          (record) => record.type === "terminal" || record.type === "error",
        )
      ) {
        return;
      }
      clearTimeout(timeout);
      reject(new Error("provider host stream closed before a terminal record"));
    });
  });
}

async function collectProviderHostUntilAccepted(
  connection: {
    descriptor: { controlSocketPath: string; hostProtocolVersion: number };
    token: string;
  },
  request: Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const socket = createConnection(connection.descriptor.controlSocketPath);
  socket.setEncoding("utf8");
  let buffer = "";
  const records: Array<Record<string, unknown>> = [];
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("provider host acceptance timed out"));
    }, 5_000);
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          id: "test-request",
          token: connection.token,
          protocolVersion: connection.descriptor.hostProtocolVersion,
          ...request,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as Record<string, unknown>;
        records.push(record);
        if (record.type === "accepted") {
          clearTimeout(timeout);
          socket.destroy();
          resolve([...records]);
          return;
        } else if (record.type === "error") {
          clearTimeout(timeout);
          socket.destroy();
          reject(new Error(String(record.error)));
          return;
        }
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function processGroupAlive(processGroupId: number): boolean {
  try {
    process.kill(isWindows ? processGroupId : -processGroupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

afterEach(async () => {
  closeProviderRuntimeHostRegistration();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryPaths.splice(0).map((path) =>
      // Windows can hold a file briefly after the process using it exits.
      rm(path, { recursive: true, force: true, maxRetries: 5 }),
    ),
  );
});

describe.skipIf(!nativeHostSupported)("ProviderRuntimeHost", () => {
  // Cold Windows interop cache publish exceeded 20,000 ms twice on CI run
  // 52299769283 before succeeding in 12,067 ms; budget 60s for the first test.
  if (isWindows) vi.setConfig({ testTimeout: 60_000 });
  beforeEach(() => {
    vi.stubEnv("YEP_PROVIDER_HOST_ENABLED", "true");
  });

  it.each(["supported", "unsupported", "early-ready", "old", "legacy"])(
    "fences launch input before worker effects (%s)",
    async (mode) => {
      const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-hello-"));
      temporaryPaths.push(runtimeRoot);
      vi.stubEnv("YA_LAUNCH_PROBE_ROOT", runtimeRoot);
      vi.stubEnv("YA_LAUNCH_PROBE_MODE", mode);
      const host = new ProviderRuntimeHost({
        runtimeDir: runtimeRoot,
        controlSocketPath: hostEndpoint(runtimeRoot),
        token: "test",
        workerPath: join(
          dirname(fixtureWorker),
          "negotiating-provider-runtime-worker.mjs",
        ),
      });
      await host.start();
      const outcome = host
        .launch({
          auxiliaryOwned: true,
          providerName: "claude",
          projectPath: runtimeRoot,
          requiredWorkerFeatures: mode === "legacy" ? [] : ["test-launch"],
        })
        .then(
          (runtime: { pid: number }) => ({ runtime, error: undefined }),
          (error: Error) => ({ runtime: undefined, error }),
        );
      let pid: number | undefined;
      try {
        await waitUntil(() => existsSync(join(runtimeRoot, "started")));
        if (mode === "old") {
          expect(existsSync(join(runtimeRoot, "effects"))).toBe(false);
          await waitUntil(() => host.runtimes.size === 1);
          const entry = [...host.runtimes.values()][0];
          pid = entry.pid;
          await host.terminateRuntime(
            entry.runtimeId,
            "cancel withheld launch",
          );
        }
        const result = await outcome;
        if (mode === "supported" || mode === "legacy") {
          expect(result.error).toBeUndefined();
          expect(existsSync(join(runtimeRoot, "effects"))).toBe(true);
          pid = result.runtime!.pid;
        } else {
          expect(result.error?.message).toMatch(
            /required launch support|ready before launch|exited before ready/,
          );
          expect(existsSync(join(runtimeRoot, "effects"))).toBe(false);
          expect(host.runtimes.size).toBe(0);
        }
      } finally {
        await host.shutdown("launch handshake test complete");
      }
      if (pid) expect(processGroupAlive(pid)).toBe(false);
    },
  );

  it("admits controlled launches in their tier and headless ones as auxiliary", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-tier-"));
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test",
    });
    host.registeredServers.set("server", {});
    const reserve = vi
      .spyOn(host.memoryBudget, "reserve")
      .mockRejectedValue(new Error("refused"));
    const launch = (request: object) =>
      expect(
        host.launch({
          providerName: "claude",
          projectPath: runtimeRoot,
          ...request,
        }),
      ).rejects.toThrow("refused");
    const options = { admissionTier: "automated" };
    await launch({ generation: "server", options });
    await launch({ auxiliaryOwned: true, options });
    // A server that predates tiers names none.
    await launch({ generation: "server" });
    expect(reserve.mock.calls.map((call) => call[2])).toEqual([
      { admissionTier: "automated" },
      { admissionTier: "auxiliary" },
      { admissionTier: undefined },
    ]);

    // The new host then treats such a launch as a person's.
    host.memoryBudget = new ProviderMemoryBudget({
      limit: "",
      readHost: () => ({ total: 96 * GiB, available: GiB }),
    });
    await expect(
      host.launch({
        generation: "server",
        providerName: "claude",
        projectPath: runtimeRoot,
      }),
    ).rejects.toMatchObject({
      outcome: "capacity_unavailable",
      message: expect.stringContaining("interactive launches keep 1024 MiB"),
    });
  });

  it("holds a launch's reservation until its provider starts or its startup ends", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-reserve-"));
    temporaryPaths.push(runtimeRoot);
    vi.stubEnv("YA_LAUNCH_PROBE_ROOT", runtimeRoot);
    vi.stubEnv("YA_LAUNCH_PROBE_MODE", "hold-ready");
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test",
      workerPath: join(
        dirname(fixtureWorker),
        "negotiating-provider-runtime-worker.mjs",
      ),
    });
    let now = 0;
    host.memoryBudget = new ProviderMemoryBudget({
      limit: "",
      // Stale throughout: room above the helper floor for one start, not two.
      readHost: () => ({ total: 96 * GiB, available: 6.9 * GiB }),
      now: () => now,
    });
    await host.start();
    const launch = () =>
      host.launch({
        auxiliaryOwned: true,
        providerName: "claude",
        projectPath: runtimeRoot,
      });
    const refused = { outcome: "capacity_unavailable" };
    try {
      const failing = expect(launch()).rejects.toThrow("exited before ready");
      await waitUntil(() => existsSync(join(runtimeRoot, "effects")));
      // The worker runs and has its input, but its provider has not started.
      await expect(launch()).rejects.toMatchObject(refused);
      const [entry] = host.runtimes.values();
      await host.terminateRuntime(entry.runtimeId, "startup cancelled");
      await failing;

      await rm(join(runtimeRoot, "effects"));
      const starting = launch();
      await waitUntil(() => existsSync(join(runtimeRoot, "effects")));
      await expect(launch()).rejects.toMatchObject(refused);
      await writeFile(join(runtimeRoot, "ready"), "");
      await starting;
      // Started, but no reading taken by now can show what it allocates.
      await expect(launch()).rejects.toMatchObject(refused);
      now += 2_000;
      await launch();
    } finally {
      await host.shutdown("reservation test complete");
    }
  });

  it("does not verify a stop while the host reports a surviving provider group", async () => {
    const root = await mkdtemp(join(runtimeTmpDir, "ya-survivor-"));
    temporaryPaths.push(root);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let survives = true;
    const host = new ProviderRuntimeHost({
      runtimeDir: root,
      controlSocketPath: hostEndpoint(root),
      token: "survivor",
      workerPath: fixtureWorker,
      terminateGroup: async () => {
        // Report only after the worker's socket has had time to close.
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (survives) throw new Error("group survived");
      },
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = hostEndpoint(root);
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "survivor";
    process.env.YEP_SERVER_GENERATION = "survivor";
    const supervisor = new Supervisor({
      provider: Object.assign(
        controlledProvider({
          startSession: (options) =>
            startHostedProviderSession("claude", options, {}),
        }),
        { runtimeOwner: "host" as const },
      ),
    });
    try {
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const session = await supervisor.reactivateSession(root, "survivor");
      await expect(
        session.terminateAndWait("idle worker reclaimed"),
      ).rejects.toThrow("survived cleanup");
      expect(processGroupAlive(session.pid!)).toBe(false);
      expect(session.isProcessAlive).toBe(true);
      expect(session.hasUnverifiedProviderOwnership).toBe(true);
      expect(host.runtimes.size).toBe(1);
      await expect(
        supervisor.reactivateSession(root, "survivor"),
      ).rejects.toThrow(/teardown/);

      // Only the host's own confirmation verifies the stop.
      survives = false;
      expect(await session.abort()).toMatchObject({ verifiedStopped: true });
      expect(session.hasUnverifiedProviderOwnership).toBe(false);
      expect(host.runtimes.size).toBe(0);
    } finally {
      survives = false;
      await supervisor.stopBackgroundTasks();
      await host.shutdown("survivor test complete");
    }
  });

  it.each(["old", "new"])(
    "attaches to an %s host and warns only when it lacks admission tiers",
    async (age) => {
      const root = await mkdtemp(join(runtimeTmpDir, "ya-tier-host-"));
      temporaryPaths.push(root);
      const warn = vi
        .spyOn(getLogger(), "warn")
        .mockImplementation(() => undefined);
      const host = new ProviderRuntimeHost({
        runtimeDir: root,
        controlSocketPath: hostEndpoint(root),
        token: "tier-host",
        workerPath: fixtureWorker,
      });
      const handle = host.handleRequest.bind(host);
      const operations: unknown[] = [];
      vi.spyOn(host, "handleRequest").mockImplementation(
        async (request: Record<string, unknown>, owner: unknown) => {
          const result = await handle(request, owner);
          operations.push(request.op);
          return age === "old" && request.op === "status"
            ? {
                ...result,
                features: result.features.filter(
                  (feature: string) => feature !== "admission-tier-v1",
                ),
              }
            : result;
        },
      );
      await host.start();
      process.env.YEP_PROVIDER_RUNTIME_SOCKET = hostEndpoint(root);
      process.env.YEP_PROVIDER_RUNTIME_TOKEN = "tier-host";
      process.env.YEP_SERVER_GENERATION = "tier-host";
      try {
        expect(await initializeProviderRuntimeHost()).toBe(true);
        // Launches still work on either; the old host ignores their tier.
        const session = await startHostedProviderSession(
          "claude",
          { cwd: root, admissionTier: "automated" },
          {},
        );
        await session.abort();
        await waitUntil(() => operations.includes("status"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(
          warn.mock.calls.filter(
            ([fields]) =>
              (fields as { event?: string }).event ===
              "provider_host_lacks_admission_tiers",
          ),
        ).toHaveLength(age === "old" ? 1 : 0);
      } finally {
        await host.shutdown("tier host test complete");
      }
    },
  );

  it("does not bootstrap or report degradation when explicitly disabled", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "disabled-provider-host-"),
    );
    temporaryPaths.push(runtimeRoot);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("USE_MOCK_SDK", undefined);
    vi.stubEnv("YEP_PROVIDER_HOST_ENABLED", "false");
    vi.stubEnv("YEP_PROVIDER_HOST_RUNTIME_DIR", runtimeRoot);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_SOCKET", undefined);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_TOKEN", undefined);

    expect(await ensureProviderRuntimeHost()).toBe(false);
    expect(existsSync(join(runtimeRoot, "host.json"))).toBe(false);
    expect(isProviderHostDegraded()).toBe(false);
  });

  it("stays in-process without the degraded notice when it ships no host scripts", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "scriptless-provider-host-"),
    );
    temporaryPaths.push(runtimeRoot);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("USE_MOCK_SDK", undefined);
    vi.stubEnv("YEP_PROVIDER_HOST_RUNTIME_DIR", runtimeRoot);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_SOCKET", undefined);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_TOKEN", undefined);

    expect(await ensureProviderRuntimeHost(null)).toBe(false);
    expect(existsSync(join(runtimeRoot, "host.json"))).toBe(false);
    expect(isProviderHostDegraded()).toBe(false);
  });

  it("does not bootstrap an ambient host for a standalone mock server", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "mock-provider-host-"),
    );
    temporaryPaths.push(runtimeRoot);
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("USE_MOCK_SDK", "true");
    vi.stubEnv("YEP_PROVIDER_HOST_RUNTIME_DIR", runtimeRoot);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_SOCKET", undefined);
    vi.stubEnv("YEP_PROVIDER_RUNTIME_TOKEN", undefined);

    expect(await ensureProviderRuntimeHost()).toBe(false);
    expect(existsSync(join(runtimeRoot, "host.json"))).toBe(false);
  });

  // Starting a real host loads and hashes its source graph. On 67 Intel macOS
  // CI runs through 2026-12-22 this case took up to 15.7s of its former 20s,
  // so the whole case allows 45s; child publication still has a separate 10s
  // bound. CI36630063508 reached it without child diagnostics. Report a crash
  // immediately with its output so cold identity-probe failures are actionable.
  it("publishes one private stable descriptor for a foreground host", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-stable-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const host = spawnHeadlessHost(runtimeRoot);
    let controlSocketPath = paths.controlSocketPath;

    try {
      const connection = await waitForAvailableHost(paths, host);
      expect(connection.descriptor).toMatchObject({
        descriptorVersion: 1,
        hostProtocolVersion: 3,
        features: [
          "session-creation-owner-v1",
          "session-creation-codex-v1",
          "session-creation-opencode-v1",
          "session-creation-pi-v1",
          "session-creation-adapters-v1",
          "session-creation-sandbox-v1",
          "session-boot-instructions-v1",
          "session-native-binding-v1",
          "admission-tier-v1",
          "runtime-control",
          "session-turn",
          "session-turn-await",
          "session-turn-eventual",
          "session-turn-live-only",
          "session-turn-idle-timeout",
          "recent-runtime-recovery",
          "provider-session-options",
          "agent-api-revocation",
          "agent-api-management",
          "agent-api-peers",
        ],
        controlSocketPath: isWindows
          ? expect.stringMatching(
              /^\\\\\.\\pipe\\yep-anywhere-[0-9a-f]{8}-[0-9a-f]{16}-ctrl$/,
            )
          : paths.controlSocketPath,
        tokenFilePath: paths.tokenPath,
        owner: {
          pid: host.pid,
          startTime: expect.any(String),
        },
        sourceIdentity: {
          version: 1,
          projectRoot: expect.any(String),
          launcherSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          hostSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          workerSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          dependencySha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          dependencyCount: expect.any(Number),
        },
        buildIdentity: expect.any(String),
      });
      const differentCheckoutIdentity = structuredClone(
        expectedProviderHostIdentity,
      );
      differentCheckoutIdentity.sourceIdentity.projectRoot = `${projectRoot}-other`;
      await expect(
        discoverProviderHost(paths, {
          expectedIdentity: differentCheckoutIdentity,
          timeoutMs: 250,
        }),
      ).resolves.toMatchObject({
        state: "incompatible",
        incompatibility: "source-identity",
      });
      const changedImportIdentity = structuredClone(
        expectedProviderHostIdentity,
      );
      changedImportIdentity.sourceIdentity.dependencySha256 = "0".repeat(64);
      await expect(
        discoverProviderHost(paths, {
          expectedIdentity: changedImportIdentity,
          timeoutMs: 250,
        }),
      ).resolves.toMatchObject({
        state: "incompatible",
        incompatibility: "source-identity",
      });
      controlSocketPath = connection.descriptor.controlSocketPath;
      if (isWindows) {
        assertPrivateWindowsStorage(
          paths.runtimeDir,
          [paths.descriptorPath, paths.tokenPath],
          { fresh: true },
        );
      } else {
        for (const path of [
          paths.descriptorPath,
          paths.tokenPath,
          paths.controlSocketPath,
        ]) {
          expect((await stat(path)).mode & 0o077).toBe(0);
        }
      }

      const duplicate = spawn(
        process.execPath,
        [providerHostEntrypoint, "--headless"],
        {
          cwd: dirname(providerHostEntrypoint),
          env: {
            ...process.env,
            YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
            YEP_PROVIDER_RUNTIME_WORKER_PATH: fixtureWorker,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      const duplicateError: Buffer[] = [];
      duplicate.stderr?.on("data", (chunk: Buffer) => {
        duplicateError.push(chunk);
      });
      expect((await waitForChildExit(duplicate)).code).toBe(1);
      expect(Buffer.concat(duplicateError).toString("utf8")).toContain(
        "already starting or running",
      );
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        stopHost(host);
      }
      await waitForChildExit(host).catch(() => {
        host.kill("SIGKILL");
      });
    }

    await waitUntil(() => !existsSync(paths.descriptorPath));
    expect(await endpointClosed(controlSocketPath)).toBe(true);
    expect(existsSync(paths.tokenPath)).toBe(false);
    expect(existsSync(paths.lockPath)).toBe(false);
  }, 45_000);

  it("consumes only fresh private recent-runtime recovery state", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-recent-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const candidate = {
      target: {
        harness: "claude",
        providerSessionId: "recent-provider-session",
        yaSessionId: "recent-ya-session",
      },
      launch: {
        providerName: "claude",
        projectPath: runtimeRoot,
        options: { model: "recent-model", effort: "high" },
        runtimeConfig: {},
        reattach: { model: "recent-model", effort: "high" },
      },
    };

    writeProviderHostRecentRuntimes(paths, [candidate]);
    expect(
      JSON.parse(await readFile(paths.recentRuntimePath, "utf8")).version,
    ).toBe(1);
    if (!isWindows)
      expect((await stat(paths.recentRuntimePath)).mode & 0o077).toBe(0);
    expect(consumeProviderHostRecentRuntimes(paths)).toEqual([
      { ...candidate, expiresAt: expect.any(String) },
    ]);
    expect(existsSync(paths.recentRuntimePath)).toBe(false);

    const writeRaw = async (stoppedAt: string) => {
      await writeFile(
        paths.recentRuntimePath,
        `${JSON.stringify({ version: 1, stoppedAt, candidates: [candidate] })}\n`,
        { mode: 0o600 },
      );
      await chmod(paths.recentRuntimePath, 0o600);
    };
    await writeRaw(new Date(Date.now() - 5 * 60_000 - 1).toISOString());
    expect(consumeProviderHostRecentRuntimes(paths)).toEqual([]);
    await writeRaw(new Date(Date.now() + 1_000).toISOString());
    expect(consumeProviderHostRecentRuntimes(paths)).toEqual([]);

    await writeFile(paths.recentRuntimePath, "{}\n", { mode: 0o600 });
    await chmod(paths.recentRuntimePath, 0o600);
    expect(() => consumeProviderHostRecentRuntimes(paths)).toThrow(
      "recent runtime store version",
    );
    expect(existsSync(paths.recentRuntimePath)).toBe(false);

    writeProviderHostRecentRuntimes(paths, [candidate]);
    if (isWindows)
      execFileSync("icacls.exe", [
        paths.recentRuntimePath,
        "/grant",
        "*S-1-1-0:R",
      ]);
    else await chmod(paths.recentRuntimePath, 0o644);
    expect(() => consumeProviderHostRecentRuntimes(paths)).toThrow(
      "is not private",
    );
    expect(existsSync(paths.recentRuntimePath)).toBe(false);
  });

  it("refuses absent live-only targets and retains resumed workers for the requested idle period", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-live-only-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "test",
      workerPath: fixtureWorker,
    });
    await host.start();
    const connection = {
      descriptor: { controlSocketPath, hostProtocolVersion: 3 },
      token: "test",
    };
    const request = {
      op: "sessionTurn",
      submissionId: "absent",
      eventual: true,
      liveOnly: true,
      resumeRecentRuntime: true,
      target: { harness: "codex", providerSessionId: "sleeping" },
      message: { text: "wake" },
      launch: { providerName: "codex", projectPath: runtimeRoot },
    };
    try {
      const refused = await collectProviderHostStream(connection, request);
      expect(refused).toEqual([
        expect.objectContaining({ outcome: "not-alive", accepted: false }),
      ]);
      expect(host.runtimes.size).toBe(0);
      const started = await collectProviderHostStream(connection, {
        ...request,
        submissionId: "wake",
        liveOnly: false,
      });
      expect(started.at(-1)).toMatchObject({ outcome: "completed" });
      const runtime = [...host.runtimes.values()][0];
      expect(runtime.auxiliaryIdleTimeoutMs).toBe(3_600_000);
      const custom = await collectProviderHostStream(connection, {
        ...request,
        submissionId: "custom",
        liveOnly: false,
        target: { harness: "codex", providerSessionId: "custom-idle" },
        idleTimeoutMs: 1000,
      });
      expect(custom.at(-1)).toMatchObject({ outcome: "completed" });
      expect(host.runtimes.size).toBe(2);
      await waitUntil(() => host.runtimes.size === 1);
      expect([...host.runtimes.values()][0].runtimeId).toBe(runtime.runtimeId);
    } finally {
      await host.shutdown("live-only test complete");
    }
  });

  // CI 46409696063 reported 5.06 s for startup, two launches and teardown.
  it("launches and exchanges a bounded turn without Hono", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-turn-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const host = spawnHeadlessHost(runtimeRoot);

    try {
      const connection = await waitForAvailableHost(paths, host);
      const request = {
        op: "sessionTurn",
        submissionId: "headless-turn-1",
        target: {
          harness: "claude",
          providerSessionId: "durable-provider-session",
          yaSessionId: "canonical-ya-session",
        },
        message: { text: "answer from the incumbent worker" },
        launch: {
          providerName: "claude",
          projectPath: runtimeRoot,
          options: {},
          runtimeConfig: {},
        },
      };
      const records = await collectProviderHostStream(connection, request);
      expect(records.map((record) => record.type)).toEqual([
        "accepted",
        "providerEvent",
        "providerEvent",
        "providerEvent",
        "terminal",
      ]);
      expect(records[0]).toMatchObject({
        submissionId: "headless-turn-1",
        harness: "claude",
        providerSessionId: "durable-provider-session",
        yaSessionId: "canonical-ya-session",
        sessionOptionsResult: {
          automaticTitle: { requested: false, status: "applied" },
          automaticRecaps: { requested: false, status: "applied" },
          agentProgressSummaries: { requested: false, status: "applied" },
          promptSuggestions: { requested: false, status: "applied" },
        },
      });
      expect(records.at(-1)).toMatchObject({
        outcome: "completed",
        receipt: {
          providerSessionId: "durable-provider-session",
          lastProviderEventSequence: 3,
        },
      });

      const replay = await collectProviderHostStream(connection, request);
      expect(replay).toEqual(records);
      await expect(
        requestProviderHost(
          {
            controlSocketPath: connection.descriptor.controlSocketPath,
            token: connection.token,
            protocolVersion: connection.descriptor.hostProtocolVersion,
          },
          { op: "inventory" },
          INVENTORY_TIMEOUT_MS,
        ),
      ).resolves.toHaveLength(1);
      const conflict = await collectProviderHostStream(connection, {
        ...request,
        message: { text: "a different request with the same id" },
      });
      expect(conflict.at(-1)).toMatchObject({
        type: "error",
        outcome: "submission-id-conflict",
        accepted: false,
      });
      const recoveryPreferenceConflict = await collectProviderHostStream(
        connection,
        {
          ...request,
          resumeRecentRuntime: true,
        },
      );
      expect(recoveryPreferenceConflict.at(-1)).toMatchObject({
        type: "error",
        outcome: "submission-id-conflict",
        accepted: false,
      });
      const ownershipMismatch = await collectProviderHostStream(connection, {
        ...request,
        submissionId: "headless-turn-owner-mismatch",
        target: {
          ...request.target,
          yaSessionId: "not-the-owning-ya-session",
        },
      });
      expect(ownershipMismatch.at(-1)).toMatchObject({
        type: "error",
        outcome: "ownership-unknown",
        accepted: false,
      });
      const incompatible = await collectProviderHostStream(connection, {
        ...request,
        submissionId: "headless-turn-incompatible",
        protocolVersion: 999,
      });
      expect(incompatible.at(-1)).toMatchObject({
        type: "error",
        outcome: "incompatible",
        accepted: false,
      });

      const codexRecords = await collectProviderHostStream(connection, {
        op: "sessionTurn",
        submissionId: "headless-codex-turn",
        target: {
          harness: "codex",
          providerSessionId: "durable-codex-session",
        },
        message: { text: "use the same provider-neutral host path" },
        launch: {
          providerName: "codex",
          projectPath: runtimeRoot,
          options: {},
          runtimeConfig: {},
        },
      });
      expect(codexRecords.at(-1)).toMatchObject({
        type: "terminal",
        outcome: "completed",
        receipt: { providerSessionId: "durable-codex-session" },
      });
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        stopHost(host);
      }
      await waitForChildExit(host).catch(() => host.kill("SIGKILL"));
    }
  }, 35_000);

  // CI 45484393274 exhausted 5 s around host startup, replay, and teardown.
  it("detaches after acceptance and resumes one turn from a record cursor", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-await-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const host = spawnHeadlessHost(runtimeRoot);

    try {
      const connection = await waitForAvailableHost(paths, host);
      const submissionId = "detached-turn-1";
      const accepted = await collectProviderHostUntilAccepted(connection, {
        op: "sessionTurn",
        submissionId,
        target: {
          harness: "claude",
          providerSessionId: "detached-provider-session",
        },
        message: { text: "finish after the first observer detaches" },
        launch: {
          providerName: "claude",
          projectPath: runtimeRoot,
          options: {},
          runtimeConfig: {},
        },
      });
      expect(accepted).toEqual([
        expect.objectContaining({
          type: "accepted",
          submissionId,
          cursor: 1,
        }),
      ]);

      const resumed = await collectProviderHostStream(connection, {
        op: "awaitSessionTurn",
        submissionId,
        afterCursor: 1,
      });
      expect(resumed.map((record) => record.type)).toEqual([
        "providerEvent",
        "providerEvent",
        "providerEvent",
        "terminal",
      ]);
      expect(resumed.map((record) => record.cursor)).toEqual([2, 3, 4, 5]);

      const alreadyTerminal = await collectProviderHostStream(connection, {
        op: "awaitSessionTurn",
        submissionId,
        afterCursor: 5,
      });
      expect(alreadyTerminal).toEqual([
        expect.objectContaining({
          type: "terminal",
          submissionId,
          cursor: 5,
          replay: "terminal-status",
        }),
      ]);
      const beyondRetainedRecords = await collectProviderHostStream(
        connection,
        {
          op: "awaitSessionTurn",
          submissionId,
          afterCursor: 6,
        },
      );
      expect(beyondRetainedRecords).toEqual([
        expect.objectContaining({
          type: "error",
          outcome: "invalid-cursor",
          accepted: false,
        }),
      ]);
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        stopHost(host);
      }
      await waitForChildExit(host).catch(() => host.kill("SIGKILL"));
    }
  }, 35_000);

  // Two host starts take most of this case: 3.7-13.6s on 66 passing Intel
  // macOS CI runs, and past the former 15s limit in 51024464171. Allow 3x that
  // limit. Each wait has its own deadline of 10s or less, so a stuck step
  // still fails first and names itself.
  it("lazily resumes a cleanly stopped runtime for a later turn", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-restart-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const startHost = () => spawnHeadlessHost(runtimeRoot);
    let host = startHost();
    const target = {
      harness: "claude",
      providerSessionId: "restart-provider-session",
      yaSessionId: "restart-ya-session",
    };

    try {
      const firstConnection = await waitForAvailableHost(paths, host);
      const first = await collectProviderHostStream(firstConnection, {
        op: "sessionTurn",
        submissionId: "before-clean-restart",
        target,
        message: { text: "establish the hosted runtime" },
        launch: {
          providerName: "claude",
          projectPath: runtimeRoot,
          options: { model: "restart-model", effort: "high" },
          runtimeConfig: {},
        },
      });
      expect(first.at(-1)).toMatchObject({
        type: "terminal",
        outcome: "completed",
      });

      stopHost(host);
      expect((await waitForChildExit(host)).code).toBe(0);
      expect(existsSync(paths.recentRuntimePath)).toBe(true);
      if (!isWindows)
        expect((await stat(paths.recentRuntimePath)).mode & 0o077).toBe(0);

      host = startHost();
      const replacementConnection = await waitForAvailableHost(paths, host);
      expect(existsSync(paths.recentRuntimePath)).toBe(false);
      const receiptOnlyReplay = await collectProviderHostStream(
        replacementConnection,
        {
          op: "awaitSessionTurn",
          submissionId: "before-clean-restart",
        },
      );
      expect(receiptOnlyReplay).toEqual([
        expect.objectContaining({
          type: "terminal",
          submissionId: "before-clean-restart",
          cursor: null,
          replay: "receipt-only",
          outcome: "completed",
        }),
      ]);
      const ownershipMismatch = await collectProviderHostStream(
        replacementConnection,
        {
          op: "sessionTurn",
          submissionId: "after-clean-restart-owner-mismatch",
          target: { ...target, yaSessionId: "not-the-owning-session" },
          message: { text: "do not use a mismatched recovery recipe" },
          resumeRecentRuntime: true,
        },
      );
      expect(ownershipMismatch).toEqual([
        expect.objectContaining({
          type: "error",
          outcome: "ownership-unknown",
          accepted: false,
        }),
      ]);
      const resumed = await collectProviderHostStream(replacementConnection, {
        op: "sessionTurn",
        submissionId: "after-clean-restart",
        target: {
          harness: target.harness,
          providerSessionId: target.providerSessionId,
        },
        message: { text: "resume through the replacement host" },
        resumeRecentRuntime: true,
      });

      expect(resumed.map((record) => record.type)).toEqual([
        "accepted",
        "providerEvent",
        "providerEvent",
        "providerEvent",
        "terminal",
      ]);
      expect(resumed[0]).toMatchObject({
        providerSessionId: target.providerSessionId,
        yaSessionId: target.yaSessionId,
      });
      expect(resumed.at(-1)).toMatchObject({
        outcome: "completed",
        receipt: { providerSessionId: target.providerSessionId },
      });
      const inventory = (await requestProviderHost(
        {
          controlSocketPath: replacementConnection.descriptor.controlSocketPath,
          token: replacementConnection.token,
          protocolVersion: replacementConnection.descriptor.hostProtocolVersion,
        },
        { op: "inventory" },
        INVENTORY_TIMEOUT_MS,
      )) as Array<{
        providerSessionId: string;
        yaSessionId: string;
        worker: {
          agentLaunchEnvironment: { model: string; effort: string };
        };
      }>;
      expect(inventory).toEqual([
        expect.objectContaining({
          providerSessionId: target.providerSessionId,
          yaSessionId: target.yaSessionId,
          worker: expect.objectContaining({
            agentLaunchEnvironment: expect.objectContaining({
              model: "restart-model",
              effort: "high",
            }),
          }),
        }),
      ]);
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        stopHost(host);
      }
      await waitForChildExit(host).catch(() => host.kill("SIGKILL"));
    }
  }, 45_000);

  it("does not report acceptance before its recovery receipt is durable", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-receipt-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "receipt-token",
      workerPath: fixtureWorker,
      publishTurnReceipts: () => {
        throw new Error("receipt disk unavailable");
      },
    });
    await host.start();

    const records = await collectProviderHostStream(
      {
        descriptor: { controlSocketPath, hostProtocolVersion: 3 },
        token: "receipt-token",
      },
      {
        op: "sessionTurn",
        submissionId: "receipt-failure",
        target: {
          harness: "claude",
          providerSessionId: "receipt-provider-session",
        },
        message: { text: "require durable acceptance" },
        launch: {
          providerName: "claude",
          projectPath: runtimeRoot,
          options: {},
          runtimeConfig: {},
        },
      },
    );

    expect(records).toEqual([
      expect.objectContaining({
        type: "error",
        outcome: "uncertain-after-acceptance",
        accepted: true,
        error: expect.stringContaining("acceptance receipt"),
      }),
    ]);
    await waitUntil(() => host.runtimes.size === 0);
    await host.shutdown("receipt failure test complete");
  });

  it("reports uncertainty when the terminal receipt cannot be persisted", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-receipt-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    let receiptWrites = 0;
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "terminal-receipt-token",
      workerPath: fixtureWorker,
      publishTurnReceipts: () => {
        receiptWrites += 1;
        if (receiptWrites === 2) throw new Error("receipt disk unavailable");
      },
    });
    await host.start();

    const records = await collectProviderHostStream(
      {
        descriptor: { controlSocketPath, hostProtocolVersion: 3 },
        token: "terminal-receipt-token",
      },
      {
        op: "sessionTurn",
        submissionId: "terminal-receipt-failure",
        target: {
          harness: "claude",
          providerSessionId: "terminal-receipt-provider-session",
        },
        message: { text: "require a durable terminal receipt" },
        launch: {
          providerName: "claude",
          projectPath: runtimeRoot,
          options: {},
          runtimeConfig: {},
        },
      },
    );

    expect(records.map((record) => record.type)).toEqual([
      "accepted",
      "providerEvent",
      "providerEvent",
      "providerEvent",
      "error",
    ]);
    expect(records.at(-1)).toMatchObject({
      outcome: "uncertain-after-acceptance",
      accepted: true,
      error: expect.stringContaining("terminal receipt"),
    });
    await waitUntil(() => host.runtimes.size === 0);
    await host.shutdown("terminal receipt failure test complete");
  });

  it("recovers only a stale host with verified process identities", async ({
    skip,
  }) => {
    skip(isWindows, "Needs POSIX process groups");
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-stale-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const owner = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
      },
    );
    const worker = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    if (!owner.pid || !worker.pid)
      throw new Error("fixture process did not start");

    try {
      await waitUntil(
        () =>
          readProcessStartTime(owner.pid ?? 0) !== null &&
          readProcessStartTime(worker.pid ?? 0) !== null,
      );
      const ownerIdentity = captureProcessIdentity(owner.pid);
      const workerStartTime = readProcessStartTime(worker.pid);
      if (!workerStartTime) throw new Error("worker identity unavailable");
      createProviderHostToken(paths.tokenPath);
      writeProviderHostDescriptor(paths, {
        descriptorId: "stale-host",
        hostProtocolVersion: 3,
        features: ["runtime-control"],
        controlSocketPath: paths.controlSocketPath,
        tokenFilePath: paths.tokenPath,
        owner: ownerIdentity,
        startedAt: new Date().toISOString(),
        sourceIdentity: { projectRoot: runtimeRoot },
        buildIdentity: "test",
        processGroups: [
          {
            processGroupId: worker.pid,
            leaderStartTime: workerStartTime,
          },
        ],
      });
      await writeFile(paths.lockPath, `${JSON.stringify(ownerIdentity)}\n`, {
        mode: 0o600,
      });
      writeProviderHostReceipts(paths, [
        {
          submissionId: "accepted-before-recovery",
          state: "accepted",
          accepted: true,
          acceptedAt: "2026-08-12T00:00:00.000Z",
        },
      ]);
      writeProviderHostRecentRuntimes(paths, [
        {
          target: {
            harness: "claude",
            providerSessionId: "must-not-recover-after-crash",
          },
          launch: {
            providerName: "claude",
            projectPath: runtimeRoot,
            options: {},
            runtimeConfig: {},
            reattach: {},
          },
        },
      ]);
      const discovery = await discoverProviderHost(paths, {
        expectedIdentity: {
          sourceIdentity: { projectRoot: runtimeRoot },
          buildIdentity: "test",
        },
        timeoutMs: 50,
      });
      expect(discovery.state).toBe("unresponsive");
      if (discovery.state !== "unresponsive") return;

      await expect(
        recoverProviderHost(paths, discovery.descriptor),
      ).resolves.toEqual({
        outcome: "interrupted-by-host-recovery",
        descriptorId: "stale-host",
        processGroupCount: 1,
        interruptedSubmissionIds: ["accepted-before-recovery"],
      });

      await waitUntil(() => !processGroupAlive(worker.pid ?? 0));
      expect(readProcessStartTime(owner.pid)).toBeNull();
      expect(existsSync(paths.descriptorPath)).toBe(false);
      expect(existsSync(paths.tokenPath)).toBe(false);
      expect(existsSync(paths.lockPath)).toBe(false);
      expect(existsSync(paths.recentRuntimePath)).toBe(false);
      expect(readProviderHostReceipts(paths)).toEqual([
        expect.objectContaining({
          submissionId: "accepted-before-recovery",
          state: "terminal",
          outcome: "interrupted-by-host-recovery",
        }),
      ]);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) {
        owner.kill("SIGKILL");
      }
      if (processGroupAlive(worker.pid)) process.kill(-worker.pid, "SIGKILL");
    }
  });

  it("recovers an abandoned legacy host descriptor written by different sources", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-dead-incompatible-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const owner = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    if (!owner.pid) throw new Error("fixture process did not start");
    const ownerPid = owner.pid;
    await new Promise((resolve) => owner.once("exit", resolve));
    await waitUntil(() => readProcessStartTime(ownerPid) === null);

    createProviderHostToken(paths.tokenPath);
    writeProviderHostDescriptor(paths, {
      descriptorId: "dead-incompatible-host",
      hostProtocolVersion: 3,
      features: ["runtime-control"],
      controlSocketPath: paths.controlSocketPath,
      tokenFilePath: paths.tokenPath,
      owner: { pid: ownerPid, startTime: "exited-before-source-change" },
      startedAt: new Date().toISOString(),
      sourceIdentity: { projectRoot: `${runtimeRoot}-older-sources` },
      buildIdentity: "test",
      processGroups: [],
    });
    const expectedIdentity = {
      sourceIdentity: { projectRoot: runtimeRoot },
      buildIdentity: "test",
    };
    const discovery = await discoverProviderHost(paths, {
      expectedIdentity,
      timeoutMs: 50,
    });
    expect(discovery.state).toBe("unresponsive");
    if (discovery.state !== "unresponsive") return;

    if (isWindows) {
      // Windows has no earlier location to migrate, so this must do nothing.
      await finishLegacyProviderHostMigration(paths);
      expect(existsSync(paths.descriptorPath)).toBe(true);
      await recoverProviderHost(paths, discovery.descriptor);
    } else await finishLegacyProviderHostMigration(paths);
    await expect(
      discoverProviderHost(paths, { expectedIdentity, timeoutMs: 50 }),
    ).resolves.toEqual({ state: "absent" });
  });

  it("fails closed when a stale descriptor PID identity is ambiguous", async ({
    skip,
  }) => {
    skip(isWindows, "Needs POSIX process groups");
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-ambiguous-"),
    );
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    if (!paths) throw new Error("expected provider host paths");
    const owner = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: "ignore",
      },
    );
    if (!owner.pid) throw new Error("fixture process did not start");

    try {
      createProviderHostToken(paths.tokenPath);
      writeProviderHostDescriptor(paths, {
        descriptorId: "ambiguous-host",
        hostProtocolVersion: 3,
        features: ["runtime-control"],
        controlSocketPath: paths.controlSocketPath,
        tokenFilePath: paths.tokenPath,
        owner: { pid: owner.pid, startTime: "not-the-current-process" },
        startedAt: new Date().toISOString(),
        sourceIdentity: { projectRoot: runtimeRoot },
        buildIdentity: "test",
        processGroups: [],
      });
      const discovery = await discoverProviderHost(paths, {
        expectedIdentity: {
          sourceIdentity: { projectRoot: runtimeRoot },
          buildIdentity: "test",
        },
        timeoutMs: 50,
      });
      expect(discovery.state).toBe("unresponsive");
      if (discovery.state !== "unresponsive") return;

      await expect(
        recoverProviderHost(paths, discovery.descriptor),
      ).rejects.toThrow("PID identity is ambiguous");
      expect(readProcessStartTime(owner.pid)).not.toBeNull();
      expect(existsSync(paths.descriptorPath)).toBe(true);
    } finally {
      owner.kill("SIGKILL");
    }
  });

  it("injects the same launch identity locally and remotely", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);

    const launched = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "claude-gateway",
        projectPath: runtimeRoot,
        options: {
          cwd: runtimeRoot,
          model: "gpt-5.6-sol",
          effort: "high",
          remoteEnv: { REMOTE_KEEP_ME: "yes" },
          staticAgentEnvironment: {
            AGENT_SERVER_URL: "http://127.0.0.1/",
            YEP_BROWSER_DEBUG_AGENT_URL: "http://127.0.0.1/browser-debug/v1",
            YEP_BROWSER_DEBUG_CALLER_TOKEN: "boot-token",
          },
        },
      },
      owner,
    );

    expect(launched.worker.agentLaunchEnvironment).toEqual({
      harness: "claude",
      model: "gpt-5.6-sol",
      effort: "high",
      browserDebugUrl: "http://127.0.0.1/browser-debug/v1",
      browserDebugCallerToken: "boot-token",
    });
    expect(launched.worker.remoteAgentLaunchEnvironment).toEqual({
      REMOTE_KEEP_ME: "yes",
      AGENT_SERVER_URL: "http://127.0.0.1/",
      AGENT_LAUNCHER: "yepanywhere",
      AGENT_LAUNCH_HARNESS: "claude",
      AGENT_LAUNCH_MODEL: "gpt-5.6-sol",
      AGENT_LAUNCH_EFFORT: "high",
      YEP_BROWSER_DEBUG_AGENT_URL: "http://127.0.0.1/browser-debug/v1",
      YEP_BROWSER_DEBUG_CALLER_TOKEN: "boot-token",
    });

    await host.shutdown("launch environment test complete");
  });

  it("retains a worker for replacement and reaps it after attach timeout", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      attachTimeoutMs: 150,
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);

    const launched = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "claude",
        projectPath: runtimeRoot,
        options: { cwd: runtimeRoot },
      },
      owner,
    );
    await host.bind({
      runtimeId: launched.runtimeId,
      sessionId: "session-1",
    });
    host.confirmAttach({ runtimeId: launched.runtimeId, generation: "one" });
    expect(processGroupAlive(launched.processGroupId)).toBe(true);

    host.detachGeneration("one");
    host.registeredServers.delete("one");
    host.registeredServers.set("two", owner);
    const reclaimed = host.claim({
      generation: "two",
      sessionId: "session-1",
    });
    expect(reclaimed?.runtimeId).toBe(launched.runtimeId);
    host.confirmAttach({ runtimeId: launched.runtimeId, generation: "two" });

    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(processGroupAlive(launched.processGroupId)).toBe(true);

    host.release({ runtimeId: launched.runtimeId, generation: "two" });
    await waitUntil(() => !processGroupAlive(launched.processGroupId));
    await waitUntil(() => !host.runtimes.has(launched.runtimeId));
    expect(host.runtimes.size).toBe(0);
    await host.shutdown("test complete");
  });

  it("refreshes claimable detached attach deadlines once on new registerServer, not on list/claim or unbound workers", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      attachTimeoutMs: 5_000,
      workerPath: fixtureWorker,
    });
    await host.start();
    const ownerOne = { destroy() {} };
    const ownerTwo = { destroy() {} };
    host.registeredServers.set("one", ownerOne);

    const launchRuntime = async (sessionId?: string) => {
      const launched = await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "launch",
          generation: "one",
          providerName: "claude",
          projectPath: runtimeRoot,
          ...(sessionId ? { sessionId } : {}),
          options: { cwd: runtimeRoot },
        },
        ownerOne,
      );
      if (sessionId) {
        host.confirmAttach({
          runtimeId: launched.runtimeId,
          generation: "one",
        });
      }
      return launched;
    };

    const claimableA = await launchRuntime("session-a");
    const claimableB = await launchRuntime("session-b");
    const unbound = await launchRuntime();
    expect(unbound.providerSessionId).toBeUndefined();

    const terminateSpy = vi
      .spyOn(host, "terminateRuntime")
      .mockResolvedValue(undefined);
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      host.detachGeneration("one");
      host.registeredServers.delete("one");

      vi.advanceTimersByTime(3_000);
      expect(terminateSpy).not.toHaveBeenCalled();

      // Registering a new generation refreshes claimable detached runtimes
      // once (preserving their detach reason), but not unbound runtimes.
      await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "registerServer",
          generation: "two",
        },
        ownerTwo,
      );
      host.registeredServers.set("two", ownerTwo);

      // Past the original 5_000 ms deadline (t = 5_500 ms): unbound reaps,
      // while claimableA and claimableB survive thanks to registerServer.
      vi.advanceTimersByTime(2_500);
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(terminateSpy).toHaveBeenCalledWith(
        unbound.runtimeId,
        "server owner disconnected",
      );

      // Repeated list, sibling claim, and re-registering the same generation
      // must NOT extend claimableB's deadline past registerServer + 5_000 ms.
      const listed = await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "list",
          generation: "two",
        },
        ownerTwo,
      );
      expect(
        listed.map((entry: { sessionId: string }) => entry.sessionId).sort(),
      ).toEqual(["session-a", "session-b"]);

      const claimedA = host.claim({
        generation: "two",
        sessionId: "session-a",
      });
      expect(claimedA?.runtimeId).toBe(claimableA.runtimeId);
      host.confirmAttach({
        runtimeId: claimableA.runtimeId,
        generation: "two",
      });

      await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "registerServer",
          generation: "two",
        },
        ownerTwo,
      );
      await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "list",
          generation: "two",
        },
        ownerTwo,
      );

      // Still inside the registerServer window (t = 7_500 ms < 8_000 ms).
      vi.advanceTimersByTime(2_000);
      expect(terminateSpy).toHaveBeenCalledTimes(1);

      // Past registerServer + 5_000 ms (t = 8_500 ms): unclaimed claimableB
      // reaps with its original detach reason; attached claimableA stays live.
      vi.advanceTimersByTime(1_000);
      expect(terminateSpy).toHaveBeenCalledTimes(2);
      expect(terminateSpy).toHaveBeenCalledWith(
        claimableB.runtimeId,
        "server owner disconnected",
      );
    } finally {
      vi.useRealTimers();
      terminateSpy.mockRestore();
      await host.shutdown("test complete");
    }
  });

  it("reaps all workers on terminal host shutdown", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const launched = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "pi",
        projectPath: runtimeRoot,
        options: { cwd: runtimeRoot },
      },
      owner,
    );

    await host.shutdown("terminal test");

    expect(processGroupAlive(launched.processGroupId)).toBe(false);
    expect(host.runtimes.size).toBe(0);
  });

  it("refuses to launch a second live runtime for one session", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const launchRequest = {
      token: "test-token",
      protocolVersion: 3,
      op: "launch",
      generation: "one",
      providerName: "claude",
      projectPath: runtimeRoot,
      sessionId: "one-session",
      options: { cwd: runtimeRoot },
    };
    const first = await host.handleRequest(launchRequest, owner);
    host.confirmAttach({ runtimeId: first.runtimeId, generation: "one" });

    await expect(host.handleRequest(launchRequest, owner)).rejects.toThrow(
      "Provider session one-session already has a runtime",
    );
    expect(host.runtimes.size).toBe(1);

    await host.shutdown("duplicate launch test complete");
  });

  it("retries failed cleanup before rebinding a closing session", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    let cleanupAttempts = 0;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
      terminateGroup: async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) {
          throw new Error("simulated cleanup failure");
        }
      },
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const first = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "claude",
        projectPath: runtimeRoot,
        sessionId: "recover-session",
        options: { cwd: runtimeRoot },
      },
      owner,
    );
    host.confirmAttach({ runtimeId: first.runtimeId, generation: "one" });

    await expect(
      host.terminateRuntime(first.runtimeId, "simulated failure"),
    ).rejects.toThrow("survived cleanup");
    expect(host.runtimes.get(first.runtimeId)?.state).toBe("closing");
    expect(host.runtimes.get(first.runtimeId)?.terminationPromise).toBeNull();
    expect(
      host.claim({ generation: "one", sessionId: "recover-session" }),
    ).toBeNull();

    const second = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "claude",
        projectPath: runtimeRoot,
        options: { cwd: runtimeRoot },
      },
      owner,
    );
    await host.bind({
      runtimeId: second.runtimeId,
      sessionId: "recover-session",
    });
    host.confirmAttach({ runtimeId: second.runtimeId, generation: "one" });

    expect(host.runtimes.has(first.runtimeId)).toBe(false);
    expect(
      host.claim({ generation: "one", sessionId: "recover-session" })
        ?.runtimeId,
    ).toBe(second.runtimeId);
    expect(cleanupAttempts).toBe(2);

    await host.shutdown("cleanup retry test complete");
  });

  it("serializes concurrent launches after stale cleanup", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    let cleanupAttempts = 0;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
      terminateGroup: async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) {
          throw new Error("simulated cleanup failure");
        }
      },
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const launchRequest = {
      token: "test-token",
      protocolVersion: 3,
      op: "launch",
      generation: "one",
      providerName: "claude",
      projectPath: runtimeRoot,
      sessionId: "replacement-session",
      options: { cwd: runtimeRoot },
    };
    const first = await host.handleRequest(launchRequest, owner);
    host.confirmAttach({ runtimeId: first.runtimeId, generation: "one" });
    await expect(
      host.terminateRuntime(first.runtimeId, "simulated failure"),
    ).rejects.toThrow("survived cleanup");

    const replacements = await Promise.allSettled([
      host.handleRequest(launchRequest, owner),
      host.handleRequest(launchRequest, owner),
    ]);

    expect(
      replacements.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      replacements.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(host.runtimes.size).toBe(1);
    expect(cleanupAttempts).toBe(2);

    await host.shutdown("concurrent replacement test complete");
  });

  it("reaps a claimed runtime when its controller never attaches", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      attachTimeoutMs: 100,
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const launched = await host.handleRequest(
      {
        token: "test-token",
        protocolVersion: 3,
        op: "launch",
        generation: "one",
        providerName: "claude",
        projectPath: runtimeRoot,
        sessionId: "unattached-session",
        options: { cwd: runtimeRoot },
      },
      owner,
    );

    await waitUntil(() => !processGroupAlive(launched.processGroupId));
    await waitUntil(() => !host.runtimes.has(launched.runtimeId));
    await host.shutdown("unattached test complete");
  });

  it("reaps wrapper-lifetime provider resources on terminal shutdown", async ({
    skip,
  }) => {
    skip(isWindows, "Needs POSIX process groups");
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    const owner = { destroy() {} };
    host.registeredServers.set("one", owner);
    const resource = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    if (!resource.pid) throw new Error("resource process did not start");

    try {
      await host.handleRequest(
        {
          token: "test-token",
          protocolVersion: 3,
          op: "retainProcessGroup",
          generation: "one",
          processGroupId: resource.pid,
        },
        owner,
      );
      expect(processGroupAlive(resource.pid)).toBe(true);

      await host.shutdown("terminal resource test");

      expect(processGroupAlive(resource.pid)).toBe(false);
    } finally {
      if (processGroupAlive(resource.pid)) {
        process.kill(-resource.pid, "SIGKILL");
      }
    }
  });

  it("does not signal a process group whose native identity changed", async ({
    skip,
  }) => {
    skip(isWindows, "Needs POSIX process groups");
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-host-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    const resource = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    if (!resource.pid) throw new Error("resource process did not start");
    host.retainedProcessGroups.set(resource.pid, {
      processGroupId: resource.pid,
      leaderStartTime: "not-the-current-process",
    });

    try {
      await expect(host.shutdown("stale identity test")).rejects.toThrow(
        "survived shutdown",
      );
      expect(processGroupAlive(resource.pid)).toBe(true);
    } finally {
      if (processGroupAlive(resource.pid)) {
        process.kill(-resource.pid, "SIGKILL");
      }
    }
  });

  it("transfers instruction history larger than the host launch limit over worker RPC", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-history-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "history-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "history-token";
    process.env.YEP_SERVER_GENERATION = "instruction-history";
    expect(await initializeProviderRuntimeHost()).toBe(true);
    try {
      const session = await startHostedProviderSession(
        "claude",
        {
          cwd: runtimeRoot,
          instructionReadHistory: Array.from({ length: 64 }, (_, i) => ({
            type: "user" as const,
            uuid: `history-${i}`,
            content: "x".repeat(20000),
          })),
        },
        {},
      );
      await session.abort();
    } finally {
      await host.shutdown("instruction history complete");
    }
  });

  it("holds replayed callbacks until Process installs its handlers", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-proxy-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "callback-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "callback-token";
    process.env.YEP_SERVER_GENERATION = "callbacks";
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("USE_MOCK_SDK", "true");
    expect(await ensureProviderRuntimeHost()).toBe(true);
    let approvalCount = 0;
    const session = await startHostedProviderSession(
      "claude",
      {
        cwd: runtimeRoot,
        onToolApproval: async () => {
          approvalCount += 1;
          return { behavior: "allow" };
        },
      },
      {},
    );

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(approvalCount).toBe(0);
    session.activateCallbacks?.();
    await waitUntil(() => approvalCount === 1);

    await session.abort();
    await host.shutdown("callback test complete");
  });

  it("propagates provider approval cancellation to the active callback", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-proxy-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "approval-cancel-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "approval-cancel-token";
    process.env.YEP_SERVER_GENERATION = "approval-cancel";
    expect(await initializeProviderRuntimeHost()).toBe(true);
    let callbackStarted = false;
    let callbackAborted = false;
    const session = await startHostedProviderSession(
      "pi",
      {
        cwd: runtimeRoot,
        onToolApproval: async (_toolName, _input, options) => {
          callbackStarted = true;
          return await new Promise((resolve) => {
            options.signal.addEventListener(
              "abort",
              () => {
                callbackAborted = true;
                resolve({ behavior: "deny", message: "cancelled" });
              },
              { once: true },
            );
            // Cancel only after the real callback has installed its listener.
            void session.probeLiveness?.();
          });
        },
      },
      {},
    );
    session.activateCallbacks?.();

    await waitUntil(() => callbackStarted && callbackAborted);

    await session.abort();
    await host.shutdown("approval cancellation test complete");
  });

  it("omits API advertisement for ineligible launches against an older host", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "old-api-host-"));
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "old-api-token",
      workerPath: fixtureWorker,
    });
    const handle = host.handleRequest.bind(host);
    vi.spyOn(host, "handleRequest").mockImplementation(
      async (request: Record<string, unknown>, owner: unknown) => {
        const result = await handle(request, owner);
        return request.op === "status"
          ? {
              ...result,
              features: [
                "session-creation-owner-v1",
                "session-creation-codex-v1",
              ],
            }
          : result;
      },
    );
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "old-api-token";
    process.env.YEP_SERVER_GENERATION = "old-api";
    try {
      expect(await initializeProviderRuntimeHost()).toBe(true);
      await expect(assertHostedCreationSupport("pi")).rejects.toMatchObject({
        name: "ProviderHostOutdated",
        missingFeatures: ["session-creation-pi-v1"],
      });
      await expect(
        assertHostedCreationSupport("opencode"),
      ).rejects.toBeInstanceOf(ProviderHostOutdated);
      for (const provider of ["opencode", "codex"] as const) {
        const session = await startHostedProviderSession(
          provider,
          {
            cwd: runtimeRoot,
            permissionMode: "default",
            agentApi: { serverId: "old-profile" },
          },
          {},
        );
        await session.abort();
      }
      for (const provider of ["claude", "pi"] as const) {
        await expect(
          startHostedProviderSession(
            provider,
            { cwd: runtimeRoot, agentApi: { serverId: "old-profile" } },
            {},
          ),
        ).rejects.toThrow("Restart the provider host");
      }
    } finally {
      await host.shutdown("old host qualification complete");
    }
  });

  // Three real workers, controller replacement and HTTP/receipt round trips:
  // CI completed in 4.124 s and exhausted 5 s in run 41626829224. Budget 4x
  // that observed limit; this case asserts routing, not startup performance.
  it("routes real agent HTTP reads through the worker socket across controller replacement", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "api-host-"));
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "api-host-token",
      workerPath: join(dirname(fixtureWorker), "agent-api-runtime-worker.ts"),
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "api-host-token";
    process.env.YEP_SERVER_GENERATION = "api-first";
    const database = openSqliteOrThrow(":memory:");
    migrateDiscoveryDatabase(database);
    const receiptStore = new ApiReceiptStore(database);
    let launches = 0,
      inputs = 0;
    let consumeInput = () => {};
    const commands = new SessionCommands(
      "profile-api-host",
      receiptStore,
      {
        async start() {
          launches++;
          return { sessionId: "created-native" };
        },
        canSend: () => true,
        send(_id, _request, _receipt, consumed) {
          inputs++;
          consumeInput = consumed;
          return { accepted: true };
        },
      },
      () => true,
    );
    const core = new CoreApi("profile-api-host", {
      commands,
      projects: async () => ({
        items: [
          { id: "worker-project", name: "worker project", path: runtimeRoot },
        ],
      }),
      sessions: async () => ({
        items: [
          {
            id: "api-fixture",
            projectId: "worker-project",
            provider: "claude",
            title: null,
            updatedAt: "",
            state: "idle",
          },
        ],
      }),
      followConversation: async (_id, query) => ({
        cursor: query.after ?? "c1." + "a".repeat(64),
        changed: false,
        reset: false,
        conversation: null,
      }),
      conversation: async (_id, query) => {
        throw new CoreApiError(
          query.anchorMessageId
            ? "anchor_unavailable"
            : "conversation_unavailable",
          "History unavailable",
          query.anchorMessageId ? 404 : 503,
        );
      },
      providers: async () => [
        {
          id: "claude",
          name: "Claude",
          supportsSteering: true,
          supportsPermissionMode: true,
        },
      ],
    });
    const options = {
      cwd: runtimeRoot,
      agentApi: {
        serverId: "profile-api-host",
        management: true,
        peerAccess: true,
        peerGrantId: "87b28c33-f5d7-449a-b698-4f3df72f79ae",
      },
      onAgentApiRead: core.read.bind(core),
    };
    try {
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const first = await startHostedProviderSession("claude", options, {});
      expect((await first.iterator.next()).value?.session_id).toBe(
        "api-fixture",
      );
      first.queue.push({ text: "/v0/servers/profile-api-host/projects" });
      const result = (await first.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body).items[0].id).toBe("worker-project");
      for (const [suffix, code, status] of [
        ["", "conversation_unavailable", 503],
        ["?anchorMessageId=missing", "anchor_unavailable", 404],
        ["?anchorMessageID=misspelled", "invalid_request", 400],
        ["?maxMessages=0", "invalid_request", 400],
        ["?maxMessages=1000000000", "invalid_request", 400],
      ] as const) {
        first.queue.push({
          text:
            "/v0/servers/profile-api-host/sessions/api-fixture/conversation" +
            suffix,
        });
        const failure = (await first.iterator.next()).value!.apiResult as {
          status: number;
          body: string;
        };
        expect(failure.status).toBe(status);
        expect(JSON.parse(failure.body).error.code).toBe(code);
      }
      first.queue.push({
        text:
          "/v0/servers/profile-api-host/sessions/api-fixture/conversation/follow?after=c1." +
          "a".repeat(64) +
          "&waitMs=0",
      });
      const followed = (await first.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(followed.status).toBe(200);
      expect(JSON.parse(followed.body)).toMatchObject({
        changed: false,
        conversation: null,
      });
      const createBody = {
        requestId: "bridge-create-1",
        projectId: "worker-project",
        provider: "claude",
        prompt: "Review",
      };
      first.queue.push({
        text: JSON.stringify({
          path: "/v0/servers/profile-api-host/sessions",
          body: createBody,
        }),
      });
      const created = (await first.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(created.status).toBe(202);
      const receipt = JSON.parse(created.body);
      expect(receipt.creator).toMatchObject({
        sessionId: "api-fixture",
        serverId: "profile-api-host",
      });
      first.queue.push({
        text: JSON.stringify({
          path: "/v0/servers/profile-api-host/sessions",
          body: createBody,
        }),
      });
      const repeated = (await first.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(JSON.parse(repeated.body).id).toBe(receipt.id);
      expect(launches).toBe(1);
      const sendBody = {
        requestId: "bridge-message-1",
        type: "prompt",
        text: "Follow up",
      };
      const sendPath =
        "/v0/servers/profile-api-host/sessions/api-fixture/inputs";
      first.queue.push({
        text: JSON.stringify({ path: sendPath, body: sendBody }),
        uuid: "proxy-batch",
        metadata: { apiSubmissionIds: ["proxy-api-A", "proxy-api-B"] },
      });
      const sent = (await first.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(sent.status).toBe(202);
      const inputReceipt = JSON.parse(sent.body);
      expect(inputReceipt.creator.sessionId).toBe("api-fixture");
      expect(first.queue.hasYieldedApiInput?.("proxy-api-A")).toBe(true);
      expect(first.queue.hasYieldedApiInput?.("proxy-api-B")).toBe(true);
      const receiptPath = `/v0/servers/profile-api-host/receipts/${inputReceipt.id}/follow`;
      first.queue.push({ text: receiptPath + "?waitMS=0" });
      expect(
        ((await first.iterator.next()).value!.apiResult as { status: number })
          .status,
      ).toBe(400);
      first.queue.push({ text: receiptPath + "?waitMs=0" });
      const beforeInput = JSON.parse(
        ((await first.iterator.next()).value!.apiResult as { body: string })
          .body,
      );
      expect(beforeInput.receipt.delivery).toBe("unknown");
      consumeInput();
      first.queue.push({
        text: receiptPath + "?waitMs=0&after=" + beforeInput.cursor,
      });
      const consumedInput = JSON.parse(
        ((await first.iterator.next()).value!.apiResult as { body: string })
          .body,
      );
      expect(consumedInput).toMatchObject({
        changed: true,
        receipt: {
          id: inputReceipt.id,
          delivery: "consumed",
          completion: "unknown",
        },
      });
      await first.publishAgentctlSessionId?.("api-fixture");
      const waiting = first.iterator.next();
      await first.detachForServerReload?.();
      await waiting;
      closeProviderRuntimeHostRegistration();
      process.env.YEP_SERVER_GENERATION = "api-second";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const second = await startHostedProviderSession(
        "claude",
        { ...options, resumeSessionId: "api-fixture" },
        {},
      );
      second.queue.push({ text: "/v0/me" });
      const me = (await second.iterator.next()).value!.apiResult as {
        status: number;
        body: string;
      };
      expect(me.status).toBe(200);
      expect(JSON.parse(me.body).session.id).toBe("api-fixture");
      second.queue.push({ text: "/v0/servers/profile-api-host/projects" });
      expect(
        (
          (await second.iterator.next()).value!.apiResult as {
            status: number;
          }
        ).status,
      ).toBe(200);
      second.queue.push({
        text: JSON.stringify({ path: sendPath, body: sendBody }),
      });
      const replayedInput = JSON.parse(
        ((await second.iterator.next()).value!.apiResult as { body: string })
          .body,
      );
      expect(replayedInput).toMatchObject({
        id: inputReceipt.id,
        delivery: "consumed",
      });
      expect(inputs).toBe(1);
      const localOnly = await startHostedProviderSession(
        "claude",
        {
          ...options,
          agentApi: {
            serverId: "profile-api-host",
            management: false,
            peerAccess: true,
            peerGrantId: options.agentApi.peerGrantId,
          },
        },
        {},
      );
      await localOnly.iterator.next();
      expect(second.revokePeerAgentApiAccess).toBeTypeOf("function");
      expect(localOnly.revokePeerAgentApiAccess).toBeUndefined();
      await revokeHostedPeerAgentApiAccess(
        "profile-api-host",
        "a0f91728-4f90-40b5-a14e-cee011990459",
      );
      second.queue.push({ text: "/v0/me" });
      expect(
        (
          (await second.iterator.next()).value!.apiResult as {
            status: number;
          }
        ).status,
      ).toBe(200);
      await revokeHostedPeerAgentApiAccess(
        "profile-api-host",
        options.agentApi.peerGrantId,
      );
      localOnly.queue.push({ text: "/v0/me" });
      expect(
        (
          (await localOnly.iterator.next()).value!.apiResult as {
            status: number;
          }
        ).status,
      ).toBe(200);
      second.queue.push({ text: "/v0/me" });
      expect([0, 401]).toContain(
        (
          (await second.iterator.next()).value!.apiResult as {
            status: number;
          }
        ).status,
      );
      const other = await startHostedProviderSession(
        "claude",
        { ...options, agentApi: { serverId: "other-profile" } },
        {},
      );
      await other.iterator.next();
      await revokeHostedAgentApiAccess("profile-api-host");
      other.queue.push({ text: "/v0/me" });
      expect(
        ((await other.iterator.next()).value!.apiResult as { status: number })
          .status,
      ).toBe(200);
      second.queue.push({ text: "/v0/me" });
      expect([0, 401]).toContain(
        (
          (await second.iterator.next()).value!.apiResult as {
            status: number;
          }
        ).status,
      );
      await second.abort();
      await localOnly.abort();
      await other.abort();
    } finally {
      commands.close();
      await commands.idle();
      receiptStore.close();
      database.close();
      await host.shutdown("agent HTTP test complete");
    }
  }, 40_000);

  it("reattaches the Claude Gateway proxy to the same worker and service", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-proxy-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "proxy-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "proxy-token";
    process.env.YEP_SERVER_GENERATION = "one";
    expect(await initializeProviderRuntimeHost()).toBe(true);

    const model = "shared-model";
    const services = ["svc-a", "svc-b"].map((id) => ({
      ...legacyGatewayServiceEntry(`https://${id}.example.test`),
      id,
      effortLevels: ["low" as const],
    }));
    let defaultAdvertisesModel = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json({
          data:
            url.startsWith(services[1]!.url) || defaultAdvertisesModel
              ? [{ id: model }]
              : [],
        }),
      ),
    );
    await ClaudeGatewayProvider.configureGatewayServices({ services });
    const provider = getProvider("claude-gateway")!;
    try {
      const first = await provider.startSession({ cwd: runtimeRoot, model });
      expect(first.gatewayServiceId).toBe("svc-b");
      const firstEvent = await first.iterator.next();
      expect(firstEvent.value).toMatchObject({
        session_id: "fake-session-1",
        gatewayRoute: { serviceId: "svc-b", modelId: model },
      });
      expect(first.initializedSessionId).toBeUndefined();
      expect(first.getRuntimeUnviewedSince?.()).toBeInstanceOf(Date);
      await first.setRuntimeViewerPresence?.(true);
      expect(first.getRuntimeUnviewedSince?.()).toBeUndefined();
      await first.setRuntimeViewerPresence?.(false);
      const unviewedSince = first.getRuntimeUnviewedSince?.()?.toISOString();
      expect(unviewedSince).toBeDefined();
      const waitingForMore = first.iterator.next();
      await first.publishAgentctlSessionId?.("canonical-session");
      await first.detachForServerReload?.();
      await expect(waitingForMore).resolves.toEqual({
        done: true,
        value: undefined,
      });

      closeProviderRuntimeHostRegistration();
      process.env.YEP_SERVER_GENERATION = "two";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      defaultAdvertisesModel = true;
      await provider.getAvailableModels();
      expect(ClaudeGatewayProvider.qualifiedIdsForBareModel(model)).toEqual([
        `svc-a::${model}`,
        `svc-b::${model}`,
      ]);
      const second = await provider.startSession({
        cwd: runtimeRoot,
        model,
        retainedRuntimeOnly: true,
        resumeSessionId: "canonical-session",
        getSessionChildEnv: () => ({
          AGENT_SERVER_URL: "http://127.0.0.1/",
          YEP_BROWSER_DEBUG_AGENT_URL: "http://127.0.0.1/browser-debug/v1",
          YEP_BROWSER_DEBUG_CALLER_TOKEN: "second-boot-token",
          UNRELATED_SECRET: "must-not-pass",
          PLANNOTATOR_PORT: "19432",
          AGENT_VHOST_ENV_NAMES: '["PLANNOTATOR_PORT"]',
        }),
      });
      // The retained worker acknowledged the first generation's init, so the
      // reattached proxy reports provider identity without a replayed init.
      expect(second.initializedSessionId).toBe("canonical-session");
      // The replacement server resolved no endpoint of its own for this resume;
      // the worker is still bound to the one it launched against.
      expect(second.gatewayServiceId).toBe("svc-b");
      expect(second.pid).toBe(first.pid);
      const secondEvent = await second.iterator.next();
      expect(secondEvent.value?.session_id).toBe("fake-session-2");
      const environmentEvent = await second.iterator.next();
      expect(environmentEvent.value).toMatchObject({
        status: "browser-debug-environment-published",
        browserDebugEnvironment: {
          AGENT_SERVER_URL: "http://127.0.0.1/",
          YEP_BROWSER_DEBUG_AGENT_URL: "http://127.0.0.1/browser-debug/v1",
          YEP_BROWSER_DEBUG_CALLER_TOKEN: "second-boot-token",
        },
      });
      expect(environmentEvent.value).toHaveProperty(
        "browserDebugEnvironment.PLANNOTATOR_PORT",
        "19432",
      );
      expect(environmentEvent.value).not.toHaveProperty(
        "browserDebugEnvironment.UNRELATED_SECRET",
      );
      expect(second.getRuntimeUnviewedSince?.()?.toISOString()).toBe(
        unviewedSince,
      );
      expect(host.runtimes.size).toBe(1);

      await second.abort();
      await waitUntil(() => host.runtimes.size === 0);
    } finally {
      await host.shutdown("proxy test complete");
      await ClaudeGatewayProvider.configureGatewayServices({ services: [] });
      vi.unstubAllGlobals();
    }
  });

  it("keeps a bound native continuation fenced across controller loss and recent recipes", async () => {
    const root = await mkdtemp(join(runtimeTmpDir, "ya-bound-worker-"));
    temporaryPaths.push(root);
    const recent: unknown[][] = [];
    const host = new ProviderRuntimeHost({
      runtimeDir: root,
      controlSocketPath: hostEndpoint(root),
      token: "bound-token",
      workerPath: join(
        dirname(fixtureWorker),
        "bound-provider-runtime-worker.ts",
      ),
      publishRecentRuntimes: (entries) => {
        recent.push(entries);
      },
    });
    const binding = {
      version: 1,
      sessionId: parseYaSessionId("public-bound-session"),
      native: nativeSessionRef(
        "claude",
        root,
        parseNativeSessionId("native-bound-session"),
      ),
    };
    let current = true;
    const options = {
      cwd: root,
      model: "hold-ready",
      publicSessionId: binding.sessionId,
      resumeSessionId: binding.native.id,
      nativeResumeSource: {
        native: binding.native,
        projectId: toUrlProjectId(root),
      },
      assertResumeAdmission: () => {
        if (!current) throw new Error("saved session was deleted");
      },
    };
    try {
      await host.start();
      process.env.YEP_PROVIDER_RUNTIME_SOCKET = hostEndpoint(root);
      process.env.YEP_PROVIDER_RUNTIME_TOKEN = "bound-token";
      process.env.YEP_SERVER_GENERATION = "bound-first";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const {
        assertResumeAdmission: _assertResumeAdmission,
        ...workerOptions
      } = options;
      const launch = host.handleRequest({
        op: "launch",
        token: "bound-token",
        protocolVersion: 3,
        generation: "bound-first",
        providerName: "claude",
        projectPath: root,
        sessionId: binding.sessionId,
        binding,
        options: workerOptions,
      });
      await waitUntil(() => host.runtimes.size === 1);
      const entry = [...host.runtimes.values()][0];
      // The replacement must not claim P while its worker has no metadata
      // or listener yet. A held OS worker makes this race deterministic.
      await new Promise<void>((resolve) =>
        entry.child.on("message", (message: { type?: string }) => {
          if (message.type === "fixtureHoldingReady") resolve();
        }),
      );
      expect(() =>
        host.claim({
          sessionId: binding.sessionId,
          generation: "bound-first",
          binding,
          workerProtocolVersion: 3,
        }),
      ).toThrow("not ready");
      expect(entry.attachedServerGeneration).toBe("bound-first");
      entry.child.send({ type: "fixtureReady" });
      const launched = await launch;
      expect(entry.sessionId).toBe(binding.sessionId);
      expect(entry.providerSessionId).toBe(binding.native.id);
      expect(entry.creation).toBeUndefined();
      const publicInventory = await getProviderHostInventory();
      const [runtime] = publicInventory;
      assert(runtime);
      expect(runtime).not.toHaveProperty("binding");
      expect(runtime.worker).not.toHaveProperty("binding");
      expect(() =>
        host.claim({ sessionId: binding.sessionId, generation: "bound-first" }),
      ).toThrow("exact native binding");
      expect(() =>
        host.claim({
          sessionId: binding.sessionId,
          generation: "bound-first",
          binding: {
            ...binding,
            native: { ...binding.native, storageScope: join(root, "foreign") },
          },
          workerProtocolVersion: 3,
        }),
      ).toThrow("exact native binding");
      // Exercise the worker's abrupt socket-close release path, without an
      // app-originated release request supplying the fields on its behalf.
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection(launched.socketPath);
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("error", reject);
        socket.on("connect", () =>
          socket.write(
            JSON.stringify({
              type: "attach",
              token: "bound-token",
              protocolVersion: 3,
              generation: "bound-first",
              binding,
            }) + "\n",
          ),
        );
        socket.on("data", (chunk) => {
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop()!;
          for (const line of lines) {
            const frame = JSON.parse(line);
            if (frame.type === "error") reject(new Error(frame.error));
            if (frame.type === "event") {
              expect(frame.message.session_id).toBe(binding.native.id);
              socket.end(
                JSON.stringify({ type: "ack", sequence: frame.sequence }) +
                  "\n",
              );
            }
          }
        });
        socket.on("close", () => resolve());
      });
      await waitUntil(() => !entry.attachedServerGeneration);
      closeProviderRuntimeHostRegistration();
      process.env.YEP_SERVER_GENERATION = "bound-second";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const second = await startHostedProviderSession("claude", options, {});
      expect(second.initializedSessionId).toBe(binding.native.id);
      await expect(
        second.publishAgentctlSessionId?.(binding.native.id),
      ).rejects.toThrow("YA identity");
      await second.publishAgentctlSessionId?.(binding.sessionId);
      expect([...host.runtimes.values()][0].pid).toBe(entry.pid);
      second.queue.push({ text: "LATER_ONCE" });
      expect((await second.iterator.next()).value?.message?.content).toBe(
        "LATER_ONCE",
      );
      expect((await second.iterator.next()).value?.type).toBe("result");
      current = false;
      const depth = second.queue.depth;
      expect(() => second.queue.push({ text: "STALE_INPUT" })).toThrow(
        "deleted",
      );
      expect(second.queue.depth).toBe(depth);
      await second.detachForServerReload?.();
      await host.shutdown("bound proof complete");
      expect(recent).toHaveLength(1);
      expect(recent[0]).toMatchObject([
        {
          target: {
            yaSessionId: binding.sessionId,
            providerSessionId: binding.native.id,
          },
          launch: { binding },
        },
      ]);
      const paths = resolveProviderHostPaths({
        YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(root),
      });
      assert(paths);
      const [recipes] = recent;
      assert(recipes);
      writeProviderHostRecentRuntimes(paths, recipes);
      expect(
        JSON.parse(await readFile(paths.recentRuntimePath, "utf8")).version,
      ).toBe(2);
      expect(
        consumeProviderHostRecentRuntimes(paths)[0].launch.binding,
      ).toEqual(binding);
    } finally {
      await host.shutdown("bound fixture cleanup");
    }
  });

  it("restores a stored legacy Supervisor session through the retained worker only", async () => {
    const root = await mkdtemp(join(runtimeTmpDir, "ya-legacy-cold-"));
    temporaryPaths.push(root);
    const host = new ProviderRuntimeHost({
      runtimeDir: root,
      controlSocketPath: hostEndpoint(root),
      token: "legacy-cold",
      workerPath: fixtureWorker,
    });
    const database = openSqliteOrThrow(join(root, "metadata.sqlite"));
    migrateDiscoveryDatabase(database);
    const metadata = new SessionMetadataService({ dataDir: root, database });
    await metadata.initialize();
    const nativeId = parseNativeSessionId("legacy-retained-native");
    const identity = metadata.identities.adoptDiscovered({
      provider: "claude",
      native: nativeSessionRef("claude", root, nativeId),
      projectId: toUrlProjectId(root),
      createdAt: new Date().toISOString(),
    });
    const provider = {
      name: "claude",
      runtimeOwner: "host",
      supportsNativeResumeSource: true,
      displayName: "controlled legacy hosted adapter",
      supportsPermissionMode: true,
      supportsThinkingToggle: false,
      supportsSlashCommands: false,
      supportsSteering: false,
      isInstalled: async () => true,
      isAuthenticated: async () => true,
      getAvailableModels: async () => [],
      getAuthStatus: async () => ({
        installed: true,
        authenticated: true,
        enabled: true,
      }),
      startSession: (options) =>
        startHostedProviderSession("claude", options, {}),
    } satisfies AgentProvider;
    const supervisor = new Supervisor({
      provider,
      sessionMetadataService: metadata,
    });
    try {
      await host.start();
      process.env.YEP_PROVIDER_RUNTIME_SOCKET = hostEndpoint(root);
      process.env.YEP_PROVIDER_RUNTIME_TOKEN = "legacy-cold";
      process.env.YEP_SERVER_GENERATION = "legacy-first";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      const first = await startHostedProviderSession(
        "claude",
        { cwd: root, newSessionId: identity.sessionId },
        {},
      );
      expect((await first.iterator.next()).value?.session_id).toBe(
        identity.sessionId,
      );
      await first.publishAgentctlSessionId?.(identity.sessionId);
      const pid = [...host.runtimes.values()][0].pid;
      await first.detachForServerReload?.();
      closeProviderRuntimeHostRegistration();
      process.env.YEP_SERVER_GENERATION = "legacy-replacement";
      expect(await initializeProviderRuntimeHost()).toBe(true);
      expect(
        metadata.creations.getForSession(identity.sessionId),
      ).toBeUndefined();
      const restored = await supervisor.reactivateSession(
        root,
        identity.sessionId,
        "bypassPermissions",
      );
      expect(await restored.waitForProviderSessionId()).toBe(
        identity.sessionId,
      );
      expect(restored.sessionId).toBe(identity.sessionId);
      expect(host.runtimes.size).toBe(1);
      expect([...host.runtimes.values()][0].pid).toBe(pid);
      await expect(
        supervisor.reconfigureProcess(restored.id, {
          thinking: { type: "enabled", budgetTokens: 1024 },
        }),
      ).rejects.toThrow("cannot replace its provider owner");
      expect([...host.runtimes.values()][0].pid).toBe(pid);
      expect(restored.isTerminated).toBe(false);
      await supervisor.abortProcess(restored.id);
      await waitUntil(() => host.runtimes.size === 0);
      await expect(
        supervisor.reactivateSession(root, identity.sessionId),
      ).rejects.toThrow("Retained provider owner is unavailable");
      expect(host.runtimes.size).toBe(0);
    } finally {
      for (const process of supervisor.getAllProcesses())
        await supervisor.abortProcess(process.id);
      await supervisor.stopBackgroundTasks();
      await host.shutdown("legacy cold proof complete");
      metadata.creations.close();
      database.close();
    }
  });

  it("reattaches only the same router binding", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-router-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "proxy-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "proxy-token";
    process.env.YEP_SERVER_GENERATION = "one";
    expect(await initializeProviderRuntimeHost()).toBe(true);
    const routerLaunch = {
      bindingId: "original",
      accountId: "account",
      baseUrl: "http://127.0.0.1:8417/codex",
      token: "synthetic-inference-secret",
    };
    const first = await startHostedProviderSession(
      "codex",
      { cwd: runtimeRoot, routerLaunch },
      {},
    );
    await first.iterator.next();
    await first.publishAgentctlSessionId?.("routed-session");
    const pending = first.iterator.next();
    await first.detachForServerReload?.();
    await pending;
    closeProviderRuntimeHostRegistration();
    process.env.YEP_SERVER_GENERATION = "two";
    expect(await initializeProviderRuntimeHost()).toBe(true);
    await expect(
      startHostedProviderSession(
        "codex",
        {
          cwd: runtimeRoot,
          resumeSessionId: "routed-session",
          routerLaunch: { ...routerLaunch, bindingId: "different" },
        },
        {},
      ),
    ).rejects.toThrow("router binding");
    const second = await startHostedProviderSession(
      "codex",
      { cwd: runtimeRoot, resumeSessionId: "routed-session", routerLaunch },
      {},
    );
    expect(second.initializedSessionId).toBe("routed-session");
    expect(host.runtimes.size).toBe(1);
    await second.abort();
    await host.shutdown("router reattachment proof complete");
  });

  it("replaces a retained runtime when its network boundary changes", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "provider-proxy-test-"),
    );
    temporaryPaths.push(runtimeRoot);
    const controlSocketPath = hostEndpoint(runtimeRoot);
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath,
      token: "sandbox-boundary-token",
      workerPath: fixtureWorker,
    });
    await host.start();
    process.env.YEP_PROVIDER_RUNTIME_SOCKET = controlSocketPath;
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = "sandbox-boundary-token";
    process.env.YEP_SERVER_GENERATION = "sandbox-boundary-one";
    expect(await initializeProviderRuntimeHost()).toBe(true);

    const first = await startHostedProviderSession(
      "claude",
      {
        cwd: runtimeRoot,
        sessionSandboxOptions: {
          level: "project-write",
          networkFirewall: false,
          provider: "claude",
          projectPath: runtimeRoot,
        },
      },
      {},
    );
    await first.iterator.next();
    await first.publishAgentctlSessionId?.("sandbox-boundary-session");
    const firstRuntimeId = [...host.runtimes.keys()][0];
    await first.detachForServerReload?.();

    closeProviderRuntimeHostRegistration();
    process.env.YEP_SERVER_GENERATION = "sandbox-boundary-two";
    expect(await initializeProviderRuntimeHost()).toBe(true);
    const second = await startHostedProviderSession(
      "claude",
      {
        cwd: runtimeRoot,
        resumeSessionId: "sandbox-boundary-session",
        sessionSandboxOptions: {
          level: "project-write",
          networkFirewall: true,
          provider: "claude",
          projectPath: runtimeRoot,
        },
      },
      {},
    );
    await second.iterator.next();

    expect(host.runtimes.size).toBe(1);
    expect([...host.runtimes.keys()][0]).not.toBe(firstRuntimeId);

    await second.abort();
    await waitUntil(() => host.runtimes.size === 0);
    await host.shutdown("sandbox boundary replacement test complete");
  });
});

describe.skipIf(!isWindows)("ProviderRuntimeHost on Windows", () => {
  vi.setConfig({ testTimeout: 60_000 });
  const launchProbe = join(
    dirname(fixtureWorker),
    "negotiating-provider-runtime-worker.mjs",
  );
  const identity = (runtimeRoot: string) => ({
    sourceIdentity: { projectRoot: runtimeRoot },
    buildIdentity: "test",
  });
  async function stalePaths(prefix: string) {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, prefix));
    temporaryPaths.push(runtimeRoot);
    const paths = resolveProviderHostPaths({
      YEP_PROVIDER_HOST_RUNTIME_DIR: stableDirectory(runtimeRoot),
    });
    assert(paths);
    createProviderHostToken(paths.tokenPath);
    return { paths, expectedIdentity: identity(runtimeRoot) };
  }
  function idleProcess(): ChildProcess & { pid: number } {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true },
    );
    assert(child.pid);
    return child as ChildProcess & { pid: number };
  }
  function writeStaleDescriptor(
    paths: NonNullable<ReturnType<typeof resolveProviderHostPaths>>,
    owner: { pid: number; startTime: string },
    expectedIdentity: ReturnType<typeof identity>,
    processGroups: object[] = [],
  ) {
    writeProviderHostDescriptor(paths, {
      descriptorId: "stale-host",
      hostProtocolVersion: 3,
      features: ["runtime-control"],
      controlSocketPath: paths.controlSocketPath,
      tokenFilePath: paths.tokenPath,
      owner,
      startedAt: new Date().toISOString(),
      ...expectedIdentity,
      processGroups,
    });
  }

  it("never recovers a live owner that misses a status reply, then reaps its Job once it is gone", async () => {
    const { paths, expectedIdentity } = await stalePaths("ya-win-stale-");
    const owner = idleProcess();
    const worker = idleProcess();
    const jobs = new WindowsJobManager();
    const jobName = formatWindowsJobName("stale", "host", String(worker.pid));
    try {
      await jobs.start();
      const { startTime } = await jobs.createAndAssignUnarmed(
        jobName,
        worker.pid,
      );
      const ownerIdentity = captureProcessIdentity(owner.pid);
      writeStaleDescriptor(paths, ownerIdentity, expectedIdentity, [
        { processGroupId: worker.pid, leaderStartTime: startTime, jobName },
      ]);
      await writeFile(paths.lockPath, `${JSON.stringify(ownerIdentity)}\n`);
      writeProviderHostReceipts(paths, [
        {
          submissionId: "accepted-before-recovery",
          state: "accepted",
          acceptedAt: "2026-08-12T00:00:00.000Z",
        },
      ]);

      // Accepts the connection and never answers, like a stalled host.
      const stalled = createServer();
      await new Promise<void>((resolve) =>
        stalled.listen(paths.controlSocketPath, resolve),
      );
      const live = await discoverProviderHost(paths, {
        expectedIdentity,
        timeoutMs: 50,
      });
      stalled.close();
      expect(live).toMatchObject({
        state: "unresponsive-live",
        error: expect.stringContaining("timed out"),
      });
      await expect(recoverProviderHost(paths, live.descriptor)).rejects.toThrow(
        "still running",
      );
      expect(processGroupAlive(owner.pid)).toBe(true);
      expect(processGroupAlive(worker.pid)).toBe(true);

      owner.kill();
      await waitForChildExit(owner);
      const dead = await discoverProviderHost(paths, { expectedIdentity });
      expect(dead.state).toBe("unresponsive");
      expect(dead).not.toHaveProperty("ownerReused");
      await expect(
        recoverProviderHost(paths, dead.descriptor),
      ).resolves.toMatchObject({
        processGroupCount: 1,
        interruptedSubmissionIds: ["accepted-before-recovery"],
      });
      await waitForChildExit(worker);
      for (const path of [
        paths.descriptorPath,
        paths.tokenPath,
        paths.lockPath,
      ])
        expect(existsSync(path)).toBe(false);
      expect(readProviderHostReceipts(paths)).toEqual([
        expect.objectContaining({ outcome: "interrupted-by-host-recovery" }),
      ]);
    } finally {
      owner.kill();
      worker.kill();
      await jobs.close();
    }
  });

  it("recovers a reused owner PID without signaling it, only once its pipe is gone", async () => {
    const { paths, expectedIdentity } = await stalePaths("ya-win-reused-");
    const bystander = idleProcess();
    const impostor = createServer((socket) => socket.end());
    try {
      const reused = { pid: bystander.pid, startTime: "win32:1" };
      writeStaleDescriptor(paths, reused, expectedIdentity);
      await writeFile(paths.lockPath, `${JSON.stringify(reused)}\n`);
      await new Promise<void>((resolve) =>
        impostor.listen(paths.controlSocketPath, resolve),
      );
      await expect(
        discoverProviderHost(paths, { expectedIdentity }),
      ).resolves.toEqual({
        state: "ownership-unknown",
        error: expect.stringContaining("PID identity is ambiguous"),
      });
      await new Promise((resolve) => impostor.close(resolve));

      const discovery = await discoverProviderHost(paths, { expectedIdentity });
      expect(discovery).toMatchObject({
        state: "unresponsive",
        ownerReused: true,
      });
      await recoverProviderHost(paths, discovery.descriptor);
      expect(existsSync(paths.descriptorPath)).toBe(false);
      expect(existsSync(paths.lockPath)).toBe(false);
      expect(processGroupAlive(bystander.pid)).toBe(true);
    } finally {
      bystander.kill();
      impostor.close();
    }
  });

  it("contains launches in published Jobs, refuses POSIX-only services and outlives a failed descriptor refresh", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-win-contain-"));
    temporaryPaths.push(runtimeRoot);
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    let refuse = false;
    let published: { jobName?: string; processGroupId: number }[] = [];
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test",
      workerPath: fixtureWorker,
      publishDescriptor: ({ processGroups }) => {
        if (refuse)
          throw Object.assign(new Error("file in use"), { code: "EPERM" });
        published = processGroups;
      },
    });
    const request = (op: string, fields: object = {}) =>
      host.handleRequest(
        { token: "test", protocolVersion: 3, generation: "one", op, ...fields },
        { destroy() {} },
      );
    await host.start();
    try {
      host.registeredServers.set("one", { destroy() {} });
      expect((await request("status")).features).not.toContain(
        "project-services",
      );
      await expect(request("projectService", { service: {} })).rejects.toThrow(
        "unsupported on Windows",
      );
      await expect(
        request("retainProcessGroup", { processGroupId: process.pid }),
      ).rejects.toThrow("unsupported on Windows");

      const launch = (sessionId: string) =>
        request("launch", {
          providerName: "claude",
          projectPath: runtimeRoot,
          sessionId,
          options: {},
        });
      const first = await launch("first");
      expect(published).toEqual([
        {
          processGroupId: first.pid,
          leaderStartTime: readProcessStartTime(first.pid),
          jobName: expect.stringMatching(/^Local\\ya-ph-/),
        },
      ]);
      const [entry] = host.runtimes.values();
      await host.handleWorkerMessage(entry, {
        type: "providerPid",
        pid: process.pid,
      });
      expect(entry.providerProcessGroups.size).toBe(0);

      // A Job member that its worker no longer parents still counts.
      host.memoryBudget = new ProviderMemoryBudget({
        limit: "2048",
        readHost: () => ({ total: 96 * GiB, available: 90 * GiB }),
        readProcesses: async () => [
          { pid: first.pid, parent: 1, group: 0, bytes: GiB },
          { pid: 999_999_999, parent: 1, group: 0, bytes: GiB },
        ],
      });
      vi.spyOn(host.workerJobs!, "memberPids").mockResolvedValue([
        first.pid,
        999_999_999,
      ]);
      await expect(launch("over-budget")).rejects.toThrow(
        "live estimate 2048 MiB",
      );
      host.memoryBudget = new ProviderMemoryBudget();

      refuse = true;
      await launch("unpublished");
      expect(host.runtimes.size).toBe(2);
      expect(stderr.mock.calls.join("")).toContain(
        "Could not refresh the host descriptor",
      );
    } finally {
      refuse = false;
      await host.shutdown("containment test complete");
    }
  });

  it("releases stdin once when a worker says hello during Job containment", async () => {
    const runtimeRoot = await mkdtemp(
      join(runtimeTmpDir, "ya-win-early-hello-"),
    );
    temporaryPaths.push(runtimeRoot);
    vi.stubEnv("YA_LAUNCH_PROBE_ROOT", runtimeRoot);
    vi.stubEnv("YA_LAUNCH_PROBE_MODE", "legacy");
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test",
      workerPath: launchProbe,
    });
    await host.start();
    const stdinError = vi.fn();
    let inputEnd: ReturnType<typeof vi.spyOn> | undefined;

    try {
      host.registeredServers.set("one", { destroy() {} });
      const jobs = host.workerJobs!;
      const contain = jobs.contain.bind(jobs);
      vi.spyOn(jobs, "contain").mockImplementation(async (worker, ...rest) => {
        assert(worker.stdin);
        inputEnd = vi.spyOn(worker.stdin, "end");
        worker.stdin.on("error", stdinError);
        const [hello] = await once(worker, "message");
        expect(hello).toEqual({
          type: "launchHello",
          protocolVersion: 1,
          features: [],
        });
        expect(inputEnd).not.toHaveBeenCalled();
        return contain(worker, ...rest);
      });

      const launched = await host.launch({
        generation: "one",
        providerName: "claude",
        projectPath: runtimeRoot,
        options: { model: "test-model" },
        requiredWorkerFeatures: [],
      });
      expect(launched.pid).toBeGreaterThan(0);
      const effects = JSON.parse(
        await readFile(join(runtimeRoot, "effects"), "utf8"),
      );
      expect(effects).toMatchObject({
        providerName: "claude",
        options: { model: "test-model" },
      });
      expect(inputEnd).toHaveBeenCalledOnce();
      expect(stdinError).not.toHaveBeenCalled();
    } finally {
      await host.shutdown("early hello test complete");
    }
  });

  it.each(["controller lost", "worker exited"])(
    "withholds input and releases memory when containment fails (%s)",
    async (cause) => {
      const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-win-refuse-"));
      temporaryPaths.push(runtimeRoot);
      vi.stubEnv("YA_LAUNCH_PROBE_ROOT", runtimeRoot);
      vi.stubEnv("YA_LAUNCH_PROBE_MODE", "legacy");
      const host = new ProviderRuntimeHost({
        runtimeDir: runtimeRoot,
        controlSocketPath: hostEndpoint(runtimeRoot),
        token: "test",
        workerPath: launchProbe,
      });
      await host.start();
      host.registeredServers.set("one", { destroy() {} });
      const release = vi.fn();
      vi.spyOn(host.memoryBudget, "reserve").mockResolvedValue(release);
      const jobs = host.workerJobs!;
      const contain = jobs.contain.bind(jobs);
      let child: ChildProcess | undefined;
      vi.spyOn(jobs, "contain").mockImplementation(
        async (worker: ChildProcess, ...rest: unknown[]) => {
          child = worker;
          if (cause === "controller lost") host.registeredServers.delete("one");
          else {
            worker.kill();
            await waitForChildExit(worker);
          }
          return await contain(worker, ...rest);
        },
      );
      try {
        await expect(
          host.launch({
            generation: "one",
            providerName: "claude",
            projectPath: runtimeRoot,
          }),
        ).rejects.toThrow(
          cause === "controller lost"
            ? "no longer accepts this launch"
            : /exited before/,
        );
        assert(child);
        expect(child.exitCode ?? child.signalCode).not.toBeNull();
        expect(existsSync(join(runtimeRoot, "effects"))).toBe(false);
        expect(host.runtimes.size).toBe(0);
        expect(release).toHaveBeenCalledExactlyOnceWith(false);
      } finally {
        await host.shutdown("containment failure test complete");
      }
    },
  );

  it("stops the host and its workers when the Job helper dies", async () => {
    const runtimeRoot = await mkdtemp(join(runtimeTmpDir, "ya-win-helper-"));
    temporaryPaths.push(runtimeRoot);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const notifyWrapper = vi.fn();
    const host = new ProviderRuntimeHost({
      runtimeDir: runtimeRoot,
      controlSocketPath: hostEndpoint(runtimeRoot),
      token: "test",
      workerPath: fixtureWorker,
      notifyWrapper,
    });
    await host.start();
    try {
      const launch = {
        auxiliaryOwned: true,
        providerName: "claude",
        projectPath: runtimeRoot,
      };
      const runtime = await host.launch(launch);
      // The helper is this process's only PowerShell child.
      execFileSync(windowsPowerShellPath(), [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='powershell.exe'" | Where-Object ProcessId -ne $PID | ForEach-Object { Stop-Process -Force -Id $_.ProcessId }`,
      ]);
      await waitUntil(() => host.shuttingDown !== null);
      await expect(host.launch(launch)).rejects.toThrow("shutting down");
      await host.shutdown();
      expect(processGroupAlive(runtime.pid)).toBe(false);
      expect(notifyWrapper).toHaveBeenLastCalledWith({
        type: "shutdownComplete",
        ok: true,
        failures: [],
      });
      expect(await endpointClosed(host.controlSocketPath)).toBe(true);
    } finally {
      await host.shutdown("helper loss test complete");
    }
  });
});
