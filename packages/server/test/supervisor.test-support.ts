import { ok } from "node:assert/strict";
import { vi } from "vitest";
import type {
  EffectiveSessionLaunchSettings,
  EffectiveSessionLaunchSettingsValue,
  SessionMetadataService,
} from "../src/metadata/index.js";
import type { AgentProvider } from "../src/sdk/providers/types.js";
import type { QueueFullResponse } from "../src/supervisor/session-launch-contract.js";
import type { Process } from "../src/supervisor/Process.js";
import type { QueuedResponse } from "../src/supervisor/WorkerQueue.js";

export function assertStartedProcess(
  result: Process | QueuedResponse | QueueFullResponse,
): asserts result is Process {
  ok("id" in result, "Expected an immediately started process");
}

export function createLaunchSettingsMetadata(
  initial?: EffectiveSessionLaunchSettings,
  legacyRequestedModel?: string,
) {
  let current = initial;
  const writes = {
    setProvider: vi.fn<SessionMetadataService["setProvider"]>(
      async () => undefined,
    ),
    updateMetadata: vi.fn<SessionMetadataService["updateMetadata"]>(
      async () => undefined,
    ),
    setSessionSandbox: vi.fn<SessionMetadataService["setSessionSandbox"]>(
      async () => undefined,
    ),
    flushPendingWrites: vi.fn<SessionMetadataService["flushPendingWrites"]>(
      async () => undefined,
    ),
    recordSyntheticDone: vi.fn<SessionMetadataService["recordSyntheticDone"]>(
      async () => undefined,
    ),
    addLocalCommandMessage: vi.fn<
      SessionMetadataService["addLocalCommandMessage"]
    >(async () => undefined),
  };
  const service = {
    getMetadata: () => undefined,
    getGoalCommand: () => undefined,
    getEffectiveLaunchSettings: () => current,
    getRequestedModel: () =>
      current ? (current.requestedModel ?? undefined) : legacyRequestedModel,
    recordEffectiveLaunchSettings: async (
      _sessionId: string,
      value: EffectiveSessionLaunchSettingsValue,
    ) => {
      const unchanged =
        current?.permissionMode === value.permissionMode &&
        current.requestedModel === value.requestedModel &&
        current.serviceTier === value.serviceTier &&
        JSON.stringify(current.thinking) === JSON.stringify(value.thinking) &&
        current.effort === value.effort;
      if (!unchanged) {
        current = {
          schemaVersion: 1,
          revision: (current?.revision ?? 0) + 1,
          ...value,
        };
      }
      return current as EffectiveSessionLaunchSettings;
    },
    ...writes,
  } as unknown as SessionMetadataService;
  return { service, current: () => current, writes };
}

export function testProvider(
  startSession: AgentProvider["startSession"],
  traits?: Pick<AgentProvider, "initializesOnFirstMessage">,
): AgentProvider {
  return {
    ...traits,
    name: "claude",
    displayName: "Claude",
    supportsPermissionMode: true,
    supportsThinkingToggle: true,
    supportsSlashCommands: true,
    supportsSteering: false,
    isInstalled: async () => true,
    isAuthenticated: async () => true,
    getAuthStatus: async () => ({
      installed: true,
      authenticated: true,
      enabled: true,
    }),
    getAvailableModels: async () => [],
    startSession,
  };
}
