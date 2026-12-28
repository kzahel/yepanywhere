import "../../startupEnv.js";
import type { PermissionMode } from "@yep-anywhere/shared";
import { nativeSessionFamily } from "@yep-anywhere/shared";
import { ensureDetachedProjectDirectory } from "../../projects/paths.js";
import { prepareSessionSandbox } from "../../session-sandbox.js";
import { getModuleEnv } from "../../yaModuleEnv.js";
import {
  BOUND_RUNTIME_FEATURE,
  parseBoundRuntimeIdentity,
  sameBoundRuntimeIdentity,
} from "./bound-runtime-identity.mjs";
import {
  copyAgentctlBashEnvInto,
  createAgentctlSessionEnvBridge,
  pickStaticAgentEnvironment,
} from "./agentctl-session-env.js";
import { ClaudeGatewayProvider } from "./claude-gateway.js";
import { getRawProvider, type ProviderRuntimeSnapshot } from "./index.js";
import { applyProviderRuntimeSnapshot } from "./provider-runtime-snapshot.js";
import { ProviderRuntimeSocketAdapter } from "./provider-runtime-socket-adapter.js";
import {
  ProviderSessionOwner,
  providerSessionErrorMessage,
} from "./provider-session-owner.js";
import type { ProviderName, StartSessionOptions } from "./types.js";
import { withInstructionRestoration } from "./instruction-restoration.js";
import { providerInstallationCoordinator } from "../../services/ProviderInstallationCoordinator.js";
import {
  enterStartupPhase,
  StartupPhaseTracker,
  trackStartupPhases,
} from "./startup-phase.js";

/** Well inside the runtime host's 30-second ready deadline. */
const SLOW_STARTUP_MS = 10_000;

interface WorkerLaunchRequest {
  creation?: unknown;
  binding?: unknown;
  providerName: ProviderName;
  options: StartSessionOptions & {
    browserDebugEnvironment?: Record<string, string>;
  };
  runtimeConfig: ProviderRuntimeSnapshot;
}

async function readLaunchRequest(): Promise<WorkerLaunchRequest> {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const parsed = JSON.parse(input) as WorkerLaunchRequest;
  if (!parsed || typeof parsed.providerName !== "string") {
    throw new Error("Provider worker received an invalid launch request");
  }
  return parsed;
}

