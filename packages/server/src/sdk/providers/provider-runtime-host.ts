import { agentApiEligible } from "../../agent-api/eligibility.js";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { getLogger } from "../../logging/logger.js";
import { getModuleEnv, harvestYaModuleEnv } from "../../yaModuleEnv.js";
import { setProviderHostDegraded } from "./provider-host-status.js";
import { nativeSessionFamily } from "@yep-anywhere/shared";
import { HostedAgentSession } from "./hosted-agent-session.js";
import {
  boundRuntimeIdentity,
  cloneableOptions,
  reattachSpec,
  runtimeControllerFields,
} from "./hosted-launch-recipe.js";
import {
  hostedSessionIds,
  rememberRuntime,
} from "./hosted-runtime-sessions.js";
import type {
  AgentSession,
  ProviderName,
  StartSessionOptions,
} from "./types.js";
import { resolveProviderSessionOptions } from "./types.js";
import type {
  HostedProviderReattachSpec,
  HostedProviderRuntimeInfo,
  ProviderHostSessionTurnRequest,
  ProviderRuntimeSnapshot,
} from "./provider-host-types.js";
import {
  parseCreationRuntimeEvidence,
  sameCreationRuntimeIdentity,
} from "./creation-runtime-identity.js";
import {
  assertHostBootSupport,
  PROVIDER_HOST_FEATURE,
  providerHostHasFeature,
} from "./provider-host-features.js";
import {
  BOUND_RUNTIME_PROTOCOL_VERSION,
  sameBoundRuntimeIdentity,
  type BoundRuntimeIdentity,
} from "./bound-runtime-identity.mjs";
import {
  getActiveProviderHostId,
  providerHostForSession,
  getSessionProviderHostId,
  activeProviderHost,
  readHostStatus,
  requestHost,
  listRuntimes,
  broadcastRevocation,
  findSubmission,
  sessionTurnHost,
  type RuntimeHostEnvironment,
} from "./provider-host-pool.js";
import { registerProviderHosts } from "./provider-host-rollover.js";
export { closeProviderRuntimeHostRegistration } from "./provider-host-pool.js";
export type {
  HostedProviderRuntimeInfo,
  ProviderHostSessionTurnRequest,
} from "./provider-host-types.js";

const HOST_PROTOCOL_VERSION = 3;

export interface ProviderHostSessionTurnRecord {
  id?: string | number;
  type:
    | "accepted"
    | "providerEvent"
    | "approvalRequired"
    | "terminal"
    | "error";
  submissionId?: string;
  outcome?: string;
  accepted?: boolean;
  error?: string;
  [key: string]: unknown;
}

let registrationPromise: Promise<boolean> | null = null;

/**
 * Whether a shared provider host is supported for this platform and this
 * server's launch. `providerHostCapability()` in
 * `scripts/provider-process-identity.mjs` owns the platform and runtime rule
 * for the scripts that start and discover the host; this narrows it by how
 * the server itself was launched, because macOS and Windows hosting is
 * verified only for a Node source checkout running this module from
 * TypeScript source.
 */
function supportsProviderHostRuntimeAsLaunched(): boolean {
  return (
    process.platform === "linux" ||
    ((process.platform === "darwin" || process.platform === "win32") &&
      !process.versions.bun &&
      fileURLToPath(import.meta.url)
        .replaceAll("\\", "/")
        .endsWith("/src/sdk/providers/provider-runtime-host.ts"))
  );
}

function getEnvironment(): RuntimeHostEnvironment | null {
  if (!supportsProviderHostRuntimeAsLaunched()) return null;
  const runtimeEnv = getModuleEnv("provider-runtime");
  const socketPath = runtimeEnv.SOCKET?.trim();
  const token = runtimeEnv.TOKEN?.trim();
  const generation = process.env.YEP_SERVER_GENERATION?.trim();
  if (!socketPath || !token || !generation) return null;
  return { socketPath, token, generation };
}

export function isProviderRuntimeHostAvailable(): boolean {
  return !!getActiveProviderHostId();
}

/**
 * The checkout whose `scripts/` start and discover the provider host, or
 * null for a distribution that ships none, such as the npm bundle.
 */
