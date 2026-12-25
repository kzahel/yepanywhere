import {
  type CodexCyberAccessProgram,
  type CodexPlanToolMode,
  DEFAULT_SUBAGENT_MAX_DEPTH,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import { machineControlEnabled } from "../routes/machine-control.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { appProviderRuntime } from "./app-provider-runtime.js";
import { ClaudeOllamaProvider } from "./providers/claude-ollama.js";

/** The AppOptions values the provider runtime reads. */
interface ProviderRuntimeSettingsOptions {
  dataDir?: string;
  codexCliPath?: string;
  codexPlanToolMode?: CodexPlanToolMode;
  codexCyberAccessProgram?: CodexCyberAccessProgram;
  serverSettingsService?: ServerSettingsService;
  sessionMetadataService?: SessionMetadataService;
}

/**
 * Points the provider runtime at this server's settings. The callbacks read
 * the current setting at each launch, so a saved change needs no restart.
 */
export function configureProviderRuntimeSettings(
  options: ProviderRuntimeSettingsOptions,
): void {
  const getConfiguredSubagentMaxDepth = () => {
    const configured =
      options.serverSettingsService?.getSetting("subagentMaxDepth");
    return configured === undefined ? DEFAULT_SUBAGENT_MAX_DEPTH : configured;
  };
  appProviderRuntime.configure(options, {
    codexCliPath: options.codexCliPath,
    getClaudeAdditionalModels: () =>
      options.serverSettingsService?.getSetting("claudeAdditionalModels"),
    isClaudeOllamaVisible: () =>
      ClaudeOllamaProvider.isExplicitlyConfigured() ||
      Boolean(
        options.serverSettingsService?.getSetting("ollamaSystemPrompt") ||
          options.serverSettingsService?.getSetting(
            "ollamaUseFullSystemPrompt",
          ),
      ) ||
      options.sessionMetadataService?.hasRecordedProvider("claude-ollama") ===
        true,
    getProviderRuntimeSnapshot: () => ({
      steeringModes: options.serverSettingsService?.getSetting("steeringModes"),
      codexCliPath: options.codexCliPath,
      codexPlanToolMode:
        options.serverSettingsService?.getSetting("codexPlanToolMode") ??
        options.codexPlanToolMode,
      codexCyberAccessProgram:
        options.serverSettingsService?.getSetting("codexCyberAccessProgram") ??
        options.codexCyberAccessProgram,
      codexReasoningSummary: options.serverSettingsService?.getSetting(
        "codexReasoningSummary",
      ),
      mcpAppViews: options.serverSettingsService?.getSetting("mcpAppViews"),
      claudeAdditionalModels: options.serverSettingsService?.getSetting(
        "claudeAdditionalModels",
      ),
      claudeGatewayUrl:
        options.serverSettingsService?.getSetting("claudeGatewayUrl"),
      claudeGatewayStartCommand: options.serverSettingsService?.getSetting(
        "claudeGatewayStartCommand",
      ),
      claudeGatewayDisableAgent: options.serverSettingsService?.getSetting(
        "claudeGatewayDisableAgent",
      ),
      claudeGatewayDisablePlanMode: options.serverSettingsService?.getSetting(
        "claudeGatewayDisablePlanMode",
      ),
      gatewayServices:
        options.serverSettingsService?.getSetting("gatewayServices"),
      defaultGatewayServiceId: options.serverSettingsService?.getSetting(
        "defaultGatewayServiceId",
      ),
      gatewayServiceEffortDetection: options.serverSettingsService?.getSetting(
        "gatewayServiceEffortDetection",
      ),
      subagentMaxDepth: getConfiguredSubagentMaxDepth(),
      ollamaUrl: options.serverSettingsService?.getSetting("ollamaUrl"),
      ollamaSystemPrompt:
        options.serverSettingsService?.getSetting("ollamaSystemPrompt"),
      ollamaUseFullSystemPrompt: options.serverSettingsService?.getSetting(
        "ollamaUseFullSystemPrompt",
      ),
      ambientXaiApiKey: process.env.XAI_API_KEY,
      grokBuildUseXaiApiKey: options.serverSettingsService?.getSetting(
        "grokBuildUseXaiApiKey",
      ),
      machineControlEnabled: machineControlEnabled(options),
    }),
  });
}
