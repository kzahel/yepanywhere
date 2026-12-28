#!/usr/bin/env node

/**
 * Dev server wrapper script with configurable reload behavior.
 *
 * Usage:
 *   pnpm dev                      # Default: no Enter-to-restart
 *   pnpm dev --watch              # Enable backend auto-reload on file changes
 *   pnpm dev --no-frontend-reload # Frontend watches but doesn't HMR
 *
 * Environment:
 *   Create a .env file in the project root to set defaults:
 *     LOG_LEVEL=debug
 *     PORT=4000
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createDevInstanceProvenance,
  devBindKey,
  reapObsoleteDevInstances,
} from "./dev-instance-provenance.mjs";
import {
  createProviderHostSourceIdentity,
  discoverProviderHost,
  finishLegacyProviderHostMigration,
  recoverProviderHost,
  resolveProviderHostPaths,
  stopRollingProviderHosts,
} from "./provider-runtime-discovery.mjs";
import {
  isOwnedProcessGroupAlive,
  processIdentityState,
  providerHostCapability,
  providerHostEnabled,
} from "./provider-process-identity.mjs";
import {
  readWindowsProcessStartTimeAsync,
  reapRecordedWindowsJobs,
} from "./provider-windows-process.mjs";
import { exitIfUnsafeHome } from "./safe-home.js";
import { prepareBuiltClient } from "./dev-built-client.mjs";
import { readDevRuntimeSource } from "./dev-runtime-source.mjs";
import {
  checkDevDependencyDrift,
  shouldSkipDevReloadPreflight,
  skipDevReloadPreflightEnv,
} from "./dev-reload-dependencies.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, "..");
const isWindows = process.platform === "win32";
const providerHostStartupMs = isWindows ? 20_000 : 5_000;
const windowsBackendStopMs = 15_000;
const pnpmBin = isWindows ? "pnpm.cmd" : "pnpm";

exitIfUnsafeHome({ entrypoint: "pnpm dev" });

function isSuppressedViteBannerLine(line) {
  return (
    /^\s*VITE v.+ready in /.test(line) ||
    /^\s*➜\s+Local:/.test(line) ||
    /^\s*➜\s+Network:/.test(line) ||
    /^\s*➜\s+press h \+ enter to show help/.test(line)
  );
}

function forwardWithLineFilter(stream, output, shouldSuppressLine) {
  if (!stream) return;
  let buffered = "";

  stream.on("data", (chunk) => {
    buffered += chunk.toString();

    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";

    for (const line of lines) {
      if (!shouldSuppressLine(line)) {
        output.write(`${line}\n`);
      }
    }
  });

  stream.on("end", () => {
    if (buffered && !shouldSuppressLine(buffered)) {
      output.write(buffered);
    }
  });
}

// Load .env file if it exists (simple parser, no dependencies)
function loadEnvFile() {
  const envPath = join(rootDir, ".env");
  if (!existsSync(envPath)) return;

  const content = readFileSync(envPath, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    // Skip comments and empty lines
    if (!trimmed || trimmed.startsWith("#")) continue;

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;

    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();

    // Remove surrounding quotes if present
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    // Only set if not already in environment (CLI overrides .env)
    // Reload reads its override again so edits can take effect on this wrapper.
    if (key !== skipDevReloadPreflightEnv && !(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

// Parse CLI arguments
const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: pnpm dev [options]

Options:
  --watch              Enable backend auto-reload (tsx watch mode)
  --no-frontend-reload Frontend watches but doesn't HMR
  --built-client       Build and serve cached chunks; refresh source on reload
  --extension          Watch a development extension in packages/browser-extension/dist-dev
  -h, --help           Show this help message
`);
  process.exit(0);
}

// Backend auto-reload is OFF by default (no Enter-to-restart behavior)
// Use --watch to enable tsx watch mode
const backendWatch = args.includes("--watch");
const noFrontendReload = args.includes("--no-frontend-reload");
const builtClient = args.includes("--built-client");
const extensionDevelopment = args.includes("--extension");
const providerHostPolicyEnabled =
  providerHostEnabled() && !(isWindows && backendWatch);

// Port configuration: PORT + 0 = server, PORT + 1 = maintenance, PORT + 2 = vite
const basePort = process.env.PORT
  ? Number.parseInt(process.env.PORT, 10)
  : 3400;
const vitePort = process.env.VITE_PORT
  ? Number.parseInt(process.env.VITE_PORT, 10)
  : basePort + 2;
const protocol = process.env.HTTPS_SELF_SIGNED === "true" ? "https" : "http";
const configuredHost = process.env.HOST?.trim();
// The primary Hono listener is always loopback. HOST may describe an explicit
// additional network listener (or merely be an ambient shell variable), so it
// cannot identify the bind whose successful acquisition authorizes cleanup.
const primaryBindHost = "127.0.0.1";
const displayHost =
  configuredHost && configuredHost !== "0.0.0.0" && configuredHost !== "::"
    ? configuredHost
    : "localhost";
const devInstanceProvenance = createDevInstanceProvenance({
  host: primaryBindHost,
  port: basePort,
  sourceRoot: realpathSync(rootDir),
});

console.log("Starting dev server...");
console.log(`  Access at: ${protocol}://${displayHost}:${basePort}`);
console.log(
  `  Ports: server=${basePort}, maintenance=${basePort + 1}${builtClient ? "" : `, vite=${vitePort}`}`,
);
if (!builtClient)
  console.log(
    `  Note: Vite output on :${vitePort} is internal HMR only; browse ${protocol}://${displayHost}:${basePort}`,
  );
if (backendWatch) console.log("  Backend auto-reload: ENABLED (--watch)");
if (noFrontendReload) console.log("  Frontend HMR: DISABLED");
if (builtClient) console.log("  Frontend: built client, checked on reload");
if (!backendWatch && !noFrontendReload && !builtClient)
  console.log("  Frontend HMR: ENABLED, Backend: manual restart only");
console.log(
  `  Provider host: ${providerHostPolicyEnabled ? "ENABLED" : "DISABLED"}`,
);

// Build environment for child processes
const env = {
  ...process.env,
  ...devInstanceProvenance.env,
  // When not using --watch, enable manual reload mode (shows banner on file changes)
  NO_BACKEND_RELOAD: backendWatch ? "" : "true",
  NO_FRONTEND_RELOAD: noFrontendReload ? "true" : "",
  YEP_PROVIDER_HOST_ENABLED: String(providerHostPolicyEnabled),
  YEP_DEV_WRAPPER_IDENTITY: readDevRuntimeSource(rootDir, "wrapper")
    .dependencySha256,
  // Pass vite port to both server and client for consistency
  VITE_PORT: String(vitePort),
};
delete env.YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP;
// Runtime control credentials are added later and are not client build inputs.
const clientBuildEnv = { ...env };

const reloadSafeRuntimeHostsEnabled =
  providerHostPolicyEnabled &&
  !backendWatch &&
  providerHostCapability().supported &&
  (env.USE_MOCK_SDK !== "true" ||
    Boolean(env.YEP_PROVIDER_RUNTIME_WORKER_PATH));
const providerHostPaths = reloadSafeRuntimeHostsEnabled
  ? resolveProviderHostPaths(env)
  : null;
const providerHostEntrypoint = join(__dirname, "provider-runtime-host.mjs");
const providerRuntimeWorkerPath = env.YEP_PROVIDER_RUNTIME_WORKER_PATH?.trim()
  ? resolve(env.YEP_PROVIDER_RUNTIME_WORKER_PATH)
  : join(
      rootDir,
      "packages/server/src/sdk/providers/provider-runtime-worker.ts",
    );
const expectedProviderHostIdentity = providerHostPaths
  ? createProviderHostSourceIdentity({
      projectRoot: rootDir,
      launcherPath: fileURLToPath(import.meta.url),
      hostPath: providerHostEntrypoint,
      workerPath: providerRuntimeWorkerPath,
      env,
    })
  : null;
const wrapperToken = randomBytes(32).toString("base64url");

let wrapperState = "starting";
let providerHostOwnership = "none";
let immediateReload;
let forceReloadAfterPreparation = false;
let serverChild = null;
let clientChild = null;
let extensionChild = null;
let clientBuild = null;
let clientBuildPromise = null;
const retiredClientBuilds = [];
let providerRuntimeHostChild = null;
let replacingProviderRuntimeHost = false;
let wrapperControlServer = null;
const wrapperControlSockets = new Set();
const providerRuntimeProcessGroups = new Map();
let serverGeneration = 0;
// Only the wrapper ends a YA lifetime. A backend exit it did not request (a
// crash, or another process signalling the backend) is replaced, within a
// budget that stops a crash loop.
const BACKEND_RECOVERY_LIMIT = 3;
const BACKEND_RECOVERY_WINDOW_MS = 60_000;
const BACKEND_RECOVERY_DELAY_MS = 500;
const backendRecoveryTimes = [];
let shutdownPromise = null;
let obsoleteInstanceReapPromise = null;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function processTargetAlive(target) {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw error;
  }
}

function reportedProcessGroups(message) {
  if (Array.isArray(message?.processGroups)) {
    return message.processGroups.filter(
      (target) =>
        Number.isInteger(target?.processGroupId) &&
        target.processGroupId > 1 &&
        typeof target.leaderStartTime === "string" &&
        target.leaderStartTime,
    );
  }
  if (isWindows) return [];
  return (message?.processGroupIds ?? [])
    .filter(
      (processGroupId) =>
        Number.isInteger(processGroupId) && processGroupId > 1,
    )
    .map((processGroupId) => ({ processGroupId }));
}

const runtimeProcessGroupAlive = isOwnedProcessGroupAlive;

async function waitForRuntimeProcessGroupExit(target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (runtimeProcessGroupAlive(target)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(25, remaining)),
    );
  }
  return true;
}

function signalRuntimeProcessGroup(signalTarget, signal) {
  try {
    process.kill(signalTarget, signal);
  } catch (error) {
    // The group can exit between the liveness check and the signal; that is
    // the outcome being asked for, not a failed reap.
    if (error?.code !== "ESRCH") throw error;
  }
}

function managedTarget(child) {
  if (!child?.pid) return null;
  return isWindows ? child.pid : -child.pid;
}

function managedTargets(child) {
  const targets = new Set();
  const launcherTarget = managedTarget(child);
  if (launcherTarget !== null) targets.add(launcherTarget);
  if (Number.isInteger(child?.backendPid) && child.backendPid > 1) {
    targets.add(child.backendPid);
  }
  return [...targets];
}

function signalManagedChild(child, signal) {
  let signaled = false;
  for (const target of managedTargets(child)) {
    if (!processTargetAlive(target)) continue;
    try {
      process.kill(target, signal);
      signaled = true;
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  return signaled;
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off("exit", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
  });
}

function managedTargetAlive(child, target) {
  if (!isWindows) return processTargetAlive(target);
  if (target === child.pid)
    return child.exitCode === null && child.signalCode === null;
  if (target !== child.backendPid || !processTargetAlive(target)) return false;
  if (child.backendStartTime)
    return (
      processIdentityState({
        pid: target,
        startTime: child.backendStartTime,
      }) === "same"
    );
  return true;
}

function sendBackendControl(child, op) {
  const socket = child?.controlSocket;
  if (
    !socket ||
    socket.destroyed ||
    !socket.writable ||
    socket.yaBackendPid !== child.backendPid ||
    socket.yaGeneration !== child.yaGeneration
  )
    return false;
  socket.write(`${JSON.stringify({ op })}\n`);
  return true;
}

async function stopWindowsChild(child, targets, name) {
  await child?.backendIdentityCapture;
  // Preserve the launcher's ancestry until taskkill has reaped its tree.
  for (const target of targets) {
    // An unverified backend is eligible only for cleanup via the launcher tree.
    if (
      target !== child.pid &&
      (target !== child.backendPid || !child.backendStartTime)
    )
      continue;
    if (!managedTargetAlive(child, target)) continue;
    try {
      await promisify(execFile)(
        "taskkill.exe",
        ["/PID", String(target), "/T", "/F"],
        { windowsHide: true, timeout: 10_000 },
      );
    } catch (error) {
      if (!(await waitForProcessTargetsExit(child, [target], 1_500)))
        throw error;
    }
  }
  if (!(await waitForProcessTargetsExit(child, targets, 1_500))) {
    throw new Error(`${name} process target survived tree termination`);
  }
}

function waitForWindowsBackendExit(child, timeoutMs) {
  return waitForProcessTargetsExit(child, [child.backendPid], timeoutMs);
}

async function stopManagedChild(child, name, firstWaitMs = 3_000) {
  const targets = managedTargets(child);
  if (isWindows) {
    if (name === "backend" && sendBackendControl(child, "shutdown")) {
      if (await waitForWindowsBackendExit(child, firstWaitMs)) {
        await stopWindowsChild(child, [child.pid], name);
        return;
      }
      console.warn("[Shutdown] Backend did not finish shutdown; escalating");
    }
    await stopWindowsChild(child, targets, name);
    return;
  }
  if (!targets.some(processTargetAlive)) return;
  // pnpm/tsx can terminate their descendants when signaled. Let the known
  // backend finish its own shutdown before reclaiming its launcher group.
  // Watch mode must stop its launcher so it cannot restart that backend.
  if (
    !backendWatch &&
    Number.isInteger(child?.backendPid) &&
    child.backendPid > 1 &&
    processTargetAlive(child.backendPid)
  ) {
    signalRuntimeProcessGroup(child.backendPid, "SIGTERM");
  } else {
    signalManagedChild(child, "SIGTERM");
  }
  if (await waitForProcessTargetsExit(child, targets, firstWaitMs)) return;
  console.warn(`[Shutdown] ${name} did not stop after SIGTERM; forcing it`);
  for (const target of targets) {
    if (!processTargetAlive(target)) continue;
    try {
      process.kill(target, "SIGKILL");
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  if (!(await waitForProcessTargetsExit(child, targets, 1_500))) {
    throw new Error(`${name} process target survived SIGKILL`);
  }
}

async function waitForProcessTargetsExit(child, targets, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  if (isWindows && targets.includes(child?.backendPid)) {
    await child?.backendIdentityCapture;
  }
  while (targets.some((target) => managedTargetAlive(child, target))) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(25, remaining)),
    );
  }
  return true;
}

async function reapRuntimeProcessGroup(reportedTarget) {
  const target =
    typeof reportedTarget === "number"
      ? { processGroupId: reportedTarget }
      : reportedTarget;
  const signalTarget = -target.processGroupId;
  if (!runtimeProcessGroupAlive(target)) return;
  signalRuntimeProcessGroup(signalTarget, "SIGTERM");
  if (await waitForRuntimeProcessGroupExit(target, 1_500)) return;
  if (!runtimeProcessGroupAlive(target)) return;
  signalRuntimeProcessGroup(signalTarget, "SIGTERM");
  if (await waitForRuntimeProcessGroupExit(target, 500)) return;
  if (!runtimeProcessGroupAlive(target)) return;
  signalRuntimeProcessGroup(signalTarget, "SIGKILL");
  if (!(await waitForRuntimeProcessGroupExit(target, 1_000))) {
    throw new Error(
      `Runtime process group ${target.processGroupId} survived SIGKILL`,
    );
  }
}

function spawnManaged(command, childArgs, options) {
  if (isWindows && command === pnpmBin) {
    // Arguments are fixed literals or the generated path relative to rootDir.
    return spawn(
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", [command, ...childArgs].join(" ")],
      { ...options, windowsVerbatimArguments: true },
    );
  }
  return spawn(command, childArgs, {
    ...options,
    detached: !isWindows,
  });
}

function configureProviderHostEnvironment(connection, ownership = "external") {
  if (!providerHostPaths) return;
  providerHostOwnership = ownership;
  env.YEP_PROVIDER_RUNTIME_DIR = providerHostPaths.runtimeDir;
  env.YEP_PROVIDER_RUNTIME_SOCKET = connection.descriptor.controlSocketPath;
  env.YEP_PROVIDER_RUNTIME_TOKEN = connection.token;
  env.YEP_PROVIDER_RUNTIME_DESCRIPTOR = providerHostPaths.descriptorPath;
  env.YEP_PROVIDER_RUNTIME_TOKEN_FILE = providerHostPaths.tokenPath;
  env.YEP_PROVIDER_RUNTIME_RECEIPTS = providerHostPaths.receiptPath;
}

function discoverCompatibleProviderHost(options) {
  if (!expectedProviderHostIdentity) {
    throw new Error("Provider host source identity is unavailable");
  }
  return discoverProviderHost(providerHostPaths, {
    ...options,
    expectedIdentity: expectedProviderHostIdentity,
  });
}

async function waitForProviderHost(timeoutMs = providerHostStartupMs) {
  const deadline = Date.now() + timeoutMs;
  let discovery = await discoverCompatibleProviderHost();
  while (
    (discovery.state === "absent" ||
      discovery.state === "unresponsive" ||
      discovery.state === "unresponsive-live") &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    discovery = await discoverCompatibleProviderHost();
  }
  return discovery;
}

async function startProviderRuntimeHost() {
  if (!providerHostPaths) return;
  let discovery = await discoverCompatibleProviderHost();
  if (discovery.state === "available") {
    configureProviderHostEnvironment(discovery);
    console.log("[ProviderRuntimeHost] Attached to the existing host");
    return;
  }
  if (discovery.state === "unresponsive") {
    const recovery = await recoverProviderHost(
      providerHostPaths,
      discovery.descriptor,
    );
    console.error(
      `[ProviderRuntimeHost] ${recovery.outcome}: replaced ${recovery.descriptorId}; interrupted submissions=${recovery.interruptedSubmissionIds.length}`,
    );
    discovery = await discoverCompatibleProviderHost();
  }
  if (discovery.state !== "absent") {
    throw new Error(
      `Provider runtime host is ${discovery.state}${discovery.error ? `: ${discovery.error}` : ""}`,
    );
  }
  await finishLegacyProviderHostMigration(providerHostPaths.legacyPaths);

  const hostEnvironment = {
    ...env,
    YEP_PROVIDER_HOST_RUNTIME_DIR: providerHostPaths.runtimeDir,
    YEP_PROVIDER_RUNTIME_DIR: providerHostPaths.runtimeDir,
    YEP_PROVIDER_RUNTIME_SOCKET: providerHostPaths.controlSocketPath,
    YEP_PROVIDER_RUNTIME_DESCRIPTOR: providerHostPaths.descriptorPath,
    YEP_PROVIDER_RUNTIME_TOKEN_FILE: providerHostPaths.tokenPath,
    YEP_PROVIDER_RUNTIME_LOCK: providerHostPaths.lockPath,
    YEP_PROVIDER_RUNTIME_RECOVERY_LOCK: providerHostPaths.recoveryLockPath,
    YEP_PROVIDER_RUNTIME_RECEIPTS: providerHostPaths.receiptPath,
  };
  delete hostEnvironment.YEP_PROVIDER_RUNTIME_TOKEN;
  // Detached Windows processes lose their parent ConPTY/console handles, so
  // inheriting TTY stdio causes EBADF on the host's first stdout/stderr write.
  // Pipe stdio on Windows and forward chunks back to the wrapper's streams.
  const host = spawn(process.execPath, [providerHostEntrypoint], {
    cwd: rootDir,
    env: hostEnvironment,
    detached: true,
    windowsHide: isWindows,
    stdio: isWindows
      ? ["ignore", "pipe", "pipe", "ipc"]
      : ["ignore", "inherit", "inherit", "ipc"],
  });
  if (isWindows) {
    for (const [source, target] of [
      [host.stdout, process.stdout],
      [host.stderr, process.stderr],
    ]) {
      source?.on("error", () => {});
      source?.on("data", (chunk) => {
        try {
          target.write(chunk);
        } catch {
          // Ignore closed wrapper stdio during shutdown.
        }
      });
    }
  }
  providerRuntimeHostChild = host;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        host.off("message", onMessage);
        host.off("error", onError);
        host.off("exit", onExitBeforeReady);
        fn();
      };
      const onMessage = (message) => {
        if (message?.type === "ready") finish(resolve);
      };
      const onError = (error) => finish(() => reject(error));
      const onExitBeforeReady = (code, signal) =>
        finish(() =>
          reject(
            new Error(
              `Provider runtime host exited before ready (code=${code}, signal=${signal})`,
            ),
          ),
        );
      const timeout = setTimeout(
        () =>
          finish(() =>
            reject(new Error("Provider runtime host startup timed out")),
          ),
        providerHostStartupMs,
      );
      host.on("message", onMessage);
      host.once("error", onError);
      host.once("exit", onExitBeforeReady);
    });
  } catch (error) {
    if (!host.pid && providerRuntimeHostChild === host)
      providerRuntimeHostChild = null;
    const concurrentHost = await waitForProviderHost();
    if (concurrentHost.state === "available") {
      if (concurrentHost.descriptor.owner.pid === host.pid) {
        ownProviderRuntimeHost(host, concurrentHost);
      } else {
        if (providerRuntimeHostChild === host) providerRuntimeHostChild = null;
        configureProviderHostEnvironment(concurrentHost);
        console.log("[ProviderRuntimeHost] Attached after a concurrent start");
      }
      return;
    }
    throw error;
  }

  discovery = await waitForProviderHost();
  if (discovery.state !== "available") {
    throw new Error(
      `Provider runtime host did not publish a usable descriptor (${discovery.state})${discovery.error ? `: ${discovery.error}` : ""}`,
    );
  }
  ownProviderRuntimeHost(host, discovery);
}

function ownProviderRuntimeHost(host, discovery) {
  providerRuntimeHostChild = host;
  configureProviderHostEnvironment(discovery, "wrapper");
  host.on("message", (message) => {
    if (message?.type === "runtimeLaunched") {
      const targets = reportedProcessGroups(message);
      providerRuntimeProcessGroups.set(
        message.runtimeId,
        new Map(targets.map((target) => [target.processGroupId, target])),
      );
    } else if (message?.type === "runtimeTargets") {
      const targets = reportedProcessGroups(message);
      providerRuntimeProcessGroups.set(
        message.runtimeId,
        new Map(targets.map((target) => [target.processGroupId, target])),
      );
    } else if (message?.type === "runtimeExited") {
      providerRuntimeProcessGroups.delete(message.runtimeId);
    }
  });
  host.on("exit", (code, signal) => {
    if (providerRuntimeHostChild === host) providerRuntimeHostChild = null;
    if (wrapperState === "shutting-down" || replacingProviderRuntimeHost) {
      return;
    }
    console.error(
      `[ProviderRuntimeHost] Exited unexpectedly (code=${code}, signal=${signal})`,
    );
    void shutdownWrapper("Provider runtime host exited unexpectedly", 1);
  });
}

/**
 * A verified Windows host that has stopped answering keeps its sessions.
 * Discovery reports unresponsive-live separately from a gone owner.
 */
