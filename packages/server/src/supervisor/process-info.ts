import { isAbsolute } from "node:path";
import {
  decodeProjectId,
  type ProjectDisplayNameResolver,
} from "../projects/paths.js";
import type { AgentActivity, ProcessInfo, ProcessState } from "./types.js";

/** The live values of one process that its public description repeats. */
export interface DescribedProcess
  extends Pick<
    ProcessInfo,
    | "id"
    | "sessionId"
    | "projectId"
    | "projectPath"
    | "queueDepth"
    | "provider"
    | "requestedModel"
    | "gatewayServiceId"
    | "serviceTier"
    | "thinking"
    | "effort"
    | "pid"
    | "recapMode"
    | "recapAfterSeconds"
    | "promptSuggestionMode"
    | "helperSideModel"
    | "sandboxEnforcement"
  > {
  readonly state: ProcessState;
  readonly startedAt: Date;
  readonly resolvedModel: string | undefined;
  isRetainingProviderWork(): boolean;
  getLivenessSnapshot(): ProcessInfo["liveness"];
  getProviderRuntimeStatus(): ProcessInfo["providerRuntimeStatus"];
}

function describeActivity(process: DescribedProcess): AgentActivity {
  const { state } = process;
  // Idle but with provider-retained background work counts as active.
  if (state.type === "idle" && process.isRetainingProviderWork())
    return "in-turn";
  return state.type;
}

/** A worktree session runs in a folder other than its project's. */
function listedProjectPath(process: DescribedProcess): string {
  const listed = decodeProjectId(process.projectId);
  return isAbsolute(listed) ? listed : process.projectPath;
}

/** The status record clients list for one live process. */
export function describeProcess(
  process: DescribedProcess,
  details: Pick<ProcessInfo, "steering"> & {
    projectDisplayName: ProjectDisplayNameResolver;
  },
): ProcessInfo {
  const activity = describeActivity(process);
  const info: ProcessInfo = {
    steering: details.steering,
    id: process.id,
    sessionId: process.sessionId,
    projectId: process.projectId,
    projectPath: process.projectPath,
    projectName: details.projectDisplayName(listedProjectPath(process)),
    sessionTitle: null, // Will be populated by Supervisor with session data
    state: activity,
    startedAt: process.startedAt.toISOString(),
    queueDepth: process.queueDepth,
    provider: process.provider,
    model: process.resolvedModel,
    // The requested YA launch alias (e.g. "opus"), distinct from the reported
    // model above. Keys per-model settings; the route enrichment fills the
    // persisted/helper fallback when this is absent (non-YA-started sessions).
    requestedModel: process.requestedModel,
    ...(process.gatewayServiceId
      ? { gatewayServiceId: process.gatewayServiceId }
      : {}),
    serviceTier: process.serviceTier,
    thinking: process.thinking,
    effort: process.effort,
    pid: process.pid,
    liveness: process.getLivenessSnapshot(),
    providerRuntimeStatus: process.getProviderRuntimeStatus(),
    recapMode: process.recapMode,
    recapAfterSeconds: process.recapAfterSeconds,
    promptSuggestionMode: process.promptSuggestionMode,
    helperSideModel: process.helperSideModel,
    sandboxEnforcement: process.sandboxEnforcement,
  };

  // Add idleSince if idle
  if (process.state.type === "idle") {
    info.idleSince = process.state.since.toISOString();
  }

  return info;
}
