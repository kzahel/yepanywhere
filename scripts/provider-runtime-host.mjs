#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROVIDER_HOST_PROTOCOL_VERSION,
  acquireProviderHostLock,
  captureProcessIdentity,
  consumeProviderHostRecentRuntimes,
  createProviderHostSourceIdentity,
  createProviderHostToken,
  createWorkerPipePath,
  discoverProviderHost,
  ensurePrivateProviderHostDirectory,
  finishLegacyProviderHostMigration,
  isNamedPipePath,
  providerHostDirectoryHash,
  readProviderHostReceipts,
  recoverProviderHost,
  removeProviderHostArtifacts,
  removeRollingSlot,
  isRollingSlot,
  resolveProviderHostPaths,
  writeProviderHostDescriptor,
  writeProviderHostRecentRuntimes,
  writeProviderHostReceipts,
} from "./provider-runtime-discovery.mjs";
import {
  assertProviderSocketPath,
  readProcessStartTime,
  processGroupAlive as isProcessGroupAlive,
  isOwnedProcessGroupAlive,
  providerHostCapability,
} from "./provider-process-identity.mjs";
import {
  WindowsWorkerJobs,
  formatWindowsJobName,
  holdWorkerMessages,
} from "./provider-windows-process.mjs";
import {
  ProviderRuntimeTurnLedger,
  normalizeProviderSessionOptions,
} from "./provider-runtime-turns.mjs";
import { ProviderProjectServices } from "./provider-project-services.mjs";
import { getProviderImageSizing } from "../packages/server/src/services/image-preparation.mjs";
import { ProviderMemoryBudget } from "../packages/server/src/sdk/providers/provider-memory-budget.mjs";
import {
  parseCreationRuntimeIdentity,
  parseCreationRuntimeEvidence,
  sameCreationRuntimeIdentity,
} from "../packages/server/src/sdk/providers/creation-runtime-record.mjs";
import {
  BOUND_RUNTIME_FEATURE,
  BOUND_RUNTIME_PROTOCOL_VERSION,
  parseBoundRuntimeIdentity,
  sameBoundRuntimeIdentity,
} from "../packages/server/src/sdk/providers/bound-runtime-identity.mjs";

const isWindows = process.platform === "win32";
const HOST_PROTOCOL_VERSION = PROVIDER_HOST_PROTOCOL_VERSION;
const WORKER_READY_TIMEOUT_MS = 30_000;
const CREATION_OWNER_FEATURE = "session-creation-owner-v1";
const CODEX_CREATION_FEATURE = "session-creation-codex-v1";
const OPENCODE_CREATION_FEATURE = "session-creation-opencode-v1";
const PI_CREATION_FEATURE = "session-creation-pi-v1";
const ADAPTERS_CREATION_FEATURE = "session-creation-adapters-v1";
const SANDBOX_CREATION_FEATURE = "session-creation-sandbox-v1";
const BOOT_INSTRUCTIONS_FEATURE = "session-boot-instructions-v1";
/** Admits by system headroom per `admissionTier`, not by a share of RAM. */
const ADMISSION_TIER_FEATURE = "admission-tier-v1";
const MAX_CONTROL_REQUEST_BYTES = 1024 * 1024;
const COOPERATIVE_STOP_MS = 5_000;
const TERM_GRACE_MS = 1_500;
const KILL_VERIFY_MS = 1_000;
const DEFAULT_ATTACH_TIMEOUT_MS = isWindows ? 90_000 : 30_000;
const DEFAULT_AUXILIARY_IDLE_TIMEOUT_MS = 60 * 60_000;

