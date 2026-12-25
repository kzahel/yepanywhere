import { agentSelfEnabled } from "./agent-self.js";
import { launchAgentEnvironment } from "./agentctl-session-env.js";
import {
  BOUND_RUNTIME_PROTOCOL_VERSION,
  parseBoundRuntimeIdentity,
  type BoundRuntimeIdentity,
} from "./bound-runtime-identity.mjs";
import type { HostedProviderReattachSpec } from "./provider-host-types.js";
import type { StartSessionOptions } from "./types.js";

export function boundRuntimeIdentity(
  options: StartSessionOptions,
): BoundRuntimeIdentity | undefined {
  if (!options.nativeResumeSource) return undefined;
  if (options.creationRuntime)
    throw new Error("A native continuation cannot create a new attempt");
  const binding = parseBoundRuntimeIdentity({
    version: 1,
    sessionId: options.publicSessionId,
    native: options.nativeResumeSource.native,
  });
  if (binding.native.id !== options.resumeSessionId)
    throw new Error("Native continuation id does not match its source");
  return binding;
}

export function runtimeControllerFields(
  options: StartSessionOptions,
): Record<string, unknown> {
  const binding = boundRuntimeIdentity(options);
  return binding
    ? { binding, workerProtocolVersion: BOUND_RUNTIME_PROTOCOL_VERSION }
    : options.creationRuntime
      ? { creation: options.creationRuntime.identity, workerProtocolVersion: 2 }
      : {};
}

export function cloneableOptions(
  options: StartSessionOptions,
): Record<string, unknown> {
  const {
    creationRuntime: _creationRuntime,
    onNativeInputConsumed: _onNativeInputConsumed,
    retainedRuntimeOnly: _retainedRuntimeOnly,
    assertResumeAdmission: _assertResumeAdmission,
    onToolApproval: _onToolApproval,
    onAgentApiRead: _onAgentApiRead,
    onPermissionModeApplied: _onPermissionModeApplied,
    shouldEmitLiveDeltas: _shouldEmitLiveDeltas,
    onProviderRetentionChange: _onProviderRetentionChange,
    observeAntigravitySummaries: _observeAntigravitySummaries,
    hostedNativeOwner: _hostedNativeOwner,
    sessionSandbox: _sessionSandbox,
    instructionReadHistory: _instructionReadHistory,
    getSessionChildEnv: _getSessionChildEnv,
    ...cloneable
  } = options;
  return {
    ...cloneable,
    agentSelf: options.agentSelf ?? agentSelfEnabled(),
    staticAgentEnvironment: launchAgentEnvironment(options),
  };
}

export function reattachSpec(
  options: StartSessionOptions,
): HostedProviderReattachSpec {
  const sandboxLevel = options.sessionSandboxOptions?.level;
  return {
    routerBindingId: options.routerLaunch?.bindingId,
    permissionMode: options.permissionMode,
    model: options.model,
    serviceTier: options.serviceTier,
    thinking: options.thinking,
    effort: options.effort,
    clientName: options.clientName,
    sandboxLevel,
    sandboxNetworkFirewall:
      sandboxLevel === "project-write"
        ? options.sessionSandboxOptions?.networkFirewall !== false
        : undefined,
    sandboxStateKey: options.sessionSandboxOptions?.stateKey,
    ...(options.gatewayRoute
      ? { gatewayServiceId: options.gatewayRoute.serviceId }
      : {}),
  };
}