async function main(): Promise<void> {
  const workerEnv = getModuleEnv("provider-worker");
  const socketPath = workerEnv.SOCKET;
  const token = workerEnv.TOKEN;
  const runtimeId = workerEnv.RUNTIME_ID;
  if (!socketPath || !token || !runtimeId) {
    throw new Error("Provider worker environment is incomplete");
  }

  const startup = new StartupPhaseTracker(
    (line) => process.stderr.write(`[ProviderRuntimeWorker] ${line}\n`),
    SLOW_STARTUP_MS,
  );
  trackStartupPhases(startup);
  // A stop during startup has no session to abort, so nothing else would
  // release what the unfinished launch had acquired.
  process.once("exit", () =>
    providerInstallationCoordinator.releaseHeldRecordsAtExit(),
  );

  let adapter: ProviderRuntimeSocketAdapter | null = null;
  let owner: ProviderSessionOwner;
  let terminalShutdownPromise: Promise<void> | null = null;
  let exitCode = 0;
  const terminalShutdown = (reason: string, requestedExitCode = 0) => {
    exitCode = Math.max(exitCode, requestedExitCode);
    if (terminalShutdownPromise !== null) return terminalShutdownPromise;
    startup.stopped(reason);
    terminalShutdownPromise = (async () => {
      await owner.shutdown(reason).catch(() => {
        exitCode = 1;
      });
      await adapter?.close().catch(() => {
        exitCode = 1;
      });
      process.exit(exitCode);
    })();
    return terminalShutdownPromise;
  };
  owner = new ProviderSessionOwner({
    runtimeId,
    emitSupervisor: (message) => {
      if (typeof process.send === "function" && process.connected) {
        process.send(message);
      }
    },
    onTerminal: terminalShutdown,
  });
  adapter = new ProviderRuntimeSocketAdapter(socketPath, token, owner);

  process.on("message", (message: unknown) => {
    owner.handleSupervisorMessage(message);
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "shutdown"
    ) {
      void terminalShutdown(
        "reason" in message ? String(message.reason) : "runtime host shutdown",
      );
    }
  });
  process.on("disconnect", () => {
    void terminalShutdown("runtime host IPC closed");
  });
  process.on("SIGINT", () => {
    void terminalShutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void terminalShutdown("SIGTERM");
  });

  try {
    // Sent before reading launch input or preparing any provider resources.
    // Managed creation support is advertised only after its owner is qualified.
    if (typeof process.send === "function" && process.connected) {
      process.send({
        type: "launchHello",
        protocolVersion: 1,
        features: [
          "session-creation-owner-v1",
          "session-creation-codex-v1",
          "session-creation-opencode-v1",
          "session-creation-pi-v1",
          "session-creation-adapters-v1",
          "session-creation-sandbox-v1",
          "session-boot-instructions-v1",
          BOUND_RUNTIME_FEATURE,
        ],
      });
    }
    enterStartupPhase("read launch request");
    const request = await readLaunchRequest();
    if (request.creation !== undefined)
      owner.setCreationIdentity(request.creation);
    if (request.binding !== undefined) owner.setBoundIdentity(request.binding);
    const binding =
      request.binding === undefined
        ? undefined
        : parseBoundRuntimeIdentity(request.binding);
    if (
      binding &&
      (nativeSessionFamily(request.providerName) !== binding.native.family ||
        request.options.resumeSessionId !== binding.native.id ||
        !sameBoundRuntimeIdentity(binding, {
          version: 1,
          sessionId: request.options.publicSessionId,
          native: request.options.nativeResumeSource?.native,
        }))
    )
      throw new Error("Native binding does not match provider continuation");
    const creation = owner.creationEvidence()?.identity;
    if (
      creation &&
      (nativeSessionFamily(request.providerName) !==
        creation.nativeNamespace.family ||
        request.options.newSessionId !== creation.nativeSessionId ||
        request.options.resumeSessionId !== undefined ||
        (request.options.initialMessage !== undefined &&
          request.options.initialMessage.uuid !== creation.initialInputId))
    )
      throw new Error("Creation identity does not match provider launch");
    owner.setIssuedPeerGrantId(request.options.agentApi?.peerGrantId);
    const {
      browserDebugEnvironment: initialBrowserDebugEnvironment,
      ...providerOptions
    } = request.options;
    const metadata = await owner.start(async (hooks) => {
      enterStartupPhase("apply runtime settings");
      await applyProviderRuntimeSnapshot(request.runtimeConfig);
      const provider = getRawProvider(request.providerName);
      if (!provider)
        throw new Error(`Unknown provider ${request.providerName}`);
      const sandboxOptions = providerOptions.sessionSandboxOptions;
      if (sandboxOptions && sandboxOptions.provider !== request.providerName) {
        throw new Error(
          "Provider worker sandbox request has the wrong provider",
        );
      }
      enterStartupPhase("prepare project and native namespace");
      await ensureDetachedProjectDirectory(providerOptions.cwd);
      const sessionSandbox = sandboxOptions
        ? await prepareSessionSandbox(sandboxOptions)
        : undefined;
      if (creation) {
        const namespace = await provider.getNewSessionNamespace?.(
          providerOptions.cwd,
          sessionSandbox,
          { routed: Boolean(providerOptions.routerLaunch) },
        );
        if (
          !namespace ||
          namespace.family !== creation.nativeNamespace.family ||
          namespace.storageScope !== creation.nativeNamespace.storageScope
        )
          throw new Error(
            "Creation native namespace does not match this worker",
          );
      }
      if (request.providerName === "claude-gateway") {
        await (provider as ClaudeGatewayProvider).validateNativeResumeSource({
          ...providerOptions,
          sessionSandbox,
        });
        await provider.getAvailableModels();
        await ClaudeGatewayProvider.retainOwnedGatewayProcessGroups(
          (processGroupId) => {
            // A worker with no live channel still gives the child up: the
            // gateway is a shared service that has to outlive this session
            // either way, and killing it on this worker's exit is worse than
            // the runtime host not knowing about it.
            if (typeof process.send === "function" && process.connected) {
              process.send({ type: "retainedProcessGroup", processGroupId });
            }
          },
        );
      }

      const agentctlSessionEnvBridge = createAgentctlSessionEnvBridge(
        creation?.sessionId ??
          binding?.sessionId ??
          providerOptions.resumeSessionId,
        (sessionId) => hooks.getBrowserDebugEnvironment(sessionId),
      );
      copyAgentctlBashEnvInto(process.env, agentctlSessionEnvBridge, {
        sessionId:
          creation?.sessionId ??
          binding?.sessionId ??
          providerOptions.resumeSessionId,
      });
      try {
        enterStartupPhase("start provider session");
        const session = await provider.startSession({
          ...providerOptions,
          ...(creation ? { publicSessionId: creation.sessionId } : {}),
          getSessionChildEnv: (sessionId) =>
            hooks.getBrowserDebugEnvironment(sessionId),
          sessionSandbox,
          sessionSandboxOptions: undefined,
          onNativeInputConsumed: creation
            ? hooks.onNativeInputConsumed
            : undefined,
          onToolApproval: hooks.onToolApproval,
          onAgentApiRead: hooks.onAgentApiRead,
          onAgentApiHttp: hooks.onAgentApiHttp,
          nativeOwnerHost: hooks.nativeOwnerHost,
          markOutputDelivery: hooks.markOutputDelivery,
          onProviderSpawned: hooks.onProviderSpawned,
          // The backend observes the store's summaries index and tells this
          // worker; on every attach it tells once more, for changes made
          // while no backend was attached.
          observeAntigravitySummaries: (_scope, listener) =>
            hooks.observeNativeStore(listener),
          shouldEmitLiveDeltas: hooks.shouldEmitLiveDeltas,
          onPermissionModeApplied: (mode: PermissionMode) =>
            hooks.onPermissionModeApplied(mode),
          onProviderRetentionChange: hooks.onProviderRetentionChange,
        });
        return {
          session: withInstructionRestoration(session, {
            ...providerOptions,
            sessionSandbox,
          }),
          agentctlSessionEnvBridge,
          sandbox: sessionSandbox
            ? {
                enforcement: sessionSandbox.enforcement,
                stateKey: sessionSandbox.stateKey,
                projectPath: sessionSandbox.projectPath,
              }
            : undefined,
        };
      } catch (error) {
        agentctlSessionEnvBridge.cleanup();
        throw error;
      }
    }, pickStaticAgentEnvironment(initialBrowserDebugEnvironment));
    enterStartupPhase("open runtime socket");
    await adapter.listen();
    owner.begin();
    startup.ready();
    if (typeof process.send === "function" && process.connected) {
      process.send({
        type: "ready",
        providerPid: owner.providerPid(),
        metadata,
      });
    }
  } catch (error) {
    startup.stopped("startup error");
    if (typeof process.send === "function" && process.connected) {
      process.send({
        type: "startupError",
        error: providerSessionErrorMessage(error),
      });
    }
    await owner.shutdown("provider worker startup failed").catch(() => {});
    await adapter.close().catch(() => {});
    throw error;
  }
}

void main().catch((error) => {
  process.stderr.write(
    `[ProviderRuntimeWorker] ${providerSessionErrorMessage(error)}\n`,
  );
  process.exit(1);
});