function configuredAttachTimeoutMs() {
  const ms = Number(process.env.YEP_PROVIDER_RUNTIME_ATTACH_TIMEOUT_MS);
  return Number.isInteger(ms) && ms > 0 && ms <= 0x7fffffff
    ? ms
    : DEFAULT_ATTACH_TIMEOUT_MS;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(scriptDir, "..");
const devEntrypoint = join(scriptDir, "dev.js");
const workerEntrypoint = join(
  rootDir,
  "packages/server/src/sdk/providers/provider-runtime-worker.ts",
);

export function resolveProviderRuntimeWorkerPath(env = process.env) {
  const override = env.YEP_PROVIDER_RUNTIME_WORKER_PATH?.trim();
  return override ? resolve(override) : workerEntrypoint;
}

// Launch facts published for the agent itself to read. They carry no product
// prefix on purpose: `filterEnvForChildProcess` drops inherited `YEP_*` from a
// provider child, so a `YEP_`-named marker would reach the worker and vanish
// one process later. See topics/ya-env-vars.md.
const AGENT_LAUNCH_ENV_NAMES = [
  "AGENT_SERVER_URL",
  "AGENT_LAUNCHER",
  "AGENT_LAUNCH_HARNESS",
  "AGENT_LAUNCH_MODEL",
  "AGENT_LAUNCH_EFFORT",
];

// Names these markers used before 2026-08-17. A YA server running inside a
// session an older YA launched would otherwise pass the outer session's stale
// values down as if they described this launch.
const REPLACED_AGENT_LAUNCH_ENV_NAMES = [
  "YEP_AGENT_HARNESS",
  "YEP_AGENT_INITIAL_MODEL",
  "YEP_AGENT_INITIAL_EFFORT",
];

const AGENT_LAUNCHER_NAME = "yepanywhere";

// Copy of `agentHarness` in packages/shared/src/types.ts, which owns the
// mapping: this host runs under plain `node` and cannot import TypeScript.
// packages/server/test/sdk/providers/agent-harness.test.ts fails if they part.
export function agentHarness(providerName) {
  switch (providerName) {
    case "claude-gateway":
    case "claude-ollama":
      return "claude";
    case "codex-oss":
      return "codex";
    default:
      return providerName;
  }
}

/**
 * @param {string} providerName
 * @param {{ staticAgentEnvironment?: NodeJS.ProcessEnv, launchModel?: string, model?: string, effort?: string } | undefined} options
 * @param {NodeJS.ProcessEnv} [baseEnvironment]
 */
export function withAgentLaunchEnvironment(
  providerName,
  options,
  baseEnvironment = {},
) {
  const environment = { ...baseEnvironment };
  for (const name of AGENT_LAUNCH_ENV_NAMES) delete environment[name];
  for (const name of REPLACED_AGENT_LAUNCH_ENV_NAMES) delete environment[name];

  environment.AGENT_LAUNCHER = AGENT_LAUNCHER_NAME;
  environment.AGENT_LAUNCH_HARNESS = agentHarness(providerName);
  const serverUrl = options?.staticAgentEnvironment?.AGENT_SERVER_URL;
  if (typeof serverUrl === "string" && serverUrl)
    environment.AGENT_SERVER_URL = serverUrl;
  // Prefer the concrete id the server resolved the selection to, so an alias
  // such as "opus" still tells the agent which model version it is.
  const launchModel = options?.launchModel || options?.model;
  const model =
    typeof launchModel === "string" ? launchModel.trim() : undefined;
  const effort =
    typeof options?.effort === "string" ? options.effort.trim() : undefined;
  if (model) environment.AGENT_LAUNCH_MODEL = model;
  if (effort) environment.AGENT_LAUNCH_EFFORT = effort;
  return environment;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function controlError(outcome, message) {
  const error = new Error(message);
  error.outcome = outcome;
  return error;
}

function errorOutcome(error, fallback = "rejected") {
  return error && typeof error === "object" && typeof error.outcome === "string"
    ? error.outcome
    : fallback;
}

function removePathIfPresent(path) {
  if (isNamedPipePath(path) || !existsSync(path)) return;
  try {
    rmSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function captureProcessGroup(processGroupId) {
  const leaderStartTime = readProcessStartTime(processGroupId);
  if (!leaderStartTime) {
    throw new Error(
      `Cannot capture provider process group ${processGroupId} identity`,
    );
  }
  return { processGroupId, leaderStartTime };
}

async function waitForProcessGroupExit(target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isOwnedProcessGroupAlive(target)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await delay(Math.min(25, remaining));
  }
  return true;
}

function signalProcessGroup(target, signal) {
  if (!isOwnedProcessGroupAlive(target)) return;
  try {
    process.kill(-target.processGroupId, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

async function terminateProcessGroup(target) {
  if (!isOwnedProcessGroupAlive(target)) return;
  signalProcessGroup(target, "SIGTERM");
  if (await waitForProcessGroupExit(target, TERM_GRACE_MS)) return;
  signalProcessGroup(target, "SIGKILL");
  if (!(await waitForProcessGroupExit(target, KILL_VERIFY_MS))) {
    throw new Error(
      `Provider runtime process group ${target.processGroupId} survived SIGKILL`,
    );
  }
}

function publicRuntimeEntry(entry) {
  return {
    hostProtocolVersion: HOST_PROTOCOL_VERSION,
    runtimeId: entry.runtimeId,
    sessionId: entry.sessionId,
    harness: entry.harness,
    providerSessionId: entry.providerSessionId,
    yaSessionId: entry.yaSessionId,
    providerName: entry.providerName,
    projectPath: entry.projectPath,
    socketPath: entry.socketPath,
    pid: entry.pid,
    processGroupId: entry.processGroupId,
    providerProcessGroupIds: [...entry.providerProcessGroups.keys()],
    state: entry.state,
    attachedServerGeneration: entry.attachedServerGeneration,
    startedAt: entry.startedAt,
    unviewedSince: entry.unviewedSince,
    lifecycleCapabilities: { viewerPresence: true },
    detachedAt: entry.detachedAt,
    reattach: entry.reattach,
    worker: entry.workerMetadata,
    ...(entry.binding
      ? {
          binding: entry.binding,
          workerProtocolVersion: BOUND_RUNTIME_PROTOCOL_VERSION,
        }
      : {}),
    ...(entry.creation
      ? {
          creation: entry.creation,
          workerProtocolVersion: 2,
          worker: entry.workerMetadata
            ? { ...entry.workerMetadata, creation: entry.creation }
            : undefined,
        }
      : {}),
    imagePreparationProfile: getProviderImageSizing(
      entry.providerName,
      entry.launchRecipe.options.launchModel ??
        entry.launchRecipe.options.model,
    ).profiles.sd,
    acceptsSessionTurns: entry.state !== "closing" && !entry.activeSubmissionId,
  };
}

export class ProviderRuntimeHost {
  constructor({
    runtimeDir,
    controlSocketPath,
    token,
    attachTimeoutMs = configuredAttachTimeoutMs(),
    rolling = false,
    onIdleExit = (reason) => this.shutdown(reason),
    notifyWrapper = () => {},
    workerPath = workerEntrypoint,
    terminateGroup = /** @type {((target: any) => Promise<void>) | undefined} */ (
      undefined
    ),
    isGroupAlive = /** @type {((target: any) => boolean) | undefined} */ (
      undefined
    ),
    descriptorId = randomUUID(),
    onOwnershipLost = (reason) => {
      void this.shutdown(reason).catch(() => {});
    },
    publishDescriptor = /** @type {(changes: { processGroups: any[] }) => void} */ (
      () => {}
    ),
    initialTurnReceipts = [],
    publishTurnReceipts = () => {},
    initialRecentRuntimes = [],
    publishRecentRuntimes = /** @type {(entries: unknown[]) => void} */ (
      () => {}
    ),
  }) {
    this.runtimeDir = runtimeDir;
    this.controlSocketPath = controlSocketPath;
    this.token = token;
    this.rolling = rolling;
    this.retired = false;
    this.activeLaunchCount = 0;
    this.onIdleExit = onIdleExit;
    this.attachTimeoutMs = attachTimeoutMs;
    this.sendToWrapper = notifyWrapper;
    this.workerPath = workerPath;
    this.onOwnershipLost = onOwnershipLost;
    // Windows has no process groups: a Job object owns each worker's tree.
    this.workerJobs = isWindows
      ? new WindowsWorkerJobs((runtimeId) =>
          formatWindowsJobName(
            providerHostDirectoryHash(runtimeDir),
            descriptorId,
            runtimeId,
          ),
        )
      : null;
    this.terminateGroup =
      terminateGroup ??
      (this.workerJobs
        ? (target) => this.workerJobs.terminate(target)
        : terminateProcessGroup);
    this.isGroupAlive =
      isGroupAlive ??
      (this.workerJobs
        ? (target) => this.workerJobs.isAlive(target)
        : isOwnedProcessGroupAlive);
    this.publishDescriptor = publishDescriptor;
    this.descriptorPublished = false;
    this.runtimes = new Map();
    this.memoryBudget = new ProviderMemoryBudget();
    this.runtimeIdsBySessionId = new Map();
    this.retainedProcessGroups = new Map();
    this.registeredServers = new Map();
    this.appAuthorizations = new Map();
    this.projectServices = new ProviderProjectServices(
      (pid, target) => this.retainOwnedGroup(pid, target),
      (pid) => {
        const target = this.retainedProcessGroups.get(pid);
        if (!target) return true;
        if (this.isGroupAlive(target)) return false;
        this.retainedProcessGroups.delete(pid);
        this.checkIdle();
        this.refreshDescriptor();
        this.notifyWrapper({
          type: "runtimeExited",
          runtimeId: `provider-resource-${pid}`,
          processGroupIds: [pid],
          processGroups: [target],
          reason: "app exited",
        });
        return true;
      },
      this.terminateGroup,
    );
    this.connections = new Set();
    this.recentRuntimeCandidates = initialRecentRuntimes;
    this.publishRecentRuntimes = publishRecentRuntimes;
    this.server = null;
    this.shuttingDown = null;
    this.turnLedger = new ProviderRuntimeTurnLedger({
      resolveRuntime: (request) => this.resolveTurnRuntime(request),
      initialReceipts: initialTurnReceipts,
      writeReceipts: publishTurnReceipts,
      onTerminal: (runtime, outcome) => {
        this.checkIdle();
        if (!runtime?.auxiliaryOwned || runtime.state === "closing") return;
        if (outcome === "uncertain-after-acceptance") {
          void this.terminateRuntime(
            runtime.runtimeId,
            "headless session turn ended without a terminal provider receipt",
          ).catch((error) => {
            process.stderr.write(
              `[ProviderRuntimeHost] Failed to reap uncertain runtime ${runtime.runtimeId}: ${errorMessage(error)}\n`,
            );
          });
          return;
        }
        if (runtime.activeSubmissionId) return;
        this.armAttachDeadline(
          runtime,
          "headless provider runtime stayed idle",
          runtime.auxiliaryIdleTimeoutMs,
        );
      },
    });
  }

  get projectServiceWorker() {
    return this.projectServices.child;
  }

  get activeSessionTurnCount() {
    let count = 0;
    for (const turn of this.turnLedger.submissions.values())
      if (turn.state !== "terminal") count++;
    return count;
  }

  hasActiveSessionTurns() {
    return this.activeSessionTurnCount > 0;
  }

  isTrulyIdle() {
    return (
      this.runtimes.size === 0 &&
      this.activeLaunchCount === 0 &&
      this.retainedProcessGroups.size === 0 &&
      !this.hasActiveSessionTurns() &&
      !this.projectServiceWorker
    );
  }

  clearOrphanTimer() {
    clearTimeout(this.orphanTimer);
    this.orphanTimer = undefined;
  }

  checkIdle() {
    if (!this.rolling || this.shuttingDown) return;
    const idle = this.isTrulyIdle();
    if (!idle || this.registeredServers.size) this.clearOrphanTimer();
    if (!idle) return;
    if (this.retired) {
      // Let the request that drained the last worker send its confirmation.
      this.idleExit ??= setImmediate(() => {
        this.idleExit = undefined;
        if (!this.shuttingDown && this.isTrulyIdle())
          this.onIdleExit(this.retireReason);
      });
    } else if (!this.registeredServers.size && !this.orphanTimer) {
      this.orphanTimer = setTimeout(() => {
        this.orphanTimer = undefined;
        if (
          !this.registeredServers.size &&
          !this.shuttingDown &&
          this.isTrulyIdle()
        )
          this.onIdleExit("orphaned rolling host");
      }, 60_000);
    }
  }

  watchWrapper(channel, shutdown) {
    channel.on("message", (message) => {
      if (message?.type === "reloadInProgress")
        this.refreshDetachedAttachDeadlines();
    });
    channel.on("disconnect", () => shutdown("wrapper IPC closed"));
  }

  notifyWrapper(message) {
    try {
      this.sendToWrapper(message);
    } catch {
      // Wrapper loss is handled by the inherited IPC disconnect.
    }
  }

  async start() {
    // No launch may be accepted before its worker can be contained.
    await this.workerJobs?.start((error) => {
      process.stderr.write(
        `[ProviderRuntimeHost] Lost Windows Job ownership: ${errorMessage(error)}\n`,
      );
      this.onOwnershipLost("Windows Job helper lost");
    });
    try {
      if (this.shuttingDown)
        throw new Error("Provider runtime host is shutting down");
      await this.listen();
    } catch (error) {
      await this.workerJobs?.close();
      throw error;
    }
  }

  async listen() {
    removePathIfPresent(this.controlSocketPath);
    this.server = createServer((socket) => this.handleConnection(socket));
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.controlSocketPath);
    });
    if (!isNamedPipePath(this.controlSocketPath))
      chmodSync(this.controlSocketPath, 0o600);
    this.checkIdle();
    this.refreshDescriptor();
    this.notifyWrapper({
      type: "ready",
      protocolVersion: HOST_PROTOCOL_VERSION,
      controlSocketPath: this.controlSocketPath,
    });
  }

  refreshDescriptor() {
    const processGroups = new Map(this.retainedProcessGroups);
    for (const entry of this.runtimes.values()) {
      processGroups.set(entry.processGroupId, entry.processGroup);
      for (const [processGroupId, target] of entry.providerProcessGroups) {
        processGroups.set(processGroupId, target);
      }
    }
    try {
      this.publishDescriptor({ processGroups: [...processGroups.values()] });
      this.descriptorPublished = true;
    } catch (error) {
      // A Windows reader can block the replacement past every retry. The
      // previous descriptor still finds this host, and each worker's Job dies
      // with it, so a stale worker list must not cost live sessions.
      if (!isWindows || !this.descriptorPublished) throw error;
      process.stderr.write(
        `[ProviderRuntimeHost] Could not refresh the host descriptor: ${errorMessage(error)}\n`,
      );
    }
  }

  handleConnection(socket) {
    this.connections.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let registeredGeneration = null;

    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_CONTROL_REQUEST_BYTES) {
        buffer = "";
        socket.end(
          `${JSON.stringify({
            ok: false,
            outcome: "rejected",
            error: "Provider runtime host request exceeds 1 MiB",
          })}\n`,
        );
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          socket.write(
            `${JSON.stringify({ ok: false, error: "Invalid JSON request" })}\n`,
          );
          continue;
        }
        if (request.op === "projectServiceAuthorization") {
          const pending = this.appAuthorizations.get(request.authorizationId);
          if (pending?.socket === socket) {
            if (request.error) pending.reject(new Error(String(request.error)));
            else pending.resolve();
          }
          continue;
        }
        if (request.op === "sessionTurn") {
          try {
            this.validateRequest(request);
            request.sessionOptions = normalizeProviderSessionOptions(
              request.sessionOptions,
            );
            this.clearOrphanTimer();
            void this.turnLedger
              .open(request, socket)
              .finally(() => this.checkIdle())
              .catch((error) => {
                socket.end(
                  `${JSON.stringify({
                    id: request.id,
                    type: "error",
                    outcome: errorOutcome(error),
                    accepted: false,
                    error: errorMessage(error),
                  })}\n`,
                );
              });
          } catch (error) {
            socket.end(
              `${JSON.stringify({
                id: request.id,
                type: "error",
                outcome: errorOutcome(error),
                accepted: false,
                error: errorMessage(error),
              })}\n`,
            );
          }
          continue;
        }
        if (request.op === "awaitSessionTurn") {
          try {
            this.validateRequest(request);
            this.turnLedger.observe(request, socket);
          } catch (error) {
            socket.end(
              `${JSON.stringify({
                id: request.id,
                type: "error",
                outcome: errorOutcome(error),
                accepted: false,
                error: errorMessage(error),
              })}\n`,
            );
          }
          continue;
        }
        void this.handleRequest(request, socket)
          .then((result) => {
            if (request.op === "registerServer" && result?.generation) {
              registeredGeneration = result.generation;
              this.registeredServers.set(result.generation, socket);
              this.clearOrphanTimer();
            }
            socket.write(
              `${JSON.stringify({ id: request.id, ok: true, result })}\n`,
            );
          })
          .catch((error) => {
            socket.write(
              `${JSON.stringify({
                id: request.id,
                ok: false,
                outcome: errorOutcome(error),
                error: errorMessage(error),
              })}\n`,
            );
          });
      }
    });

    socket.on("close", () => {
      this.connections.delete(socket);
      for (const pending of this.appAuthorizations.values())
        if (pending.socket === socket)
          pending.reject(new Error("App controller disconnected"));
      if (!registeredGeneration) return;
      if (this.registeredServers.get(registeredGeneration) === socket) {
        this.registeredServers.delete(registeredGeneration);
      }
      this.detachGeneration(registeredGeneration);
      this.checkIdle();
    });
    socket.on("error", () => {});
  }

  runtimeOwnership() {
    // Unlike list, this includes closing and not-yet-bound workers.
    return [...this.runtimes.values()].map(
      ({ runtimeId, sessionId, state, harness, providerSessionId }) => ({
        runtimeId,
        sessionId,
        state,
        harness,
        providerSessionId,
      }),
    );
  }

  async handleRequest(request, socket) {
    this.validateRequest(request);

    switch (request.op) {
      case "retire": {
        if (!this.rolling) throw new Error("Only rolling hosts may retire");
        this.retired = true;
        this.retireReason =
          typeof request.reason === "string"
            ? request.reason
            : "retired rolling host drained";
        this.clearOrphanTimer();
        this.checkIdle();
        return { retired: true, exiting: this.isTrulyIdle() };
      }
      case "status":
        return {
          protocolVersion: HOST_PROTOCOL_VERSION,
          runtimeCount: this.runtimes.size,
          rolling: this.rolling,
          retired: this.retired,
          activeLaunchCount: this.activeLaunchCount,
          closingRuntimeCount: [...this.runtimes.values()].filter(
            (entry) => entry.state === "closing",
          ).length,
          retainedGroupCount: this.retainedProcessGroups.size,
          activeSessionTurnCount: this.activeSessionTurnCount,
          projectServiceWorker: !!this.projectServiceWorker,
          retainedProcessGroupCount: this.retainedProcessGroups.size,
          shuttingDown: this.shuttingDown !== null,
          features: [
            CREATION_OWNER_FEATURE,
            CODEX_CREATION_FEATURE,
            OPENCODE_CREATION_FEATURE,
            PI_CREATION_FEATURE,
            ADAPTERS_CREATION_FEATURE,
            SANDBOX_CREATION_FEATURE,
            BOOT_INSTRUCTIONS_FEATURE,
            BOUND_RUNTIME_FEATURE,
            ADMISSION_TIER_FEATURE,
            "runtime-control",
            "runtime-ownership",
            "session-turn",
            "session-turn-await",
            "session-turn-eventual",
            "session-turn-live-only",
            "session-turn-idle-timeout",
            "recent-runtime-recovery",
            "provider-session-options",
            ...(isWindows ? [] : ["project-services"]),
            "agent-api-revocation",
            "agent-api-management",
            "agent-api-peers",
          ],
        };
      case "registerServer": {
        const generation = this.requireString(request.generation, "generation");
        const current = this.registeredServers.get(generation);
        if (current && current !== socket) {
          throw new Error(
            `Server generation ${generation} is already registered`,
          );
        }
        if (!current) {
          this.refreshDetachedAttachDeadlines();
        }
        return {
          generation,
          protocolVersion: HOST_PROTOCOL_VERSION,
          ...(request.includeOwnership === true
            ? { ownership: this.runtimeOwnership() }
            : {}),
        };
      }
      case "projectService": {
        if (isWindows)
          throw new Error("Managed project apps are unsupported on Windows");
        const generation = this.requireString(request.generation, "generation");
        if (!this.registeredServers.has(generation) || this.shuttingDown)
          throw new Error(
            "App controller is not registered or host is closing",
          );
        return this.projectServices.request(
          { ...request.service, op: "service" },
          async () => {
            if (!this.registeredServers.has(generation) || socket.destroyed)
              throw new Error("App controller disconnected");
            await this.authorizeProjectService(request.id, socket);
          },
        );
      }
      case "launch":
        return await this.launch(request);
      case "launchOrClaim":
        return await this.launchOrClaim(request);
      case "bind":
        return await this.bind(request);
      case "runtimeOwnership":
        return this.runtimeOwnership();
      case "list":
      case "inventory":
        return [...this.runtimes.values()]
          .filter(
            (entry) =>
              entry.providerSessionId && this.isRuntimeClaimable(entry),
          )
          .map(publicRuntimeEntry);
      case "sessionTurnStatus":
        return this.turnLedger.status(
          this.requireString(request.submissionId, "submissionId"),
        );
      case "revokePeerAgentApi":
      case "revokeAgentApi": {
        const generation = this.requireString(request.generation, "generation");
        if (!this.registeredServers.has(generation))
          throw new Error("App controller is not registered");
        const serverId = this.requireString(request.serverId, "serverId");
        for (const entry of this.runtimes.values()) {
          if (entry.launchRecipe.options.agentApi?.serverId !== serverId)
            continue;
          const peerOnly = request.op === "revokePeerAgentApi";
          if (
            peerOnly &&
            (!entry.launchRecipe.options.agentApi?.management ||
              !entry.launchRecipe.options.agentApi?.peerAccess ||
              entry.launchRecipe.options.agentApi?.peerGrantId !==
                request.grantId)
          )
            continue;
          if (peerOnly) entry.peerAgentApiRevoked = true;
          else entry.agentApiRevoked = true;
          if (entry.child.connected)
            entry.child.send(
              { type: peerOnly ? "revokePeerAgentApi" : "revokeAgentApi" },
              () => {},
            );
        }
        return {};
      }
      case "interruptSessionTurn":
        return this.turnLedger.interrupt(
          this.requireString(request.submissionId, "submissionId"),
        );
      case "claim":
        return this.claim(request);
      case "confirmAttach":
        return this.confirmAttach(request);
      case "setViewerPresence":
        return this.setViewerPresence(request);
      case "release":
        return this.release(request);
      case "retainProcessGroup":
        return this.retainProcessGroup(request);
      case "terminate":
        await this.terminateRuntime(
          this.requireString(request.runtimeId, "runtimeId"),
          "server request",
        );
        return {};
      default:
        throw new Error(
          `Unknown provider runtime host operation: ${request.op}`,
        );
    }
  }

  authorizeProjectService(id, socket) {
    const authorizationId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        this.appAuthorizations.delete(authorizationId);
        callback(value);
      };
      const timer = setTimeout(
        () => finish(reject, new Error("App authorization timed out")),
        15_000,
      );
      this.appAuthorizations.set(authorizationId, {
        socket,
        resolve: () => finish(resolve),
        reject: (error) => finish(reject, error),
      });
      socket.write(
        `${JSON.stringify({ id, type: "authorize", authorizationId })}\n`,
      );
    });
  }

  validateRequest(request) {
    if (request?.token !== this.token) {
      throw new Error("Unauthorized provider runtime host request");
    }
    if (typeof request?.op !== "string") {
      throw new Error("Missing provider runtime host operation");
    }
    if (request.protocolVersion !== HOST_PROTOCOL_VERSION) {
      throw controlError(
        "incompatible",
        "Incompatible provider runtime host protocol",
      );
    }
  }

  requireString(value, name) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Missing ${name}`);
    }
    return value;
  }

  isRuntimeAlive(entry) {
    return this.isGroupAlive(entry.processGroup);
  }

  isRuntimeClaimable(entry) {
    return entry.state !== "closing" && this.isRuntimeAlive(entry);
  }

  runtimeForSession(sessionId) {
    const runtimeId = this.runtimeIdsBySessionId.get(sessionId);
    if (!runtimeId) return undefined;
    const entry = this.runtimes.get(runtimeId);
    if (!entry) this.runtimeIdsBySessionId.delete(sessionId);
    return entry;
  }

  matchingTurnRuntimes(target) {
    if (!target || typeof target !== "object") {
      throw new Error("Missing session-turn target");
    }
    const harness = this.requireString(target.harness, "target.harness");
    const providerSessionId = this.requireString(
      target.providerSessionId,
      "target.providerSessionId",
    );
    const yaSessionId =
      typeof target.yaSessionId === "string" && target.yaSessionId
        ? target.yaSessionId
        : undefined;
    const providerMatches = [...this.runtimes.values()].filter(
      (entry) =>
        this.isRuntimeClaimable(entry) &&
        entry.harness === harness &&
        entry.providerSessionId === providerSessionId,
    );
    if (
      yaSessionId &&
      providerMatches.some((entry) => entry.yaSessionId !== yaSessionId)
    ) {
      throw controlError(
        "ownership-unknown",
        "target.yaSessionId does not own the requested provider session",
      );
    }
    return providerMatches;
  }

  matchingRecentRuntimes(target) {
    if (!target || typeof target !== "object") {
      throw new Error("Missing session-turn target");
    }
    const harness = this.requireString(target.harness, "target.harness");
    const providerSessionId = this.requireString(
      target.providerSessionId,
      "target.providerSessionId",
    );
    const yaSessionId =
      typeof target.yaSessionId === "string" && target.yaSessionId
        ? target.yaSessionId
        : undefined;
    const now = Date.now();
    this.recentRuntimeCandidates = this.recentRuntimeCandidates.filter(
      (candidate) => Date.parse(candidate.expiresAt) >= now,
    );
    const providerMatches = this.recentRuntimeCandidates.filter(
      (candidate) =>
        candidate.target.harness === harness &&
        candidate.target.providerSessionId === providerSessionId,
    );
    if (
      yaSessionId &&
      providerMatches.some(
        (candidate) => candidate.target.yaSessionId !== yaSessionId,
      )
    ) {
      throw controlError(
        "ownership-unknown",
        "target.yaSessionId does not own the recent provider runtime",
      );
    }
    return providerMatches;
  }

  forgetRecentRuntime(target) {
    this.recentRuntimeCandidates = this.recentRuntimeCandidates.filter(
      (candidate) =>
        candidate.target.harness !== target.harness ||
        candidate.target.providerSessionId !== target.providerSessionId,
    );
  }

  async resolveTurnRuntime(request) {
    if (
      request.idleTimeoutMs !== undefined &&
      (!Number.isFinite(request.idleTimeoutMs) ||
        request.idleTimeoutMs < 1000 ||
        request.idleTimeoutMs > 86_400_000)
    ) {
      throw new Error("idleTimeoutMs must be between 1000 and 86400000");
    }
    const matches = this.matchingTurnRuntimes(request.target);
    if (matches.length > 1) {
      throw controlError(
        "ownership-unknown",
        "Session-turn target matches multiple provider runtimes",
      );
    }
    if (matches.length === 1) {
      this.forgetRecentRuntime(request.target);
      return matches[0];
    }
    if (request.liveOnly === true) {
      throw controlError(
        "not-alive",
        "No live provider worker matches the requested target",
      );
    }
    if (request.resumeRecentRuntime === true) {
      const recentMatches = this.matchingRecentRuntimes(request.target);
      if (recentMatches.length > 1) {
        throw controlError(
          "ownership-unknown",
          "Session-turn target matches multiple recent provider runtimes",
        );
      }
      if (recentMatches.length === 1) {
        const runtime = await this.launchOrClaim(
          {
            target: recentMatches[0].target,
            launch: {
              ...recentMatches[0].launch,
              idleTimeoutMs: request.idleTimeoutMs,
            },
          },
          true,
        );
        this.forgetRecentRuntime(request.target);
        return runtime;
      }
    }
    if (!request.launch) return null;
    return await this.launchOrClaim(
      {
        target: request.target,
        launch: { ...request.launch, idleTimeoutMs: request.idleTimeoutMs },
      },
      true,
    );
  }

  assertAcceptingLaunches() {
    if (this.retired)
      throw controlError("host_retired", "Rolling provider host retired");
  }

  async launchOrClaim(request, returnEntry = false) {
    this.assertAcceptingLaunches();
    const matches = this.matchingTurnRuntimes(request.target);
    if (matches.length > 1) {
      throw controlError(
        "ownership-unknown",
        "Provider target matches multiple runtimes",
      );
    }
    if (matches.length === 1) {
      this.forgetRecentRuntime(request.target);
      return returnEntry ? matches[0] : publicRuntimeEntry(matches[0]);
    }
    const launch = request.launch;
    if (!launch || typeof launch !== "object") return null;
    const providerName = this.requireString(
      launch.providerName,
      "launch.providerName",
    );
    if (agentHarness(providerName) !== request.target.harness) {
      throw new Error("Launch provider does not match the target harness");
    }
    const entry = await this.launch(
      {
        auxiliaryOwned: true,
        auxiliaryIdleTimeoutMs: launch.idleTimeoutMs,
        providerName,
        ...(launch.binding ? { binding: launch.binding } : {}),
        projectPath: launch.projectPath,
        providerSessionId: request.target.providerSessionId,
        yaSessionId: request.target.yaSessionId,
        sessionId:
          request.target.yaSessionId ?? request.target.providerSessionId,
        options: {
          ...launch.options,
          cwd: launch.projectPath,
          resumeSessionId: request.target.providerSessionId,
        },
        runtimeConfig: launch.runtimeConfig ?? {},
        reattach: launch.reattach ?? {},
      },
      true,
    );
    return returnEntry ? entry : publicRuntimeEntry(entry);
  }

  async launch(request, returnEntry = false) {
    this.assertAcceptingLaunches();
    this.clearOrphanTimer();
    this.activeLaunchCount++;
    try {
      return await this.launchWorker(request, returnEntry);
    } finally {
      this.activeLaunchCount--;
      this.checkIdle();
    }
  }

  async launchWorker(request, returnEntry) {
    if (this.shuttingDown) {
      throw new Error("Provider runtime host is shutting down");
    }
    const auxiliaryOwned = request.auxiliaryOwned === true;
    const generation = auxiliaryOwned
      ? undefined
      : this.requireString(request.generation, "generation");
    if (generation && !this.registeredServers.has(generation)) {
      throw new Error(`Server generation ${generation} is not registered`);
    }
    const providerName = this.requireString(
      request.providerName,
      "providerName",
    );
    let requiredWorkerFeatures =
      request.requiredWorkerFeatures === undefined
        ? []
        : request.requiredWorkerFeatures;
    if (
      !Array.isArray(requiredWorkerFeatures) ||
      requiredWorkerFeatures.length > 8 ||
      requiredWorkerFeatures.some(
        (feature) =>
          typeof feature !== "string" ||
          !/^[a-z][a-z0-9-]{0,127}$/.test(feature),
      )
    ) {
      throw new Error("Invalid required provider worker features");
    }
    const creation =
      request.creation === undefined
        ? undefined
        : parseCreationRuntimeIdentity(request.creation);
    const binding =
      request.binding === undefined
        ? undefined
        : parseBoundRuntimeIdentity(request.binding);
    if (creation && binding)
      throw new Error("A continuation cannot be a new creation attempt");
    if (binding && !requiredWorkerFeatures.includes(BOUND_RUNTIME_FEATURE)) {
      if (requiredWorkerFeatures.length === 8)
        throw new Error("Too many required provider worker features");
      requiredWorkerFeatures = [
        ...requiredWorkerFeatures,
        BOUND_RUNTIME_FEATURE,
      ];
    }
    if (binding && request.sessionId !== binding.sessionId)
      throw new Error("Native continuation must claim its YA identity");
    if (
      binding &&
      (agentHarness(providerName) !== binding.native.family ||
        request.options?.publicSessionId !== binding.sessionId ||
        request.options?.resumeSessionId !== binding.native.id ||
        !sameBoundRuntimeIdentity(binding, {
          version: 1,
          sessionId: request.options?.publicSessionId,
          native: request.options?.nativeResumeSource?.native,
        }))
    )
      throw new Error("Native continuation does not match its launch source");
    const nativeCreationFeature =
      creation && !["claude", "codex", "opencode", "pi"].includes(providerName)
        ? ADAPTERS_CREATION_FEATURE
        : creation?.nativeNamespace.family === "codex"
          ? CODEX_CREATION_FEATURE
          : creation?.nativeNamespace.family === "opencode"
            ? OPENCODE_CREATION_FEATURE
            : creation?.nativeNamespace.family === "pi"
              ? PI_CREATION_FEATURE
              : undefined;
    if (
      nativeCreationFeature &&
      !requiredWorkerFeatures.includes(nativeCreationFeature)
    ) {
      if (requiredWorkerFeatures.length >= 8)
        throw new Error("Too many required provider worker features");
      requiredWorkerFeatures.push(nativeCreationFeature);
    }
    if (
      creation &&
      request.options?.sessionSandboxOptions?.level === "project-write" &&
      !requiredWorkerFeatures.includes(SANDBOX_CREATION_FEATURE)
    ) {
      if (requiredWorkerFeatures.length >= 8)
        throw new Error("Too many required provider worker features");
      requiredWorkerFeatures.push(SANDBOX_CREATION_FEATURE);
    }
    // An older worker would ignore the option and load the operator's layer.
    if (
      request.options?.bootInstructions !== undefined &&
      !requiredWorkerFeatures.includes(BOOT_INSTRUCTIONS_FEATURE)
    ) {
      if (requiredWorkerFeatures.length >= 8)
        throw new Error("Too many required provider worker features");
      requiredWorkerFeatures.push(BOOT_INSTRUCTIONS_FEATURE);
    }
    if (creation && !requiredWorkerFeatures.includes(CREATION_OWNER_FEATURE)) {
      if (requiredWorkerFeatures.length === 8)
        throw new Error("Too many required provider worker features");
      requiredWorkerFeatures = [
        ...requiredWorkerFeatures,
        CREATION_OWNER_FEATURE,
      ];
    }
    const projectPath = this.requireString(request.projectPath, "projectPath");
    if (creation && request.sessionId !== creation.sessionId)
      throw new Error("Managed provider launch must claim its YA identity");
    const sessionId =
      typeof request.sessionId === "string" && request.sessionId
        ? request.sessionId
        : undefined;
    const providerSessionId = binding
      ? binding.native.id
      : creation
        ? undefined
        : typeof request.providerSessionId === "string" &&
            request.providerSessionId
          ? request.providerSessionId
          : sessionId;
    const yaSessionId = binding
      ? binding.sessionId
      : creation
        ? creation.sessionId
        : typeof request.yaSessionId === "string" && request.yaSessionId
          ? request.yaSessionId
          : sessionId;
    if (sessionId) {
      const existing = this.runtimeForSession(sessionId);
      if (existing) {
        if (creation || binding || existing.creation || existing.binding)
          throw controlError(
            "ownership-unknown",
            "Managed creation already has a runtime; claim its exact attempt",
          );
        if (this.isRuntimeClaimable(existing)) {
          throw new Error(
            `Provider session ${sessionId} already has a runtime`,
          );
        }
        await this.terminateRuntime(
          existing.runtimeId,
          "replace stale provider session runtime",
        );
        if (this.runtimeForSession(sessionId)) {
          throw new Error(
            `Provider session ${sessionId} already has a runtime`,
          );
        }
      }
    }
    const runtimeId = randomUUID();
    const socketPath = isWindows
      ? createWorkerPipePath(this.runtimeDir, runtimeId)
      : join(
          this.runtimeDir,
          `provider-${runtimeId.replaceAll("-", "").slice(0, 16)}.sock`,
        );
    assertProviderSocketPath(socketPath);
    removePathIfPresent(socketPath);

    const options = request.options ?? {};
    const staticAgentEnvironment =
      options.staticAgentEnvironment &&
      typeof options.staticAgentEnvironment === "object" &&
      !Array.isArray(options.staticAgentEnvironment)
        ? options.staticAgentEnvironment
        : {};
    const agentLaunchEnvironment = withAgentLaunchEnvironment(
      providerName,
      options,
      { ...process.env, ...staticAgentEnvironment },
    );
    const {
      staticAgentEnvironment: _staticAgentEnvironment,
      admissionTier,
      ...workerBase
    } = options;
    const workerOptions = {
      ...workerBase,
      browserDebugEnvironment: staticAgentEnvironment,
      remoteEnv: withAgentLaunchEnvironment(providerName, options, {
        ...options.remoteEnv,
        ...staticAgentEnvironment,
      }),
    };
    const launchInput = JSON.stringify({
      providerName,
      ...(creation ? { creation } : {}),
      ...(binding ? { binding } : {}),
      options: workerOptions,
      runtimeConfig: request.runtimeConfig ?? {},
    });

    await this.readWorkerJobMembers();
    const releaseReservation = await this.memoryBudget.reserve(
      providerName,
      () => {
        const roots = Array.from(this.runtimes.values(), (entry) => ({
          provider: entry.providerName,
          pid: entry.pid,
          processGroupIds: [
            entry.processGroupId,
            ...entry.providerProcessGroups.keys(),
          ],
          memberPids: entry.jobMemberPids,
          startupReserved: entry.startupReserved,
        }));
        if (this.retainedProcessGroups.size)
          roots.push({
            processGroupIds: [...this.retainedProcessGroups.keys()],
          });
        return roots;
      },
      { admissionTier: auxiliaryOwned ? "auxiliary" : admissionTier },
    );
    let child, entry, deliverHeldMessages;
    // Held until the provider has started or its startup is cleaned up: until
    // then its memory is a promise that no headroom reading can show.
    const releaseMemory = (started) => {
      if (entry) entry.startupReserved = false;
      releaseReservation(started);
    };
    const assertAdmitted = () => {
      if (
        this.shuttingDown ||
        (generation && !this.registeredServers.has(generation))
      )
        throw new Error("Provider host no longer accepts this launch");
      if (sessionId && this.runtimeForSession(sessionId))
        throw controlError(
          "ownership-unknown",
          "Provider session already has a runtime",
        );
    };
    try {
      assertAdmitted();
      child = spawn(
        process.execPath,
        ["--import", "tsx", "--conditions", "source", this.workerPath],
        {
          cwd: rootDir,
          // A detached Windows worker would open a console for each tool. Its
          // Job object isolates the tree instead.
          detached: !isWindows,
          windowsHide: true,
          stdio: ["pipe", "inherit", "inherit", "ipc"],
          env: {
            ...agentLaunchEnvironment,
            YEP_PROVIDER_WORKER_SOCKET: socketPath,
            YEP_PROVIDER_WORKER_TOKEN: this.token,
            YEP_PROVIDER_WORKER_RUNTIME_ID: runtimeId,
          },
          shell: false,
        },
      );
      if (!child.pid || !child.stdin) {
        child.once("error", () => {});
        throw new Error("Provider worker launch returned no PID or input pipe");
      }
      child.on("error", (error) => {
        process.stderr.write(
          `[ProviderRuntime ${runtimeId.slice(0, 8)}] ${errorMessage(error)}\n`,
        );
      });
      let processGroup;
      if (this.workerJobs) {
        deliverHeldMessages = holdWorkerMessages(child);
        // Admission is checked again here: two launches of one session can
        // both be waiting, and only the first to finish may keep its worker.
        processGroup = await this.workerJobs.contain(
          child,
          runtimeId,
          assertAdmitted,
        );
      } else {
        processGroup = captureProcessGroup(child.pid);
      }

      const startedAt = new Date().toISOString();
      entry = {
        runtimeId,
        sessionId,
        binding,
        creation: creation
          ? { identity: creation, initialInputConsumed: false }
          : undefined,
        harness: agentHarness(providerName),
        providerSessionId,
        yaSessionId,
        providerName,
        projectPath,
        socketPath,
        pid: child.pid,
        processGroupId: child.pid,
        processGroup,
        providerProcessGroups: new Map(),
        child,
        state: "starting",
        startupReserved: true,
        attachedServerGeneration: generation,
        auxiliaryOwned,
        controllerAttached: false,
        startedAt,
        unviewedSince: startedAt,
        viewerAttached: false,
        detachedAt: undefined,
        reattach:
          request.reattach && typeof request.reattach === "object"
            ? request.reattach
            : {},
        workerMetadata: undefined,
        attachTimer: null,
        attachDeadlineReason: null,
        terminationPromise: null,
        activeSubmissionId: undefined,
        auxiliaryIdleTimeoutMs:
          request.auxiliaryIdleTimeoutMs ?? DEFAULT_AUXILIARY_IDLE_TIMEOUT_MS,
        launchRecipe: {
          providerName,
          ...(binding ? { binding } : {}),
          projectPath,
          // A recent recipe can resume the conversation, never an input from
          // its previous owner. A fresh submission supplies its own text.
          options: structuredClone(
            binding ? { ...options, initialMessage: undefined } : options,
          ),
          runtimeConfig: structuredClone(request.runtimeConfig ?? {}),
          reattach: structuredClone(request.reattach ?? {}),
        },
      };
      this.runtimes.set(runtimeId, entry);
      if (sessionId) this.runtimeIdsBySessionId.set(sessionId, runtimeId);
    } catch (error) {
      releaseMemory(false);
      throw error;
    }
    this.notifyWrapper({
      type: "runtimeLaunched",
      runtimeId,
      pid: entry.pid,
      processGroupId: entry.processGroupId,
      processGroups: [entry.processGroup],
      providerName,
    });

    child.on("message", (message) => {
      void this.handleWorkerMessage(entry, message).catch((error) => {
        process.stderr.write(
          `[ProviderRuntimeHost] Worker ${runtimeId} sent an invalid lifecycle update: ${errorMessage(error)}\n`,
        );
        void this.terminateRuntime(
          runtimeId,
          "invalid worker lifecycle update",
        ).catch((terminationError) => {
          process.stderr.write(
            `[ProviderRuntimeHost] Failed to reap ${runtimeId}: ${errorMessage(terminationError)}\n`,
          );
        });
      });
    });
    child.on("exit", () => {
      void this.handleRuntimeExit(runtimeId);
    });

    try {
      this.refreshDescriptor();
    } catch (error) {
      await this.terminateRuntime(
        runtimeId,
        "provider host descriptor publication failed",
      ).catch(() => {});
      releaseMemory(false);
      throw error;
    }

    let launchInputReleased = false;
    const releaseLaunchInput = () => {
      if (launchInputReleased) return;
      launchInputReleased = true;
      child.stdin.end(launchInput);
    };
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.off("message", onMessage);
        child.off("exit", onExit);
        fn();
      };
      const onMessage = (message) => {
        if (message?.type === "launchHello" && !launchInputReleased) {
          if (
            message.protocolVersion !== 1 ||
            !Array.isArray(message.features) ||
            message.features.length > 8 ||
            message.features.some(
              (feature) =>
                typeof feature !== "string" ||
                !/^[a-z][a-z0-9-]{0,127}$/.test(feature),
            ) ||
            !requiredWorkerFeatures.every((feature) =>
              message.features.includes(feature),
            )
          ) {
            finish(() =>
              reject(
                new Error("Provider worker lacks required launch support"),
              ),
            );
            return;
          }
          try {
            releaseLaunchInput();
          } catch (error) {
            finish(() => reject(error));
            return;
          }
        }
        if (message?.type === "ready") {
          if (!launchInputReleased) {
            finish(() =>
              reject(new Error("Provider worker became ready before launch")),
            );
            return;
          }
          if (entry.peerAgentApiRevoked && child.connected)
            child.send({ type: "revokePeerAgentApi" }, () => {});
          if (entry.agentApiRevoked && child.connected)
            child.send({ type: "revokeAgentApi" }, () => {});
          finish(() => resolve(message));
        }
        if (message?.type === "startupError") {
          finish(() => reject(new Error(message.error)));
        }
      };
      const onExit = (code, signal) =>
        finish(() =>
          reject(
            new Error(
              `Provider worker exited before ready (code=${code}, signal=${signal})`,
            ),
          ),
        );
      const timeout = setTimeout(
        () =>
          finish(() => reject(new Error("Provider worker startup timed out"))),
        WORKER_READY_TIMEOUT_MS,
      );
      child.on("message", onMessage);
      child.once("exit", onExit);
      // A worker can exit between hello and stdin delivery. Keep a handler on
      // that pipe after settlement too, so a late EPIPE cannot kill the host.
      child.stdin.on("error", (error) => finish(() => reject(error)));
    });
    // Contained on every platform by now, so launch input may be released.
    deliverHeldMessages?.();

    let started = false;
    try {
      // Older workers ignore unknown launch JSON. Keep all launch input withheld
      // until positive pre-start support; legacy starts retain immediate stdin.
      if (requiredWorkerFeatures.length === 0 && !launchInputReleased)
        releaseLaunchInput();
      const readyMessage = await ready;
      entry.workerMetadata = readyMessage.metadata;
      if (
        binding &&
        !sameBoundRuntimeIdentity(binding, readyMessage.metadata?.binding)
      )
        throw controlError(
          "ownership-unknown",
          "Provider worker returned a different native binding",
        );
      if (creation)
        this.recordCreationEvidence(entry, readyMessage.metadata?.creation);
      if (
        !creation &&
        typeof readyMessage.metadata?.sessionId === "string" &&
        readyMessage.metadata.sessionId
      ) {
        if (
          entry.providerSessionId &&
          entry.providerSessionId !== readyMessage.metadata.sessionId
        ) {
          throw controlError(
            "ownership-unknown",
            "Provider worker resumed a different durable session identity",
          );
        }
        entry.providerSessionId = readyMessage.metadata.sessionId;
      }
      if (
        Number.isInteger(readyMessage.providerPid) &&
        readyMessage.providerPid > 1
      ) {
        this.rememberProviderProcessGroup(entry, readyMessage.providerPid);
      }
      if (entry.auxiliaryOwned) {
        entry.state = "detached";
        entry.detachedAt = new Date().toISOString();
        this.armAttachDeadline(
          entry,
          "headless provider runtime stayed idle",
          entry.auxiliaryIdleTimeoutMs,
        );
      } else {
        this.armAttachDeadline(
          entry,
          entry.sessionId
            ? "provider runtime controller did not attach"
            : "provider runtime identity was not bound",
        );
      }
      if (entry.providerSessionId) {
        this.forgetRecentRuntime({
          harness: entry.harness,
          providerSessionId: entry.providerSessionId,
        });
      }
      started = true;
      return returnEntry ? entry : publicRuntimeEntry(entry);
    } catch (error) {
      await this.terminateRuntime(runtimeId, "launch failure").catch(() => {
        // Keep the settling overlap when a surviving process group could still allocate.
        started = true;
      });
      throw error;
    } finally {
      releaseMemory(started);
    }
  }

  async handleWorkerMessage(entry, message) {
    if (message?.type === "creationEvidence") {
      this.recordCreationEvidence(entry, message.creation);
      return;
    }
    if (this.turnLedger.handleWorkerMessage(entry, message)) {
      if (message.type === "sessionTurnAccepted") {
        this.clearAttachDeadline(entry);
      }
      return;
    }
    // This worker's Job already owns every descendant that these messages
    // name, and no process can leave the Job to outlive it.
    if (
      isWindows &&
      (message?.type === "retainedProcessGroup" ||
        message?.type === "providerPid")
    )
      return;
    if (
      message?.type === "retainedProcessGroup" &&
      Number.isInteger(message.processGroupId) &&
      message.processGroupId > 1 &&
      isProcessGroupAlive(message.processGroupId)
    ) {
      const target = captureProcessGroup(message.processGroupId);
      this.retainedProcessGroups.set(message.processGroupId, target);
      this.refreshDescriptor();
      this.notifyWrapper({
        type: "runtimeTargets",
        runtimeId: `provider-resource-${message.processGroupId}`,
        processGroupIds: [message.processGroupId],
        processGroups: [target],
      });
      return;
    }
    if (message?.type === "bound" && typeof message.sessionId === "string") {
      if (entry.creation || entry.binding)
        throw new Error(
          "Managed worker cannot publish an unfenced native binding",
        );
      await this.bind({
        runtimeId: entry.runtimeId,
        sessionId: message.sessionId,
        providerSessionId: message.sessionId,
        yaSessionId: message.sessionId,
      });
      return;
    }
    if (
      message?.type === "controllerDetached" &&
      typeof message.generation === "string" &&
      entry.attachedServerGeneration === message.generation
    ) {
      this.release({
        runtimeId: entry.runtimeId,
        generation: message.generation,
        ...(entry.creation
          ? { creation: entry.creation.identity, workerProtocolVersion: 2 }
          : entry.binding
            ? {
                binding: entry.binding,
                workerProtocolVersion: BOUND_RUNTIME_PROTOCOL_VERSION,
              }
            : {}),
      });
      return;
    }
    if (
      message?.type === "providerPid" &&
      Number.isInteger(message.pid) &&
      message.pid > 1
    ) {
      if (entry.state !== "closing") {
        this.rememberProviderProcessGroup(entry, message.pid);
      } else if (isProcessGroupAlive(message.pid)) {
        // A dying worker's report can follow its exit, after cleanup has
        // already taken its targets.
        await this.terminateGroup(captureProcessGroup(message.pid));
      }
    }
  }

  /** Job members count toward a configured provider budget. */
  async readWorkerJobMembers() {
    if (!this.workerJobs || !this.memoryBudget.measuresProviders) return;
    await Promise.all(
      Array.from(this.runtimes.values(), async (entry) => {
        entry.jobMemberPids = await this.workerJobs.memberPids(
          entry.processGroup,
        );
      }),
    );
  }

  rememberProviderProcessGroup(entry, processGroupId) {
    if (isWindows) return;
    try {
      entry.providerProcessGroups.set(
        processGroupId,
        captureProcessGroup(processGroupId),
      );
      this.refreshDescriptor();
      this.notifyRuntimeTargets(entry);
    } catch (error) {
      if (isProcessGroupAlive(processGroupId)) throw error;
    }
  }

  recordCreationEvidence(entry, value) {
    if (!entry.creation) throw new Error("Unexpected creation owner evidence");
    const next = parseCreationRuntimeEvidence(value);
    if (
      !sameCreationRuntimeIdentity(entry.creation.identity, next.identity) ||
      (entry.creation.nativeSessionId &&
        next.nativeSessionId &&
        entry.creation.nativeSessionId !== next.nativeSessionId)
    )
      throw new Error("Provider creation evidence conflicts with its attempt");
    entry.creation = {
      identity: entry.creation.identity,
      nativeSessionId: next.nativeSessionId ?? entry.creation.nativeSessionId,
      initialInputConsumed:
        entry.creation.initialInputConsumed || next.initialInputConsumed,
    };
    if (entry.creation.nativeSessionId)
      entry.providerSessionId = entry.creation.nativeSessionId;
  }

  assertManagedController(entry, request) {
    if (
      entry.binding
        ? request.workerProtocolVersion !== BOUND_RUNTIME_PROTOCOL_VERSION ||
          !sameBoundRuntimeIdentity(entry.binding, request.binding)
        : request.binding !== undefined
    )
      throw controlError(
        "ownership-unknown",
        "Provider worker requires its exact native binding and protocol",
      );
    if (
      entry.creation &&
      (request.workerProtocolVersion !== 2 ||
        !sameCreationRuntimeIdentity(entry.creation.identity, request.creation))
    )
      throw controlError(
        "ownership-unknown",
        "Managed provider worker requires its exact creation identity and protocol 2",
      );
    if (!entry.creation && request.creation !== undefined)
      throw controlError(
        "ownership-unknown",
        "Legacy provider worker has no creation identity",
      );
  }

  notifyRuntimeTargets(entry) {
    this.notifyWrapper({
      type: "runtimeTargets",
      runtimeId: entry.runtimeId,
      processGroupIds: [
        entry.processGroupId,
        ...entry.providerProcessGroups.keys(),
      ],
      processGroups: [
        entry.processGroup,
        ...entry.providerProcessGroups.values(),
      ],
    });
  }

  async bind(request) {
    const runtimeId = this.requireString(request.runtimeId, "runtimeId");
    const sessionId = this.requireString(request.sessionId, "sessionId");
    const providerSessionId =
      typeof request.providerSessionId === "string" && request.providerSessionId
        ? request.providerSessionId
        : sessionId;
    const yaSessionId =
      typeof request.yaSessionId === "string" && request.yaSessionId
        ? request.yaSessionId
        : sessionId;
    const entry = this.runtimes.get(runtimeId);
    if (entry?.creation || entry?.binding)
      throw new Error("Managed native binding requires worker evidence");
    if (!entry || !this.isRuntimeClaimable(entry)) {
      throw new Error(`Unknown or dead provider runtime ${runtimeId}`);
    }
    if (entry.sessionId && entry.sessionId !== sessionId) {
      throw new Error(`Provider runtime ${runtimeId} is already bound`);
    }
    if (
      entry.providerSessionId &&
      entry.providerSessionId !== providerSessionId
    ) {
      throw new Error(`Provider runtime ${runtimeId} has a different identity`);
    }
    const duplicate = this.runtimeForSession(sessionId);
    if (duplicate && duplicate.runtimeId !== runtimeId) {
      if (this.isRuntimeClaimable(duplicate)) {
        throw new Error(`Provider session ${sessionId} already has a runtime`);
      }
      await this.terminateRuntime(
        duplicate.runtimeId,
        "replace stale provider session binding",
      );
    }
    if (!this.isRuntimeClaimable(entry)) {
      throw new Error(`Provider runtime ${runtimeId} ended while binding`);
    }
    const replacement = this.runtimeForSession(sessionId);
    if (replacement && replacement.runtimeId !== runtimeId) {
      throw new Error(`Provider session ${sessionId} already has a runtime`);
    }
    entry.sessionId = sessionId;
    entry.providerSessionId = providerSessionId;
    entry.yaSessionId = yaSessionId;
    this.runtimeIdsBySessionId.set(sessionId, runtimeId);
    if (entry.controllerAttached) {
      entry.state = "attached";
      this.clearAttachDeadline(entry);
    } else if (entry.auxiliaryOwned) {
      entry.state = "detached";
      this.armAttachDeadline(
        entry,
        "headless provider runtime stayed idle",
        entry.auxiliaryIdleTimeoutMs,
      );
    } else {
      entry.state = "starting";
      this.armAttachDeadline(
        entry,
        "provider runtime controller did not attach",
      );
    }
    return publicRuntimeEntry(entry);
  }

  claim(request) {
    const generation = this.requireString(request.generation, "generation");
    const sessionId = this.requireString(request.sessionId, "sessionId");
    if (!this.registeredServers.has(generation)) {
      throw new Error(`Server generation ${generation} is not registered`);
    }
    const entry = this.runtimeForSession(sessionId);
    if (entry) this.assertManagedController(entry, request);
    if (!entry || !this.isRuntimeClaimable(entry)) return null;
    if ((entry.creation || entry.binding) && !entry.workerMetadata)
      throw controlError(
        "ownership-unknown",
        "Managed provider worker is not ready to attach",
      );
    const currentGeneration = entry.attachedServerGeneration;
    if (
      currentGeneration &&
      currentGeneration !== generation &&
      this.registeredServers.has(currentGeneration)
    ) {
      throw new Error(
        `Provider runtime ${entry.runtimeId} is controlled by ${currentGeneration}`,
      );
    }
    this.markViewerDetached(entry);
    entry.auxiliaryOwned = false;
    entry.attachedServerGeneration = generation;
    entry.controllerAttached = false;
    entry.state = "starting";
    entry.detachedAt = undefined;
    this.armAttachDeadline(entry, "claimed provider runtime did not attach");
    return publicRuntimeEntry(entry);
  }

  confirmAttach(request) {
    const runtimeId = this.requireString(request.runtimeId, "runtimeId");
    const generation = this.requireString(request.generation, "generation");
    const entry = this.runtimes.get(runtimeId);
    if (entry) this.assertManagedController(entry, request);
    if (
      !entry ||
      !this.isRuntimeAlive(entry) ||
      entry.attachedServerGeneration !== generation
    ) {
      throw new Error(
        `Provider runtime ${runtimeId} is not claimed by ${generation}`,
      );
    }
    entry.controllerAttached = true;
    if (entry.sessionId) {
      entry.state = "attached";
      this.clearAttachDeadline(entry);
    } else {
      entry.state = "starting";
      this.armAttachDeadline(entry, "provider runtime identity was not bound");
    }
    return publicRuntimeEntry(entry);
  }

  setViewerPresence(request) {
    const runtimeId = this.requireString(request.runtimeId, "runtimeId");
    const generation = this.requireString(request.generation, "generation");
    if (typeof request.hasViewers !== "boolean") {
      throw new Error("Invalid hasViewers");
    }
    const entry = this.runtimes.get(runtimeId);
    if (
      !entry ||
      !this.isRuntimeClaimable(entry) ||
      entry.attachedServerGeneration !== generation
    ) {
      throw new Error(
        `Provider runtime ${runtimeId} is not controlled by ${generation}`,
      );
    }
    if (request.hasViewers) {
      entry.viewerAttached = true;
      entry.unviewedSince = undefined;
    } else {
      entry.viewerAttached = false;
      entry.unviewedSince = new Date().toISOString();
    }
    return publicRuntimeEntry(entry);
  }

  markViewerDetached(entry) {
    if (entry.viewerAttached || !entry.unviewedSince) {
      entry.unviewedSince = new Date().toISOString();
    }
    entry.viewerAttached = false;
  }

  release(request) {
    const runtimeId = this.requireString(request.runtimeId, "runtimeId");
    const generation = this.requireString(request.generation, "generation");
    const entry = this.runtimes.get(runtimeId);
    if (entry) this.assertManagedController(entry, request);
    if (!entry || entry.attachedServerGeneration !== generation) return {};
    if (entry.state === "closing") return {};
    this.markViewerDetached(entry);
    entry.attachedServerGeneration = undefined;
    entry.controllerAttached = false;
    entry.state = "detached";
    entry.detachedAt = new Date().toISOString();
    this.armAttachDeadline(entry, "replacement server did not attach");
    return {};
  }

  retainProcessGroup(request) {
    const generation = this.requireString(request.generation, "generation");
    if (!this.registeredServers.has(generation)) {
      throw new Error(`Server generation ${generation} is not registered`);
    }
    return this.retainOwnedGroup(Number(request.processGroupId));
  }

  retainOwnedGroup(processGroupId, identity) {
    if (isWindows)
      throw new Error("Retaining a process group is unsupported on Windows");
    if (!Number.isInteger(processGroupId) || processGroupId <= 1) {
      throw new Error("Invalid retained process group");
    }
    if (identity && !isOwnedProcessGroupAlive(identity))
      return { processGroupId };
    if (!isProcessGroupAlive(processGroupId)) {
      throw new Error(`Process group ${processGroupId} is not alive`);
    }
    const target = identity ?? captureProcessGroup(processGroupId);
    this.clearOrphanTimer();
    this.retainedProcessGroups.set(processGroupId, target);
    this.refreshDescriptor();
    this.notifyWrapper({
      type: "runtimeTargets",
      runtimeId: `provider-resource-${processGroupId}`,
      processGroupIds: [processGroupId],
      processGroups: [target],
    });
    return { processGroupId };
  }

  detachGeneration(generation) {
    for (const entry of this.runtimes.values()) {
      if (entry.attachedServerGeneration !== generation) continue;
      this.markViewerDetached(entry);
      entry.attachedServerGeneration = undefined;
      entry.controllerAttached = false;
      entry.state = "detached";
      entry.detachedAt = new Date().toISOString();
      this.armAttachDeadline(entry, "server owner disconnected");
    }
  }

  clearAttachDeadline(entry) {
    if (entry.attachTimer) clearTimeout(entry.attachTimer);
    entry.attachTimer = null;
    entry.attachDeadlineReason = null;
  }

  armAttachDeadline(entry, reason, timeoutMs = this.attachTimeoutMs) {
    this.clearAttachDeadline(entry);
    entry.attachDeadlineReason = reason;
    entry.attachTimer = setTimeout(() => {
      void this.terminateRuntime(entry.runtimeId, reason).catch((error) => {
        process.stderr.write(
          `[ProviderRuntimeHost] Failed to reap ${entry.runtimeId}: ${errorMessage(error)}\n`,
        );
      });
    }, timeoutMs);
  }

  refreshDetachedAttachDeadlines() {
    if (this.shuttingDown) return;
    for (const entry of this.runtimes.values()) {
      if (
        entry.state !== "detached" ||
        entry.auxiliaryOwned ||
        !entry.providerSessionId
      ) {
        continue;
      }
      this.armAttachDeadline(
        entry,
        entry.attachDeadlineReason ?? "replacement server did not attach",
      );
    }
  }

  async handleRuntimeExit(runtimeId) {
    try {
      await this.terminateRuntime(runtimeId, "provider worker exited");
    } catch (error) {
      process.stderr.write(
        `[ProviderRuntimeHost] Exit cleanup failed for ${runtimeId}: ${errorMessage(error)}\n`,
      );
    }
  }

  async terminateRuntime(runtimeId, reason) {
    const entry = this.runtimes.get(runtimeId);
    if (!entry) return;
    if (entry.terminationPromise) return await entry.terminationPromise;
    entry.state = "closing";
    this.clearAttachDeadline(entry);
    this.turnLedger.runtimeEnded(entry);
    entry.terminationPromise = (async () => {
      if (entry.child.connected) {
        try {
          entry.child.send({ type: "shutdown", reason });
        } catch {}
      }
      const cooperativeDeadline = Date.now() + COOPERATIVE_STOP_MS;
      while (
        entry.child.exitCode === null &&
        entry.child.signalCode === null &&
        Date.now() < cooperativeDeadline
      ) {
        await delay(25);
      }
      const targets = new Map(entry.providerProcessGroups);
      targets.set(entry.processGroupId, entry.processGroup);
      const results = await Promise.allSettled(
        [...targets.values()].map(this.terminateGroup),
      );
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        throw new Error(
          `${failures.length} provider runtime process group(s) survived cleanup`,
        );
      }
      this.finishRuntimeRemoval(entry, reason);
    })();
    const attempt = entry.terminationPromise;
    try {
      return await attempt;
    } finally {
      if (entry.terminationPromise === attempt) entry.terminationPromise = null;
    }
  }

  finishRuntimeRemoval(entry, reason) {
    this.clearAttachDeadline(entry);
    this.runtimes.delete(entry.runtimeId);
    this.checkIdle();
    if (
      entry.sessionId &&
      this.runtimeIdsBySessionId.get(entry.sessionId) === entry.runtimeId
    ) {
      this.runtimeIdsBySessionId.delete(entry.sessionId);
    }
    removePathIfPresent(entry.socketPath);
    this.refreshDescriptor();
    this.notifyWrapper({
      type: "runtimeExited",
      runtimeId: entry.runtimeId,
      processGroupIds: [
        entry.processGroupId,
        ...entry.providerProcessGroups.keys(),
      ],
      processGroups: [
        entry.processGroup,
        ...entry.providerProcessGroups.values(),
      ],
      reason,
    });
  }

  async shutdown(reason = "wrapper shutdown") {
    if (this.shuttingDown) return await this.shuttingDown;
    this.clearOrphanTimer();
    clearImmediate(this.idleExit);
    this.shuttingDown = (async () => {
      const recentRuntimeCandidates = [...this.runtimes.values()]
        .filter((entry) => {
          if (entry.creation) return false;
          try {
            return entry.providerSessionId && this.isRuntimeClaimable(entry);
          } catch {
            return false;
          } // Cleanup below retains each failed identity.
        })
        .map((entry) => ({
          target: {
            harness: entry.harness,
            providerSessionId: entry.providerSessionId,
            ...(entry.yaSessionId ? { yaSessionId: entry.yaSessionId } : {}),
          },
          launch: entry.launchRecipe,
        }));
      this.turnLedger.shutdown("interrupted");
      const appResults = await Promise.allSettled([
        this.projectServices.close(),
      ]);
      for (const socket of this.registeredServers.values()) socket.destroy();
      this.registeredServers.clear();
      const results = await Promise.allSettled(
        [...this.runtimes.keys()].map((runtimeId) =>
          this.terminateRuntime(runtimeId, reason),
        ),
      );
      const failures = results.filter((result) => result.status === "rejected");
      failures.push(
        ...appResults.filter((result) => result.status === "rejected"),
      );
      const retainedResults = await Promise.allSettled(
        [...this.retainedProcessGroups.values()].map(async (target) => {
          await this.terminateGroup(target);
          this.retainedProcessGroups.delete(target.processGroupId);
        }),
      );
      this.refreshDescriptor();
      failures.push(
        ...retainedResults.filter((result) => result.status === "rejected"),
      );
      for (const socket of this.connections) socket.destroy();
      this.connections.clear();
      if (this.server) {
        await new Promise((resolve) => this.server.close(() => resolve()));
        this.server = null;
      }
      removePathIfPresent(this.controlSocketPath);
      // Closing the helper also ends any launch still being contained.
      failures.push(
        ...(await Promise.allSettled([this.workerJobs?.close()])).filter(
          (result) => result.status === "rejected",
        ),
      );
      if (failures.length === 0) {
        try {
          this.publishRecentRuntimes(recentRuntimeCandidates);
        } catch (error) {
          process.stderr.write(
            `[ProviderRuntimeHost] Could not preserve recent runtime recipes: ${errorMessage(error)}\n`,
          );
        }
      }
      this.notifyWrapper({
        type: "shutdownComplete",
        ok: failures.length === 0,
        failures: failures.map((failure) => errorMessage(failure.reason)),
      });
      if (failures.length > 0) {
        throw new Error(
          `${failures.length} provider runtime(s) survived shutdown`,
        );
      }
    })();
    return await this.shuttingDown;
  }
}

async function main() {
  for (const stream of [process.stdout, process.stderr]) {
    stream?.on("error", (error) => {
      if (error?.code === "EPIPE" || error?.code === "EBADF") return;
      throw error;
    });
  }
  const headless = process.argv.includes("--headless");
  const rolling = process.argv.includes("--rolling");
  if (rolling && process.platform !== "linux")
    throw new Error("--rolling is supported only on Linux");
  if (rolling && (!headless || typeof process.send === "function"))
    throw new Error("--rolling requires --headless without wrapper IPC");
  const unexpectedArguments = process.argv
    .slice(2)
    .filter(
      (argument) =>
        argument !== "--rolling" &&
        argument !== "--headless" &&
        argument !== "--help",
    );
  if (unexpectedArguments.length > 0) {
    throw new Error(`Unknown option: ${unexpectedArguments[0]}`);
  }
  if (process.argv.includes("--help")) {
    process.stdout.write(
      "Usage: node scripts/provider-runtime-host.mjs --headless [--rolling]\n\n" +
        "Start the Linux, macOS or Windows Node source provider host in the foreground.\n" +
        "The stable local descriptor and private capability token are created automatically.\n",
    );
    return;
  }
  if (!headless && typeof process.send !== "function") {
    throw new Error("Use --headless when starting the provider host directly");
  }
  const capability = providerHostCapability();
  if (!capability.supported) throw new Error(capability.reason);
  const stablePaths = resolveProviderHostPaths();
  if (!stablePaths) {
    throw new Error(
      "The provider runtime host is unavailable on this platform/runtime",
    );
  }
  const runtimeDir =
    process.env.YEP_PROVIDER_RUNTIME_DIR ?? stablePaths.runtimeDir;
  const paths = {
    runtimeDir,
    controlSocketPath: isWindows
      ? resolveProviderHostPaths({
          ...process.env,
          YEP_PROVIDER_HOST_RUNTIME_DIR: runtimeDir,
        }).controlSocketPath
      : (process.env.YEP_PROVIDER_RUNTIME_SOCKET ??
        join(runtimeDir, basename(stablePaths.controlSocketPath))),
    descriptorPath:
      process.env.YEP_PROVIDER_RUNTIME_DESCRIPTOR ??
      join(runtimeDir, basename(stablePaths.descriptorPath)),
    tokenPath:
      process.env.YEP_PROVIDER_RUNTIME_TOKEN_FILE ??
      join(runtimeDir, basename(stablePaths.tokenPath)),
    lockPath:
      process.env.YEP_PROVIDER_RUNTIME_LOCK ??
      join(runtimeDir, basename(stablePaths.lockPath)),
    recoveryLockPath:
      process.env.YEP_PROVIDER_RUNTIME_RECOVERY_LOCK ??
      join(runtimeDir, basename(stablePaths.recoveryLockPath)),
    receiptPath:
      process.env.YEP_PROVIDER_RUNTIME_RECEIPTS ??
      join(runtimeDir, basename(stablePaths.receiptPath)),
    recentRuntimePath:
      process.env.YEP_PROVIDER_RUNTIME_RECENT_RUNTIMES ??
      join(runtimeDir, basename(stablePaths.recentRuntimePath)),
  };
  assertProviderSocketPath(paths.controlSocketPath);
  ensurePrivateProviderHostDirectory(paths.runtimeDir);
  const workerPath = resolveProviderRuntimeWorkerPath();
  const identities = createProviderHostSourceIdentity({
    projectRoot: rootDir,
    launcherPath: devEntrypoint,
    hostPath: fileURLToPath(import.meta.url),
    workerPath,
  });
  let discovery = await discoverProviderHost(paths, {
    expectedIdentity: identities,
  });
  if (discovery.state === "available") {
    throw new Error("A provider host is already starting or running");
  }
  if (!rolling && discovery.state === "unresponsive") {
    const recovery = await recoverProviderHost(paths, discovery.descriptor);
    process.stderr.write(
      `[ProviderRuntimeHost] ${recovery.outcome}: replaced ${recovery.descriptorId}; interrupted submissions=${recovery.interruptedSubmissionIds.length}\n`,
    );
    discovery = await discoverProviderHost(paths, {
      expectedIdentity: identities,
    });
  }
  if (discovery.state !== "absent") {
    throw new Error(
      `Provider host startup stopped at ${discovery.state}${discovery.error ? `: ${discovery.error}` : ""}`,
    );
  }
  const owner = captureProcessIdentity();
  const releaseHostLock = acquireProviderHostLock(paths, owner);
  const descriptorId = randomUUID();
  const startedAt = new Date().toISOString();
  const cleanupStableState = () => {
    removeProviderHostArtifacts(paths);
    releaseHostLock();
  };
  let token;
  let initialTurnReceipts;
  let initialRecentRuntimes = [];
  try {
    if (runtimeDir === stablePaths.runtimeDir) {
      await finishLegacyProviderHostMigration(stablePaths.legacyPaths);
    }
    token = createProviderHostToken(paths.tokenPath);
    initialTurnReceipts = readProviderHostReceipts(paths);
    try {
      initialRecentRuntimes = consumeProviderHostRecentRuntimes(paths);
    } catch (error) {
      process.stderr.write(
        `[ProviderRuntimeHost] Discarded recent runtime recovery state: ${errorMessage(error)}\n`,
      );
    }
  } catch (error) {
    cleanupStableState();
    throw error;
  }
  const host = new ProviderRuntimeHost({
    runtimeDir: paths.runtimeDir,
    controlSocketPath: paths.controlSocketPath,
    rolling,
    onIdleExit: (reason) => shutdown(reason),
    onOwnershipLost: (reason) => shutdown(reason, 1),
    descriptorId,
    token,
    workerPath,
    initialTurnReceipts,
    initialRecentRuntimes,
    publishTurnReceipts(receipts) {
      writeProviderHostReceipts(paths, receipts);
    },
    publishRecentRuntimes(candidates) {
      writeProviderHostRecentRuntimes(paths, candidates);
    },
    publishDescriptor({ processGroups }) {
      writeProviderHostDescriptor(paths, {
        descriptorId,
        hostProtocolVersion: HOST_PROTOCOL_VERSION,
        features: [
          CREATION_OWNER_FEATURE,
          CODEX_CREATION_FEATURE,
          OPENCODE_CREATION_FEATURE,
          PI_CREATION_FEATURE,
          ADAPTERS_CREATION_FEATURE,
          SANDBOX_CREATION_FEATURE,
          BOOT_INSTRUCTIONS_FEATURE,
          BOUND_RUNTIME_FEATURE,
          ADMISSION_TIER_FEATURE,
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
        controlSocketPath: paths.controlSocketPath,
        tokenFilePath: paths.tokenPath,
        owner,
        startedAt,
        ...identities,
        processGroups,
      });
    },
    notifyWrapper(message) {
      if (typeof process.send === "function" && process.connected) {
        process.send(message);
      }
    },
  });
  let shutdownPromise;
  const shutdown = (reason, exitCode = 0) => {
    shutdownPromise ??= host
      .shutdown(reason)
      .then(() => {
        if (rolling && isRollingSlot(basename(runtimeDir)))
          removeRollingSlot(runtimeDir);
        else cleanupStableState();
        process.exit(exitCode);
      })
      .catch((error) => {
        process.stderr.write(`[ProviderRuntimeHost] ${errorMessage(error)}\n`);
        process.exit(1);
      });
    void shutdownPromise;
  };
  process.on("message", (message) => {
    if (message?.type === "shutdown") shutdown(message.reason);
  });
  if (!headless && typeof process.send === "function") {
    host.watchWrapper(process, shutdown);
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("terminal SIGHUP"));
  try {
    await host.start();
  } catch (error) {
    cleanupStableState();
    throw error;
  }
  const mode = headless ? "headless" : "wrapper";
  process.stdout.write(
    `[ProviderRuntimeHost] ${mode} host listening at ${basename(paths.controlSocketPath)}\n`,
  );
}

function isDirectInvocation() {
  const self = fileURLToPath(import.meta.url);
  if (!isWindows) return self === process.argv[1];
  // The shell's spelling can differ in drive-letter or directory case.
  return (
    process.argv[1] !== undefined &&
    resolve(process.argv[1]).toLowerCase() === self.toLowerCase()
  );
}

if (isDirectInvocation()) {
  main().catch((error) => {
    process.stderr.write(`[ProviderRuntimeHost] ${errorMessage(error)}\n`);
    process.exit(1);
  });
}
