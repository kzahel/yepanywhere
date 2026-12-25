import type { Config } from "./config.js";
import type { SessionMetadataService } from "./metadata/index.js";
import { ClaudeGatewayProvider } from "./sdk/providers/claude-gateway.js";
import { ClaudeOllamaProvider } from "./sdk/providers/claude-ollama.js";
import { syncGatewayServiceExports } from "./sdk/providers/gatewayServiceExport.js";
import { grokACPProvider } from "./sdk/providers/grok-acp.js";
import { gatewayEffortProbeCache } from "./services/GatewayEffortProbe.js";
import type {
  ModelInfoService,
  ServerSettingsService,
} from "./services/index.js";

/** Seed provider transports from saved settings, then warm their catalogs. */
export async function applySavedProviderSettings({
  config,
  serverSettingsService,
  modelInfoService,
  sessionMetadataService,
}: {
  config: Config;
  serverSettingsService: ServerSettingsService;
  modelInfoService: ModelInfoService;
  sessionMetadataService: SessionMetadataService;
}): Promise<void> {
  // Seed Claude transport settings from persisted settings
  gatewayEffortProbeCache.setEnabled(
    serverSettingsService.getSetting("gatewayServiceEffortDetection") ?? true,
  );
  await ClaudeGatewayProvider.configureGatewayServices({
    services: serverSettingsService.getSetting("gatewayServices") ?? [],
    defaultServiceId: serverSettingsService.getSetting(
      "defaultGatewayServiceId",
    ),
    disableAgent: serverSettingsService.getSetting("claudeGatewayDisableAgent"),
    disablePlanMode: serverSettingsService.getSetting(
      "claudeGatewayDisablePlanMode",
    ),
  });
  await syncGatewayServiceExports({
    services: serverSettingsService.getSetting("gatewayServices") ?? [],
    enabled:
      serverSettingsService.getSetting("gatewayServiceExportEnabled") ?? false,
  });
  const savedOllamaUrl = serverSettingsService.getSetting("ollamaUrl");
  const savedOllamaSystemPrompt =
    serverSettingsService.getSetting("ollamaSystemPrompt");
  const savedOllamaUseFullSystemPrompt =
    serverSettingsService.getSetting("ollamaUseFullSystemPrompt") ?? false;
  if (savedOllamaUrl) {
    ClaudeOllamaProvider.setOllamaUrl(savedOllamaUrl);
  }
  ClaudeOllamaProvider.setSystemPrompt(savedOllamaSystemPrompt);
  ClaudeOllamaProvider.setUseFullSystemPrompt(savedOllamaUseFullSystemPrompt);
  grokACPProvider.setAmbientXaiApiKey(config.ambientXaiApiKey);
  grokACPProvider.setUseAmbientXaiApiKey(
    serverSettingsService.getSetting("grokBuildUseXaiApiKey") ?? false,
  );

  // Warm configured model catalogs (non-blocking, best-effort).
  if (ClaudeGatewayProvider.isConfigured()) {
    modelInfoService.warmProvider("claude-gateway").catch(() => {});
  }
  if (
    ClaudeOllamaProvider.isExplicitlyConfigured() ||
    savedOllamaSystemPrompt ||
    savedOllamaUseFullSystemPrompt ||
    sessionMetadataService.hasRecordedProvider("claude-ollama")
  ) {
    modelInfoService.warmProvider("claude-ollama").catch(() => {});
  }
}