function resolveProviderHostProjectRoot(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, "scripts/provider-runtime-host.mjs"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function importProviderHostScript<T>(
  projectRoot: string,
  script: string,
): Promise<T> {
  return (await import(
    pathToFileURL(join(projectRoot, "scripts", script)).href
  )) as T;
}

function applyProviderHostConnection(connection: {
  paths: {
    runtimeDir: string;
    controlSocketPath: string;
    descriptorPath: string;
    tokenPath: string;
    receiptPath: string;
  };
  discovery: { token?: string; descriptor?: { controlSocketPath?: string } };
}): void {
  const socketPath =
    connection.discovery.descriptor?.controlSocketPath ??
    connection.paths.controlSocketPath;
  process.env.YEP_PROVIDER_RUNTIME_DIR = connection.paths.runtimeDir;
  process.env.YEP_PROVIDER_RUNTIME_SOCKET = socketPath;
  if (connection.discovery.token) {
    process.env.YEP_PROVIDER_RUNTIME_TOKEN = connection.discovery.token;
  }
  process.env.YEP_PROVIDER_RUNTIME_DESCRIPTOR = connection.paths.descriptorPath;
  process.env.YEP_PROVIDER_RUNTIME_TOKEN_FILE = connection.paths.tokenPath;
  process.env.YEP_PROVIDER_RUNTIME_RECEIPTS = connection.paths.receiptPath;
  if (!process.env.YEP_SERVER_GENERATION?.trim()) {
    process.env.YEP_SERVER_GENERATION = `${process.pid}-1`;
  }
  harvestYaModuleEnv();
}

/**
 * When enabled, attach to a live provider host or start one when absent.
 * SSH execution is retired. A failed ensure continues in-process and sets the
 * provider-host degraded notice. A distribution without the host scripts
 * cannot run a host, so it stays in-process without that notice. Whether
 * hosting is enabled is `providerHostEnabled` in those scripts, the rule the
 * dev wrapper also applies when it decides to start a host.
 */
export async function ensureProviderRuntimeHost(
  projectRoot = resolveProviderHostProjectRoot(),
): Promise<boolean> {
  if (!projectRoot) return false;
  const { providerHostEnabled } = await importProviderHostScript<{
    providerHostEnabled: () => boolean;
  }>(projectRoot, "provider-process-identity.mjs");
  if (!providerHostEnabled()) {
    setProviderHostDegraded(false);
    return false;
  }
  if (isProviderRuntimeHostAvailable()) {
    setProviderHostDegraded(false);
    return true;
  }
  if (!supportsProviderHostRuntimeAsLaunched()) return false;
  // Mock servers must not discover or bootstrap an ambient real-provider host.
  // A wrapper may still supply an explicit simulated host for lifecycle tests.
  if (process.env.VITEST || process.env.USE_MOCK_SDK === "true") {
    return await initializeProviderRuntimeHost();
  }
  if (!process.env.YEP_SERVER_GENERATION?.trim()) {
    process.env.YEP_SERVER_GENERATION = `${process.pid}-1`;
  }
  if (await initializeProviderRuntimeHost()) {
    setProviderHostDegraded(false);
    return true;
  }

  try {
    const { attachOrStartProviderHost } = await importProviderHostScript<{
      attachOrStartProviderHost: (options: {
        env?: NodeJS.ProcessEnv;
        projectRoot?: string;
        recoverUnresponsive?: boolean;
      }) => Promise<{
        state: string;
        paths?: {
          runtimeDir: string;
          controlSocketPath: string;
          descriptorPath: string;
          tokenPath: string;
          receiptPath: string;
        };
        discovery?: {
          token?: string;
          descriptor?: { controlSocketPath?: string };
        };
        error?: string;
      }>;
    }>(projectRoot, "attach-or-start-provider-host.mjs");
    const result = await attachOrStartProviderHost({
      env: process.env,
      recoverUnresponsive: false,
      projectRoot,
    });
    if (
      (result.state === "attached" || result.state === "started") &&
      result.paths &&
      result.discovery
    ) {
      applyProviderHostConnection({
        paths: result.paths,
        discovery: result.discovery,
      });
      if (await initializeProviderRuntimeHost()) {
        setProviderHostDegraded(false);
        return true;
      }
    }
    getLogger().error(
      {
        event: "provider_host_ensure_failed",
        state: result.state,
        error: result.error,
      },
      "YA could not attach or start the provider host",
    );
  } catch (error) {
    getLogger().error(
      {
        event: "provider_host_ensure_failed",
        error: error instanceof Error ? error.message : String(error),
      },
      "YA could not attach or start the provider host",
    );
  }
  setProviderHostDegraded(true);
  return false;
}

export function hasHostedProviderRuntime(sessionId: string): boolean {
  for (const knownSessionId of hostedSessionIds.values()) {
    if (knownSessionId === sessionId) return true;
  }
  return false;
}

export async function initializeProviderRuntimeHost(): Promise<boolean> {
  if (isProviderRuntimeHostAvailable()) return true;
  if (registrationPromise !== null) return await registrationPromise;
  const environment = getEnvironment();
  if (!environment) return false;
  registrationPromise = registerProviderHosts(
    environment,
    resolveProviderHostProjectRoot(),
  ).finally(() => {
    registrationPromise = null;
  });
  return await registrationPromise;
}

export async function listHostedProviderRuntimes(
  sessionId?: string,
  hostId?: string,
): Promise<HostedProviderRuntimeInfo[]> {
  const runtimes = await listRuntimes(
    "list",
    hostId ?? (sessionId ? getSessionProviderHostId(sessionId) : undefined),
  );
  for (const runtime of runtimes) rememberRuntime(runtime);
  return runtimes;
}

export async function getProviderHostStatus(): Promise<
  Record<string, unknown>
> {
  return readHostStatus(activeProviderHost());
}

/**
 * The running provider host predates a feature this server requires. The
 * dev wrapper keeps the host alive across backend reloads, so it can run
 * weeks-old code; only a host restart clears this.
 */
export class ProviderHostOutdated extends Error {
  constructor(readonly missingFeatures: readonly string[]) {
    super(
      `The running provider host predates this server (missing ${missingFeatures.join(", ")}); restart the provider host before starting this session`,
    );
    this.name = "ProviderHostOutdated";
  }
}

export async function assertHostedCreationSupport(
  providerName = "claude",
  options: { sandbox?: boolean } = {},
  statusForLaunch = getProviderHostStatus,
): Promise<void> {
  if (!isProviderRuntimeHostAvailable())
    throw new Error("Provider runtime host is unavailable");
  const status = await statusForLaunch();
  const required = [
    PROVIDER_HOST_FEATURE.creationOwner,
    ...(options.sandbox ? [PROVIDER_HOST_FEATURE.sandboxCreation] : []),
    ...(!["claude", "codex", "opencode", "pi"].includes(providerName)
      ? [PROVIDER_HOST_FEATURE.adaptersCreation]
      : []),
    ...(providerName === "codex" ? [PROVIDER_HOST_FEATURE.codexCreation] : []),
    ...(providerName === "opencode"
      ? [PROVIDER_HOST_FEATURE.opencodeCreation]
      : []),
    ...(providerName === "pi" ? [PROVIDER_HOST_FEATURE.piCreation] : []),
  ];
  const missing = required.filter(
    (feature) => !providerHostHasFeature(status, feature),
  );
  if (missing.length) throw new ProviderHostOutdated(missing);
}

export async function revokeHostedAgentApiAccess(
  serverId: string,
): Promise<void> {
  await broadcastRevocation(
    "revokeAgentApi",
    PROVIDER_HOST_FEATURE.agentApiRevocation,
    { serverId },
  );
}

export async function revokeHostedPeerAgentApiAccess(
  serverId: string,
  grantId: string,
): Promise<void> {
  await broadcastRevocation(
    "revokePeerAgentApi",
    PROVIDER_HOST_FEATURE.agentApiPeers,
    { serverId, grantId },
  );
}

export function requestHostedProjectService(
  service: Record<string, unknown>,
  authorize?: () => Promise<void>,
): Promise<unknown> {
  return requestHost(
    "projectService",
    { service },
    { timeoutMs: 185_000, authorize },
  );
}

export async function getProviderHostInventory(): Promise<
  HostedProviderRuntimeInfo[]
> {
  const runtimes = await listRuntimes("inventory");
  return runtimes.map(({ binding: _binding, worker, ...runtime }) => {
    // Native storage scope is a private controller fact. The existing native
    // id remains available for explicit provider-host turn targeting.
    if (!worker) return { ...runtime, worker };
    const { binding: _workerBinding, ...publicWorker } = worker;
    return { ...runtime, worker: publicWorker };
  });
}

export function getProviderHostSessionTurnStatus(
  submissionId: string,
): Promise<Record<string, unknown> | null> {
  return findSubmission(submissionId).then((match) => match?.result ?? null);
}

export function interruptProviderHostSessionTurn(
  submissionId: string,
): Promise<Record<string, unknown>> {
  return findSubmission(submissionId, true).then(
    (match) => match?.result ?? { requested: false, status: null },
  );
}

export async function* streamProviderHostSessionTurn(
  request: ProviderHostSessionTurnRequest,
  signal?: AbortSignal,
): AsyncGenerator<ProviderHostSessionTurnRecord> {
  const environment = await sessionTurnHost(request);
  signal?.throwIfAborted();
  const requestId = randomUUID();
  const socket = createConnection(environment.socketPath);
  socket.setEncoding("utf8");
  const abort = () => socket.destroy(new Error("Session-turn request aborted"));
  signal?.addEventListener("abort", abort, { once: true });
  let buffer = "";
  let terminal = false;
  try {
    socket.write(
      `${JSON.stringify({
        id: requestId,
        token: environment.token,
        generation: environment.generation,
        protocolVersion: HOST_PROTOCOL_VERSION,
        op: "sessionTurn",
        ...request,
        sessionOptions: resolveProviderSessionOptions(request.sessionOptions),
      })}\n`,
    );
    for await (const chunk of socket) {
      buffer += String(chunk);
      if (Buffer.byteLength(buffer) > 64 * 1024 * 1024) {
        throw new Error("Provider host session-turn record is too large");
      }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as ProviderHostSessionTurnRecord;
        if (record.id !== requestId) {
          throw new Error("Provider host session-turn response id mismatch");
        }
        yield record;
        if (record.type === "terminal" || record.type === "error") {
          terminal = true;
          return;
        }
      }
    }
    if (!terminal) {
      throw new Error("Provider host closed before a terminal turn record");
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    socket.destroy();
  }
}

export async function retainProviderRuntimeProcessGroup(
  processGroupId: number,
): Promise<void> {
  await requestHost("retainProcessGroup", { processGroupId });
}

function holdsNativeBinding(
  runtime: HostedProviderRuntimeInfo,
  binding: BoundRuntimeIdentity,
): boolean {
  return (
    runtime.workerProtocolVersion === BOUND_RUNTIME_PROTOCOL_VERSION &&
    runtime.sessionId === binding.sessionId &&
    runtime.providerSessionId === binding.native.id &&
    sameBoundRuntimeIdentity(binding, runtime.binding)
  );
}

function sameSandbox(
  retained: HostedProviderReattachSpec,
  requested: HostedProviderReattachSpec,
): boolean {
  if ((retained.sandboxLevel ?? "none") !== (requested.sandboxLevel ?? "none"))
    return false;
  return (
    requested.sandboxLevel !== "project-write" ||
    retained.sandboxNetworkFirewall === requested.sandboxNetworkFirewall
  );
}

/** The launch's agent API as its host can serve it; throws when it cannot. */
async function hostSupportedAgentApi(
  agentApi: NonNullable<StartSessionOptions["agentApi"]>,
  statusForLaunch: () => Promise<Record<string, unknown>>,
): Promise<NonNullable<StartSessionOptions["agentApi"]>> {
  const status = await statusForLaunch();
  if (!providerHostHasFeature(status, PROVIDER_HOST_FEATURE.agentApiRevocation))
    throw new Error(
      "Restart the provider host before enabling agent API discovery for this launch",
    );
  if (
    agentApi.management &&
    !providerHostHasFeature(status, PROVIDER_HOST_FEATURE.agentApiManagement)
  )
    throw new Error(
      "Restart the provider host before enabling agent API session commands for this launch",
    );
  return providerHostHasFeature(status, PROVIDER_HOST_FEATURE.agentApiPeers)
    ? agentApi
    : { ...agentApi, peerAccess: false, peerGrantId: undefined };
}

export async function startHostedProviderSession(
  providerName: ProviderName,
  options: StartSessionOptions,
  runtimeConfig: ProviderRuntimeSnapshot,
): Promise<AgentSession> {
  if (!isProviderRuntimeHostAvailable()) {
    throw new Error("Provider runtime host is unavailable");
  }
  if (options.nativeResumeSource) {
    options = {
      ...options,
      nativeResumeSource: Object.freeze({
        ...options.nativeResumeSource,
        native: Object.freeze({ ...options.nativeResumeSource.native }),
      }),
    };
  }
  const creation = options.creationRuntime;
  const binding = boundRuntimeIdentity(options);
  const sessionId =
    creation?.identity.sessionId ??
    binding?.sessionId ??
    options.resumeSessionId;
  const statusForLaunch = options.retainedRuntimeOnly
    ? () => readHostStatus(providerHostForSession(sessionId))
    : getProviderHostStatus;
  if (binding) {
    if (nativeSessionFamily(providerName) !== binding.native.family)
      throw new Error("Native binding has the wrong provider family");
    options.assertResumeAdmission?.();
    if (
      !providerHostHasFeature(
        await statusForLaunch(),
        PROVIDER_HOST_FEATURE.nativeBinding,
      )
    )
      throw new Error(
        "Update the provider host before starting a scoped native continuation",
      );
    options.assertResumeAdmission?.();
  }
  if (options.bootInstructions) await assertHostBootSupport(statusForLaunch);
  if (creation) {
    await assertHostedCreationSupport(
      providerName,
      {
        sandbox: options.sessionSandboxOptions?.level === "project-write",
      },
      statusForLaunch,
    );
    await creation.authorize();
  }
  if (options.agentApi && !agentApiEligible(providerName, options))
    options = { ...options, agentApi: undefined, onAgentApiRead: undefined };
  if (options.agentApi) {
    const agentApi = await hostSupportedAgentApi(
      options.agentApi,
      statusForLaunch,
    );
    if (agentApi !== options.agentApi) options = { ...options, agentApi };
  }
  await creation?.authorize();
  options.assertResumeAdmission?.();
  let runtime = options.resumeSessionId
    ? await requestHost<HostedProviderRuntimeInfo | null>("claim", {
        sessionId,
        ...runtimeControllerFields(options),
      })
    : null;
  if (options.retainedRuntimeOnly && !runtime)
    throw new Error(
      "Retained provider owner is unavailable; hosted cold continuation is not qualified",
    );
  if (creation && options.resumeSessionId && !runtime)
    throw new Error(
      "Saved creation owner is unavailable; do not relaunch its initial input",
    );
  if (runtime && binding && !holdsNativeBinding(runtime, binding))
    throw new Error("Retained worker does not match the native binding");
  if (
    runtime &&
    creation &&
    (runtime.workerProtocolVersion !== 2 ||
      runtime.sessionId !== creation.identity.sessionId ||
      !sameCreationRuntimeIdentity(
        creation.identity,
        runtime.creation?.identity,
      ))
  )
    throw new Error("Retained worker does not match saved creation");
  if (runtime && runtime.providerName !== providerName) {
    throw new Error(
      `Retained runtime provider ${runtime.providerName} does not match ${providerName}`,
    );
  }
  const requestedReattach = reattachSpec(options);
  if (
    runtime &&
    runtime.reattach.routerBindingId !== requestedReattach.routerBindingId
  ) {
    throw new Error(
      "Retained runtime router binding does not match this session",
    );
  }
  if (runtime && !sameSandbox(runtime.reattach, requestedReattach)) {
    if (creation || binding || options.retainedRuntimeOnly)
      throw new Error(
        "Retained continuation cannot replace a worker with different sandbox settings",
      );
    await requestHost("terminate", { runtimeId: runtime.runtimeId });
    runtime = null;
  }
  const hydrateHistory = !runtime && Boolean(options.instructionReadHistory);
  if (!runtime) {
    await creation?.authorize();
    options.assertResumeAdmission?.();
    runtime = await requestHost<HostedProviderRuntimeInfo>("launch", {
      providerName,
      projectPath: options.cwd,
      sessionId,
      ...runtimeControllerFields(options),
      options: {
        ...cloneableOptions(options),
        deferInstructionHistory: hydrateHistory,
      },
      runtimeConfig,
      reattach: reattachSpec(options),
    });
  }
  if (binding && !holdsNativeBinding(runtime, binding))
    throw new Error("Provider host did not preserve the native binding");
  options.assertResumeAdmission?.();
  if (creation) {
    if (
      runtime.workerProtocolVersion !== 2 ||
      runtime.sessionId !== creation.identity.sessionId
    )
      throw new Error(
        "Provider host did not preserve saved creation ownership",
      );
    const evidence = parseCreationRuntimeEvidence(runtime.creation);
    if (!sameCreationRuntimeIdentity(creation.identity, evidence.identity))
      throw new Error("Provider host returned another creation attempt");
    creation.observe(evidence);
  }
  rememberRuntime(runtime);
  return await HostedAgentSession.connect(runtime, options, hydrateHistory);
}