async function replaceUnresponsiveProviderRuntimeHost() {
  if (!providerHostPaths) return;
  const discovery = await waitForProviderHost();
  if (discovery.state !== "absent" && discovery.state !== "unresponsive") {
    return;
  }
  console.error(
    `[Reload] Provider runtime host is ${discovery.state}${discovery.error ? ` (${discovery.error})` : ""}; replacing it`,
  );
  replacingProviderRuntimeHost = true;
  try {
    await stopProviderRuntimeHost();
    await startProviderRuntimeHost();
  } finally {
    replacingProviderRuntimeHost = false;
  }
}

async function stopProviderRuntimeHost({ terminal = false } = {}) {
  const results = await Promise.allSettled([
    stopBaseProviderRuntimeHost(),
    terminal && providerHostPaths && process.platform === "linux"
      ? stopRollingProviderHosts(providerHostPaths.runtimeDir, rootDir)
      : undefined,
  ]);
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

async function stopBaseProviderRuntimeHost() {
  const host = providerRuntimeHostChild;
  if (host && host.exitCode === null && host.signalCode === null) {
    if (host.connected) {
      // Losing IPC during shutdown still goes through exit and worker checks.
      host.send({ type: "shutdown", reason: "dev wrapper shutdown" }, () => {});
    }
    if (!(await waitForChildExit(host, 7_000))) {
      host.kill("SIGTERM");
      if (!(await waitForChildExit(host, 1_500))) {
        host.kill("SIGKILL");
        if (!(await waitForChildExit(host, 1_000))) {
          throw new Error("Provider runtime host survived SIGKILL");
        }
      }
    }
  }

  const groups = new Map();
  for (const targets of providerRuntimeProcessGroups.values()) {
    for (const [processGroupId, target] of targets) {
      groups.set(processGroupId, target);
    }
  }
  if (isWindows) {
    await reapRecordedWindowsJobs([...groups.values()]);
    providerRuntimeProcessGroups.clear();
    return;
  }
  const results = await Promise.allSettled(
    [...groups.values()].map(reapRuntimeProcessGroup),
  );
  providerRuntimeProcessGroups.clear();
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new Error(
      `Failed to reap ${failures.length} provider runtime process group(s)`,
    );
  }
}

