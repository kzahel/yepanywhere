import { getLogger } from "../logging/logger.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { UserMessage } from "../sdk/types.js";
import type { Process } from "./Process.js";
import {
  canApplyThinkingConfigDynamically,
  thinkingConfigsEqual,
} from "./SessionActivationCoordinator.js";
import {
  resolveLaunchCompactPercentOverride,
  resolveNativeCompactTokenLimit,
} from "./compact-threshold.js";
import type { ModelSettings } from "./model-settings.js";

type CompactSettings = Pick<
  ModelSettings,
  | "compactAtContextPercent"
  | "compactAtContextWindow"
  | "forceYaOrchestratedCompaction"
>;

/** The configuration a message asks a live process to run under. */
export interface LiveConfigurationRequest {
  thinking: ModelSettings["thinking"];
  effort: ModelSettings["effort"];
  serviceTier: string | undefined;
  compact: CompactSettings;
  compactTokenLimit: number | undefined;
  launchCompactPercentOverride: number | undefined;
  thinkingChanged: boolean;
  effortChanged: boolean;
  /** A change only a restart can apply. */
  launchScopedChanged: boolean;
  changed: boolean;
}

function requestedCompactSettings(
  process: Process,
  modelSettings: ModelSettings | undefined,
  explicit: boolean,
): CompactSettings {
  const source = explicit ? modelSettings : process;
  return {
    compactAtContextPercent: source?.compactAtContextPercent,
    compactAtContextWindow: source?.compactAtContextWindow,
    forceYaOrchestratedCompaction: source?.forceYaOrchestratedCompaction,
  };
}

/**
 * Resolve what a message asks for against what the process runs now. A steer
 * into the active turn never changes configuration, and anything the sender
 * left out keeps its current value.
 */
export function requestedLiveConfiguration(
  process: Process,
  message: UserMessage,
  requestedSettings: ModelSettings | undefined,
  provider: AgentProvider | null,
): LiveConfigurationRequest {
  const isActiveSteeringMessage =
    message.metadata?.deliveryIntent === "steer" &&
    process.state.type === "in-turn";
  const modelSettings = isActiveSteeringMessage ? undefined : requestedSettings;
  const hasExplicitThinkingSettings =
    modelSettings?.thinking !== undefined ||
    modelSettings?.effort !== undefined;
  const thinking = hasExplicitThinkingSettings
    ? modelSettings?.thinking
    : process.thinking;
  const effort = hasExplicitThinkingSettings
    ? modelSettings?.effort
    : process.effort;
  const serviceTier = modelSettings?.serviceTier ?? process.serviceTier;

  const hasExplicitCompactSettings =
    modelSettings !== undefined &&
    (Object.hasOwn(modelSettings, "compactAtContextPercent") ||
      Object.hasOwn(modelSettings, "compactAtContextWindow") ||
      Object.hasOwn(modelSettings, "forceYaOrchestratedCompaction"));
  const compact = requestedCompactSettings(
    process,
    modelSettings,
    hasExplicitCompactSettings,
  );
  const compactTokenLimit = isActiveSteeringMessage
    ? process.compactAtContextTokenLimit
    : resolveNativeCompactTokenLimit(provider, compact);
  const compactThresholdChanged =
    hasExplicitCompactSettings &&
    process.compactAtContextTokenLimit !== compactTokenLimit;

  const hasExplicitLaunchCompactPercentOverride =
    modelSettings !== undefined &&
    Object.hasOwn(modelSettings, "claudeAutoCompactPercentOverride");
  const launchCompactPercentOverride = hasExplicitLaunchCompactPercentOverride
    ? resolveLaunchCompactPercentOverride(provider, modelSettings)
    : process.launchCompactPercentOverride;
  const launchCompactPercentOverrideChanged =
    process.launchCompactPercentOverride !== launchCompactPercentOverride;

  // Service tier is cost-affecting, so changes require an explicit restart
  // rather than being inferred from a normal prompt.
  const launchScopedChanged =
    process.serviceTier !== serviceTier ||
    compactThresholdChanged ||
    launchCompactPercentOverrideChanged;
  const thinkingChanged = !thinkingConfigsEqual(process.thinking, thinking);
  const effortChanged = process.effort !== effort;
  return {
    thinking,
    effort,
    serviceTier,
    compact,
    compactTokenLimit,
    launchCompactPercentOverride,
    thinkingChanged,
    effortChanged,
    launchScopedChanged,
    changed: launchScopedChanged || thinkingChanged || effortChanged,
  };
}

/** Toggle thinking on a live process whose provider needs no restart for it. */
export async function toggleThinking(
  process: Process,
  thinking: ModelSettings["thinking"],
  effort: ModelSettings["effort"],
): Promise<boolean> {
  // Toggle adaptive/disabled dynamically via deprecated API
  const tokens = thinking?.type === "disabled" ? 0 : 1;
  const changed = await process.setMaxThinkingTokens(
    tokens === 0 ? undefined : tokens,
  );
  if (changed) process.updateThinkingConfig(thinking, effort);
  return changed;
}

/**
 * Apply changed configuration to the running process. False when only a
 * restart can apply it; the process is then untouched.
 */
export async function applyLiveConfiguration(
  process: Process,
  sessionId: string,
  requested: LiveConfigurationRequest,
): Promise<boolean> {
  const { thinkingChanged, effortChanged, launchScopedChanged } = requested;
  const log = getLogger();
  if (
    !launchScopedChanged &&
    thinkingChanged &&
    !effortChanged &&
    canApplyThinkingConfigDynamically(process.thinking, requested.thinking) &&
    process.supportsThinkingModeChange
  ) {
    const changed = await toggleThinking(
      process,
      requested.thinking,
      requested.effort,
    );
    if (!changed) {
      log.warn(
        {
          event: "thinking_mode_change_failed_queue",
          sessionId,
          processId: process.id,
        },
        "Failed to change thinking mode dynamically on queue",
      );
    }
    return true;
  }
  if (
    !launchScopedChanged &&
    !thinkingChanged &&
    effortChanged &&
    process.supportsEffortChange
  ) {
    const changed = await process.setEffort(requested.effort);
    if (!changed) {
      throw new Error("Provider did not apply the effort change");
    }
    return true;
  }
  // Launch-scoped configuration changed or no dynamic support: restart.
  log.info(
    {
      event: "launch_scoped_settings_changed_queue_restart",
      sessionId,
      processId: process.id,
      oldThinking: process.thinking?.type,
      oldEffort: process.effort,
      oldServiceTier: process.serviceTier,
      newThinking: requested.thinking?.type,
      newEffort: requested.effort,
      newServiceTier: requested.serviceTier,
      oldCompactAtContextTokenLimit: process.compactAtContextTokenLimit,
      newCompactAtContextTokenLimit: requested.compactTokenLimit,
      oldLaunchCompactPercentOverride: process.launchCompactPercentOverride,
      newLaunchCompactPercentOverride: requested.launchCompactPercentOverride,
    },
    "Launch-scoped session settings changed on queue, restarting process",
  );
  return false;
}
