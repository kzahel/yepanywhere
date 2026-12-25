import { RETIRED_COMPUTER_CONTROL_ERROR } from "../machine-control/legacy-retirement.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import {
  getSessionSandboxSettingsError,
  type PrepareSessionSandboxOptions,
} from "../session-sandbox.js";
import type { Process } from "./Process.js";
import type { ModelSettings } from "./model-settings.js";
import { sessionLaunchPlace } from "./session-launch-folder.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { ProviderName, UrlProjectId } from "@yep-anywhere/shared";

/** Reads the records that settle where and how confined a session runs. */
export type SessionSandboxHost = Pick<
  SupervisorOptions,
  "getLimitedUserInstructions" | "sandboxStateRoot" | "sessionMetadataService"
>;

/** Sandbox request for a new or resumed provider process. */
export function newSessionSandboxOptions(
  host: SessionSandboxHost,
  provider: ProviderName,
  projectPath: string,
  modelSettings: ModelSettings | undefined,
  resumeSessionId: string | undefined,
): PrepareSessionSandboxOptions {
  const username =
    (resumeSessionId
      ? host.sessionMetadataService?.getMetadata(resumeSessionId)?.createdByUser
      : undefined) ?? modelSettings?.instructionUsername;
  return {
    instructions: username
      ? host.getLimitedUserInstructions?.(username)
      : undefined,
    level: modelSettings?.sandboxLevel,
    networkFirewall: modelSettings?.sandboxNetworkFirewall,
    provider,
    projectPath,
    stateKey: modelSettings?.sandboxStateKey,
    resumeSessionId,
    stateRoot: host.sandboxStateRoot,
  };
}

/**
 * A persisted project-write sandbox binds every later launch, including
 * wake, deferred messages and restarts that omit sandbox settings.
 * Only a new session may choose a weaker boundary (topics/session-sandboxing.md).
 * The folder is settled here too: a session filed under another project may
 * still have to run where it started.
 */
export function withSettledLaunch(
  sessionMetadataService: SessionMetadataService | undefined,
  sessionId: string,
  requestedProjectPath: string,
  modelSettings: ModelSettings | undefined,
): {
  projectPath: string;
  /** The project the session is filed under, wherever it runs. */
  projectId: UrlProjectId;
  modelSettings: ModelSettings | undefined;
} {
  const settled = sessionMetadataService?.getMetadata(sessionId);
  assertProviderSupported(settled?.provider, modelSettings?.providerName);
  if (settled?.executor || modelSettings?.executor) {
    throw new Error(
      "SSH executors have been removed; this session cannot run locally",
    );
  }
  const { folder: projectPath, projectId } = sessionLaunchPlace(
    sessionMetadataService,
    sessionId,
    requestedProjectPath,
  );
  if (settled?.sandboxLevel !== "project-write") {
    return { projectPath, projectId, modelSettings };
  }
  const settledFirewall = settled.sandboxNetworkFirewall !== false;
  if (
    modelSettings?.sandboxLevel === "none" ||
    (settledFirewall && modelSettings?.sandboxNetworkFirewall === false)
  ) {
    throw new Error(
      `Session ${sessionId} keeps its settled sandbox; start a new session for a weaker one.`,
    );
  }
  return {
    projectPath,
    projectId,
    modelSettings: {
      ...modelSettings,
      sandboxLevel: "project-write",
      sandboxNetworkFirewall:
        settledFirewall || modelSettings?.sandboxNetworkFirewall === true,
      sandboxStateKey:
        settled.sandboxStateKey ?? modelSettings?.sandboxStateKey,
    },
  };
}

export function assertSessionSandboxSettings(
  modelSettings: ModelSettings | undefined,
): void {
  if (modelSettings?.computerControl)
    throw new Error(RETIRED_COMPUTER_CONTROL_ERROR);
  const error = getSessionSandboxSettingsError(
    modelSettings?.sandboxLevel,
    modelSettings?.recapMode,
  );
  if (error) {
    throw new Error(error);
  }
}

export function assertProcessSandboxMatches(
  process: Process,
  modelSettings: ModelSettings | undefined,
): void {
  const requested = modelSettings?.sandboxLevel ?? "none";
  const effective = process.sandboxEnforcement?.effective ?? "none";
  const stateKeyChanged =
    requested === "project-write" &&
    modelSettings?.sandboxStateKey !== undefined &&
    modelSettings.sandboxStateKey !== process.sandboxStateKey;
  const requestedNetworkFirewall =
    requested === "project-write" &&
    modelSettings?.sandboxNetworkFirewall !== false;
  const effectiveNetworkFirewall =
    effective === "project-write" &&
    process.sandboxEnforcement?.networkFirewall !== false;
  const networkFirewallChanged =
    requestedNetworkFirewall !== effectiveNetworkFirewall;
  if (requested !== effective || stateKeyChanged || networkFirewallChanged) {
    throw new Error(
      "The live process does not match this session's settled sandbox configuration.",
    );
  }
}