function attachBackendControl(socket, server, request) {
  if (
    !server?.backendPid ||
    request.generation !== server.yaGeneration ||
    request.pid !== server.backendPid
  ) {
    socket.end(
      `${JSON.stringify({ ok: false, error: "stale backend control attachment" })}\n`,
    );
    return;
  }
  const previous = server.controlSocket;
  socket.yaBackendPid = request.pid;
  socket.yaGeneration = request.generation;
  server.controlSocket = socket;
  if (previous !== socket) previous?.destroy();
  socket.once("close", () => {
    if (server.controlSocket === socket) server.controlSocket = undefined;
  });
  socket.write(`${JSON.stringify({ ok: true })}\n`);
}

async function startWrapperControlServer() {
  const server = createNetServer({ allowHalfOpen: true }, (socket) => {
    wrapperControlSockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let approveSafeReload;
    let waitingForSafeReload = false;
    let waitingForImmediateReload = false;
    let safeReloadDeclined = false;
    socket.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          socket.end(
            `${JSON.stringify({ ok: false, error: "invalid JSON" })}\n`,
          );
          return;
        }
        if (request?.token !== wrapperToken) {
          socket.end(
            `${JSON.stringify({ ok: false, error: "unauthorized" })}\n`,
          );
          return;
        }
        if (wrapperState === "shutting-down") {
          socket.end(
            `${JSON.stringify({ ok: false, error: "wrapper is shutting down" })}\n`,
          );
          return;
        }
        if (request.op === "attachBackendControl") {
          attachBackendControl(socket, serverChild, request);
          continue;
        }
        if (request.op === "shutdown") {
          socket.end(`${JSON.stringify({ ok: true })}\n`);
          void shutdownWrapper("Control socket shutdown");
          return;
        }
        if (request.op === "registerBackend") {
          const server = serverChild;
          if (
            !server ||
            request.generation !== server.yaGeneration ||
            !Number.isInteger(request.pid) ||
            request.pid <= 1
          ) {
            socket.end(
              `${JSON.stringify({ ok: false, error: "invalid backend registration" })}\n`,
            );
            return;
          }
          server.backendPid = request.pid;
          if (isWindows) {
            server.backendStartTime = undefined;
            const capture = readWindowsProcessStartTimeAsync(request.pid).catch(
              (error) => {
                console.warn(
                  "[DevWrapper] Could not capture backend process identity:",
                  errorMessage(error),
                );
                return null;
              },
            );
            server.backendIdentityCapture = capture;
            void capture.then((startTime) => {
              if (server.backendIdentityCapture === capture)
                server.backendStartTime = startTime;
            });
          }
          socket.end(`${JSON.stringify({ ok: true })}\n`);
          continue;
        }
        if (request.op === "backendListening") {
          if (
            request.generation !== serverChild?.yaGeneration ||
            request.pid !== serverChild.backendPid ||
            typeof request.host !== "string" ||
            !Number.isInteger(request.port)
          ) {
            socket.end(
              `${JSON.stringify({ ok: false, error: "invalid listening registration" })}\n`,
            );
            return;
          }
          let acquiredBindKey;
          try {
            acquiredBindKey = devBindKey(request.host, request.port);
          } catch (error) {
            socket.end(
              `${JSON.stringify({ ok: false, error: errorMessage(error) })}\n`,
            );
            return;
          }
          if (acquiredBindKey !== devInstanceProvenance.bindKey) {
            socket.end(
              `${JSON.stringify({ ok: false, error: "listening bind differs from launch provenance" })}\n`,
            );
            return;
          }
          if (!obsoleteInstanceReapPromise && process.platform === "linux") {
            obsoleteInstanceReapPromise = reapObsoleteDevInstances({
              bindKey: acquiredBindKey,
              currentInstanceId: devInstanceProvenance.instanceId,
              currentSourceRoot: devInstanceProvenance.env.YEP_DEV_SOURCE_ROOT,
            }).catch((error) => {
              console.error(
                `[Startup] Failed to reap prior YA dev instance: ${errorMessage(error)}`,
              );
            });
          }
          socket.end(`${JSON.stringify({ ok: true })}\n`);
          continue;
        }
        if (request.op === "commitSafeReload" && approveSafeReload) {
          approveSafeReload(true);
          approveSafeReload = undefined;
          socket.end();
          continue;
        }
        if (request.op === "declineSafeReload" && approveSafeReload) {
          safeReloadDeclined = true;
          approveSafeReload(false);
          approveSafeReload = undefined;
          continue;
        }
        if (request.op === "safeReload") {
          const server = serverChild;
          if (
            !server?.backendPid ||
            request.generation !== server.yaGeneration ||
            request.pid !== server.backendPid
          ) {
            socket.end(
              `${JSON.stringify({ ok: false, error: "stale safe reload request" })}\n`,
            );
            return;
          }
          waitingForSafeReload = true;
          void requestServerReload("safe API request", () => {
            if (
              socket.destroyed ||
              socket.readableEnded ||
              serverChild !== server
            )
              return false;
            return new Promise((resolve) => {
              approveSafeReload = resolve;
              socket.write(`${JSON.stringify({ ok: true })}\n`);
            });
          }).then((result) => {
            if (!result.ok && !socket.destroyed) {
              const response = safeReloadDeclined
                ? { ok: true, declined: true }
                : result;
              socket.end(`${JSON.stringify(response)}\n`);
            }
          });
          continue;
        }
        if (request.op !== "reload") {
          socket.end(
            `${JSON.stringify({ ok: false, error: "unknown operation" })}\n`,
          );
          return;
        }
        waitingForImmediateReload = true;
        void requestImmediateReload("API request").then((result) => {
          if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`);
        });
      }
    });
    socket.on("end", () => {
      if (waitingForSafeReload) approveSafeReload?.(false);
      if (!waitingForImmediateReload) socket.end();
    });
    socket.on("close", () => {
      approveSafeReload?.(false);
      wrapperControlSockets.delete(socket);
    });
    socket.on("error", () => wrapperControlSockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  wrapperControlServer = server;
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Dev wrapper control server did not bind a TCP port");
  }
  env.YEP_DEV_WRAPPER_PORT = String(address.port);
  env.YEP_DEV_WRAPPER_TOKEN = wrapperToken;
  // Identity for the backend's instance record, so local tools stop the
  // wrapper (the whole YA lifetime) rather than a backend it would replace.
  env.YEP_DEV_WRAPPER_PID = String(process.pid);
  env.YEP_DEV_WRAPPER_STARTED_AT = String(Math.round(performance.timeOrigin));
}

async function closeWrapperControlServer() {
  for (const socket of wrapperControlSockets) socket.destroy();
  wrapperControlSockets.clear();
  const server = wrapperControlServer;
  wrapperControlServer = null;
  if (!server) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

function reloadFailure(code, error, hint) {
  return { ok: false, code, error, hint };
}

async function preflightBackend() {
  if (shouldSkipDevReloadPreflight(rootDir)) return;
  try {
    await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--experimental-import-meta-resolve",
        join(__dirname, "dev-reload-preflight.mjs"),
        rootDir,
      ],
      { cwd: rootDir, timeout: 10_000 },
    );
  } catch (error) {
    return reloadFailure(
      "backend-preflight-failed",
      error.stderr?.trim().split("\n")[0] ||
        "Backend preflight could not finish.",
      "Fix the backend source or install dependencies, then reload.",
    );
  }
}

function requestImmediateReload(source) {
  if (wrapperState === "preparing-safe-reload" && source === "SIGHUP") {
    forceReloadAfterPreparation = true;
  }
  immediateReload ??= requestServerReload(source).finally(() => {
    immediateReload = undefined;
  });
  return immediateReload;
}

async function requestServerReload(source, authorizeSafeReload) {
  if (wrapperState === "reloading" && !authorizeSafeReload) return { ok: true };
  const unavailable = () => {
    const hint =
      wrapperState === "starting"
        ? "Wait for the development server to start, then try again."
        : wrapperState === "shutting-down"
          ? "Start the development wrapper again after it shuts down."
          : wrapperState === "running"
            ? "Wait for the backend to recover, then try again."
            : "Wait for the current reload to finish, then try again.";
    return reloadFailure(
      "reload-unavailable",
      "The development wrapper cannot start another reload right now.",
      hint,
    );
  };
  if (wrapperState !== "running") return unavailable();

  const server = serverChild;
  if (!server || server.exitCode !== null || server.signalCode !== null) {
    return unavailable();
  }

  const preparingState = authorizeSafeReload
    ? "preparing-safe-reload"
    : "preparing-reload";
  wrapperState = preparingState;
  const stillPreparing = () =>
    wrapperState === preparingState && serverChild === server;
  function abandonPreparation() {
    if (!stillPreparing()) return;
    wrapperState = "running";
    const forced = forceReloadAfterPreparation;
    forceReloadAfterPreparation = false;
    if (forced) void requestImmediateReload("SIGHUP");
  }
  function rejectPreparation(failure) {
    console.error(`[Reload] ${failure.error} ${failure.hint}`);
    abandonPreparation();
    return failure;
  }

  function staleDependencies() {
    if (shouldSkipDevReloadPreflight(rootDir)) return;
    const drift = checkDevDependencyDrift(rootDir);
    return (
      drift && reloadFailure("stale-dependencies", drift.error, drift.hint)
    );
  }
  const drift = staleDependencies();
  if (drift) return rejectPreparation(drift);
  if (builtClient) {
    try {
      clientBuildPromise = buildClient();
      await clientBuildPromise;
    } catch (error) {
      return rejectPreparation(
        reloadFailure(
          "client-build-failed",
          `Client build failed: ${errorMessage(error)}`,
          "Fix the client build and try reload again.",
        ),
      );
    }
    if (!stillPreparing()) return unavailable();
  }
  const failure = await preflightBackend();
  if (failure) return rejectPreparation(failure);
  if (!stillPreparing()) return unavailable();
  const latestDrift = staleDependencies();
  if (latestDrift) return rejectPreparation(latestDrift);
  if (authorizeSafeReload && !(await authorizeSafeReload())) {
    abandonPreparation();
    return { ok: false, error: "safe reload was not committed" };
  }
  if (!stillPreparing()) return unavailable();
  wrapperState = "reloading";
  forceReloadAfterPreparation = false;
  console.log(
    `[Reload] Replacing ${builtClient ? "backend" : "backend and Vite"} after ${source}...`,
  );
  void completeServerReload(server, Boolean(authorizeSafeReload));
  return { ok: true };
}

async function completeServerReload(server, backendStopping = false) {
  if (!backendStopping) {
    // Allow the incumbent to send its HTTP restart response before signaling it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (wrapperState !== "reloading") return;
    if (!isWindows) signalManagedChild(server, "SIGHUP");
  }
  const client = clientChild;
  try {
    if (isWindows) {
      const graceful = backendStopping || sendBackendControl(server, "reload");
      if (!graceful) {
        await stopManagedChild(server, "backend reload");
      } else if (
        await waitForWindowsBackendExit(server, windowsBackendStopMs)
      ) {
        await stopWindowsChild(server, [server.pid], "backend reload");
      } else {
        console.warn("[Reload] Backend did not finish shutdown; escalating");
        await stopManagedChild(server, "backend reload", 2_000);
      }
    } else if (
      !(await waitForProcessTargetsExit(server, managedTargets(server), 10_000))
    ) {
      console.warn("[Reload] Backend did not finish shutdown; escalating");
      await stopManagedChild(server, "backend reload", 2_000);
    }
    if (wrapperState !== "reloading") return;
    if (client) client.yaReloading = true;
    await stopManagedChild(client, "Vite reload");
    if (wrapperState !== "reloading") return;
    await replaceUnresponsiveProviderRuntimeHost();
  } catch (error) {
    console.error(`[Reload] ${errorMessage(error)}`);
    await shutdownWrapper("Development reload cleanup failed", 1);
    return;
  }

  if (wrapperState !== "reloading") return;
  if (serverChild === server) serverChild = null;
  if (clientChild === client) clientChild = null;
  console.log(
    `[Reload] Starting replacement ${builtClient ? "backend" : "Vite and backend"}`,
  );
  startClient();
  startServer();
  wrapperState = "running";
  await removeRetiredClientBuilds();
}

async function recoverUnexpectedServer(server, code, signal) {
  const now = Date.now();
  while (
    backendRecoveryTimes.length > 0 &&
    now - backendRecoveryTimes[0] > BACKEND_RECOVERY_WINDOW_MS
  ) {
    backendRecoveryTimes.shift();
  }
  if (backendRecoveryTimes.length >= BACKEND_RECOVERY_LIMIT) {
    await shutdownWrapper(
      `Backend exited (code=${code}, signal=${signal}) after ${BACKEND_RECOVERY_LIMIT} restarts within ${BACKEND_RECOVERY_WINDOW_MS / 1000}s; giving up`,
      1,
    );
    return;
  }
  backendRecoveryTimes.push(now);
  console.error(
    `[Recovery] Backend exited without a wrapper request (code=${code}, signal=${signal}); restarting it (${backendRecoveryTimes.length}/${BACKEND_RECOVERY_LIMIT} within ${BACKEND_RECOVERY_WINDOW_MS / 1000}s). To stop this YA, signal the dev wrapper (pid ${process.pid}) or run \`pnpm ya:instance stop\`.`,
  );
  try {
    await stopManagedChild(server, "backend recovery", 2_000);
  } catch (error) {
    console.error(`[Recovery] ${errorMessage(error)}`);
    await shutdownWrapper("Backend recovery cleanup failed", 1);
    return;
  }
  // A terminal signal to the whole tree can reach the backend first; give the
  // wrapper's own handler a moment to claim the shutdown before replacing it.
  await new Promise((resolve) =>
    setTimeout(resolve, BACKEND_RECOVERY_DELAY_MS),
  );
  if (wrapperState !== "running" || serverChild !== server) return;
  serverChild = null;
  startServer();
}

async function shutdownWrapper(reason, exitCode = 0) {
  if (shutdownPromise !== null) return await shutdownPromise;
  wrapperState = "shutting-down";
  shutdownPromise = (async () => {
    console.log(`[Shutdown] ${reason}`);
    const failures = [];
    await stopManagedChild(
      serverChild,
      "backend",
      isWindows ? windowsBackendStopMs : 7_000,
    ).catch((error) => failures.push(error));
    await stopProviderRuntimeHost({ terminal: true }).catch((error) =>
      failures.push(error),
    );
    await stopManagedChild(clientChild, "Vite").catch((error) =>
      failures.push(error),
    );
    await stopManagedChild(extensionChild, "extension development").catch(
      (error) => failures.push(error),
    );
    // Join filesystem cleanup after a cancelled build before exiting.
    await clientBuildPromise?.catch(() => {});
    if (clientBuild) {
      await rm(clientBuild.directory, { recursive: true }).catch((error) =>
        failures.push(error),
      );
    }
    await removeRetiredClientBuilds().catch((error) => failures.push(error));
    await closeWrapperControlServer().catch((error) => failures.push(error));

    for (const failure of failures) {
      console.error(`[Shutdown] ${errorMessage(failure)}`);
    }
    const finalExitCode = failures.length > 0 ? 1 : exitCode;
    console.log(
      failures.length > 0
        ? "[Shutdown] Cleanup failed"
        : "[Shutdown] Cleanup complete",
    );
    process.exit(finalExitCode);
  })();
  return await shutdownPromise;
}

process.on("SIGINT", () => {
  void shutdownWrapper("Received SIGINT");
});
process.on("SIGTERM", () => {
  void shutdownWrapper("Received SIGTERM");
});
if (!isWindows) {
  process.on("SIGHUP", () => {
    void requestImmediateReload("SIGHUP");
  });
}

/**
 * Spawn a server process
 */
function startServer() {
  // Use dev:watch for auto-reload, dev for no-reload (default)
  const serverScript = backendWatch ? "dev:watch" : "dev";

  serverGeneration += 1;
  const generation = `${process.pid}-${serverGeneration}`;
  const server = spawnManaged(
    pnpmBin,
    ["--filter", "@yep-anywhere/server", serverScript],
    {
      cwd: rootDir,
      env: {
        ...env,
        ...(builtClient
          ? { NODE_ENV: "production", CLIENT_DIST_PATH: clientBuild.directory }
          : {}),
        YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: providerHostOwnership,
        YEP_SERVER_GENERATION: generation,
      },
      stdio: "inherit",
    },
  );
  server.yaGeneration = generation;
  serverChild = server;

  server.on("exit", (code, signal) => {
    // Windows can report process death to kill(pid, 0) before Node delivers
    // this event. A retired launcher must not recover or stop its replacement.
    if (serverChild !== server) return;
    if (wrapperState === "shutting-down" || wrapperState === "reloading") {
      return;
    }
    if (
      wrapperState === "preparing-safe-reload" ||
      wrapperState === "preparing-reload"
    ) {
      wrapperState = "running";
      forceReloadAfterPreparation = false;
    }
    void recoverUnexpectedServer(server, code, signal);
  });

  return server;
}

/**
 * Start the client dev server
 */
function startClient() {
  if (builtClient) return;
  const client = spawnManaged(
    pnpmBin,
    ["--filter", "@yep-anywhere/client", "dev"],
    {
      cwd: rootDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  forwardWithLineFilter(
    client.stdout,
    process.stdout,
    isSuppressedViteBannerLine,
  );
  forwardWithLineFilter(
    client.stderr,
    process.stderr,
    isSuppressedViteBannerLine,
  );

  clientChild = client;

  client.on("exit", (code, signal) => {
    if (wrapperState === "shutting-down" || client.yaReloading) return;
    console.error(
      `[Vite] Exited (code=${code}, signal=${signal}); backend and provider host remain running. Reload the server to retry.`,
    );
  });
  client.on("error", (error) => {
    console.error(
      `[Vite] Failed to start: ${errorMessage(error)}. Backend and provider host remain running. Reload the server to retry.`,
    );
  });

  return client;
}

async function buildClient() {
  const startedAt = performance.now();
  const previous = clientBuild;
  clientBuild = await prepareBuiltClient(
    rootDir,
    async (directory) => {
      console.log(
        "[ClientBuild] Building bundled client before backend replacement",
      );
      const child = spawnManaged(
        pnpmBin,
        [
          "--filter",
          "@yep-anywhere/client",
          "exec",
          "vite",
          "build",
          "--outDir",
          isWindows ? relative(rootDir, directory) : directory,
          "--emptyOutDir",
        ],
        { cwd: rootDir, env: clientBuildEnv, stdio: "inherit" },
      );
      clientChild = child;
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          if (code === 0) resolve();
          else
            reject(
              new Error(`Client build exited (code=${code}, signal=${signal})`),
            );
        });
      });
      if (clientChild === child) clientChild = null;
    },
    previous,
    clientBuildEnv,
  );
  const reused = clientBuild === previous;
  console.log(
    `[ClientBuild] ${reused ? "Reused unchanged bundled client" : "Prepared bundled client"} in ${Math.round(performance.now() - startedAt)} ms`,
  );
  // The old backend still serves its own directory until replacement finishes.
  if (previous && !reused) retiredClientBuilds.push(previous.directory);
}

async function removeRetiredClientBuilds() {
  for (const directory of retiredClientBuilds) {
    await rm(directory, { recursive: true }).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  retiredClientBuilds.length = 0;
}

try {
  if (builtClient) {
    clientBuildPromise = buildClient();
    await clientBuildPromise;
  }
  if (wrapperState === "shutting-down") {
    await shutdownPromise;
  }
  await startProviderRuntimeHost();
  await startWrapperControlServer();
  startServer();
  startClient();
  if (extensionDevelopment) {
    extensionChild = spawnManaged(
      process.execPath,
      [join(rootDir, "scripts/dev-extension.mjs")],
      { cwd: rootDir, env, stdio: "inherit" },
    );
    extensionChild.on("error", (error) =>
      console.error(`[ExtensionDev] ${errorMessage(error)}`),
    );
    extensionChild.on("exit", (code) => {
      if (wrapperState !== "shutting-down")
        console.log(
          `[ExtensionDev] Watcher stopped (${code}); main development server remains running.`,
        );
    });
  }
  wrapperState = "running";
} catch (error) {
  console.error(`[Startup] ${errorMessage(error)}`);
  await shutdownWrapper("Startup failed", 1);
}
