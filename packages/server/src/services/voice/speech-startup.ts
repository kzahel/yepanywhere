import {
  parseSpeechVoiceBackends,
  unionSpeechVoiceBackends,
} from "@yep-anywhere/shared";
import type { Config } from "../../config.js";
import type { ServerSettingsService } from "../ServerSettingsService.js";
import {
  type SpeechRegistryInitOptions,
  SpeechBackendRegistry,
  getRequestedSpeechBackendIds,
  registerSpeechBackends,
} from "./registry.js";
import { SpeechBackendInstallService } from "./speechBackendInstall.js";

/**
 * Resolve the speech backends requested by the environment and saved settings,
 * and follow later settings changes. Registration itself waits for
 * `createSpeechBackendInitializer`.
 */
export async function prepareSpeechBackends(
  config: Config,
  serverSettingsService: ServerSettingsService,
) {
  const persistedSpeechBackends =
    parseSpeechVoiceBackends(
      serverSettingsService.getSetting("speechVoiceBackends"),
    ) ?? [];
  const populatedSpeechBackends = unionSpeechVoiceBackends(
    persistedSpeechBackends,
    config.voiceBackends,
  );
  if (populatedSpeechBackends.join(",") !== persistedSpeechBackends.join(",")) {
    await serverSettingsService.updateSettings({
      speechVoiceBackends: populatedSpeechBackends,
    });
    console.log(
      `[Voice] Copied local backends from YEP_VOICE_BACKENDS into server settings: ${populatedSpeechBackends.join(", ")}`,
    );
  }
  const speechBackendOptions: SpeechRegistryInitOptions = {
    voiceInputEnabled: config.voiceInputEnabled,
    voiceBackends: [...config.voiceBackends, ...populatedSpeechBackends],
    deepgramApiKey: config.deepgramApiKey,
    xaiSttApiKey: config.xaiSttApiKey,
    whisperModel: config.whisperModel,
    whisperDevice:
      serverSettingsService.getSetting("speechWhisperGpu") === undefined
        ? config.whisperDevice
        : serverSettingsService.getSetting("speechWhisperGpu")
          ? "cuda"
          : "cpu",
    whisperComputeType: config.whisperComputeType,
    parakeetModel: config.parakeetModel,
    parakeetDevice: config.parakeetDevice,
    nemoModel: config.nemoModel,
    nemoDevice: config.nemoDevice,
    graniteModel: config.graniteModel,
    graniteDevice: config.graniteDevice,
    qwenModel: config.qwenModel,
    qwenDevice: config.qwenDevice,
  };
  const speechBackendRegistry = new SpeechBackendRegistry();
  const speechBackendInstallService = new SpeechBackendInstallService(
    async (id) => {
      speechBackendRegistry.revalidate(id);
      await speechBackendRegistry.waitForValidation();
    },
  );
  serverSettingsService.onSettingsChanged((next, previous) => {
    speechBackendOptions.whisperDevice =
      next.speechWhisperGpu === undefined
        ? config.whisperDevice
        : next.speechWhisperGpu
          ? "cuda"
          : "cpu";
    if (next.speechVoiceBackends === previous.speechVoiceBackends) return;
    void registerSpeechBackends(speechBackendRegistry, {
      ...speechBackendOptions,
      voiceBackends: [
        ...config.voiceBackends,
        ...unionSpeechVoiceBackends(next.speechVoiceBackends),
      ],
    }).catch((error) => {
      console.error("[Voice] Could not enable speech backends:", error);
    });
  });
  const requestedSpeechBackends =
    getRequestedSpeechBackendIds(speechBackendOptions);
  if (requestedSpeechBackends.length > 0) {
    console.log(
      `[Voice] Server-routed backends requested: ${requestedSpeechBackends.join(", ")}`,
    );
  }

  return {
    speechBackendOptions,
    speechBackendRegistry,
    speechBackendInstallService,
    requestedSpeechBackends,
  };
}

/** Returns the one-shot start of backend registration, for listener readiness. */
export function createSpeechBackendInitializer({
  speechBackendOptions,
  speechBackendRegistry,
  requestedSpeechBackends,
  updateRelayConnection,
}: {
  speechBackendOptions: SpeechRegistryInitOptions;
  speechBackendRegistry: SpeechBackendRegistry;
  requestedSpeechBackends: ReturnType<typeof getRequestedSpeechBackendIds>;
  updateRelayConnection: () => Promise<void>;
}): () => void {
  let speechBackendInitializationStarted = false;
  function startSpeechBackendInitialization(): void {
    if (
      speechBackendInitializationStarted ||
      requestedSpeechBackends.length === 0
    ) {
      return;
    }
    speechBackendInitializationStarted = true;
    console.log(
      `[Voice] Initializing server-routed backends after health is available: ${requestedSpeechBackends.join(", ")}`,
    );
    void registerSpeechBackends(speechBackendRegistry, speechBackendOptions)
      .then(async () => {
        const enabledSpeechBackends = speechBackendRegistry.enabledIds();
        if (enabledSpeechBackends.length > 0) {
          console.log(
            `[Voice] Enabled server-routed backends: ${enabledSpeechBackends.join(", ")}`,
          );
        }
        await updateRelayConnection();
      })
      .catch((error) => {
        const message =
          error instanceof Error ? error.message : String(error ?? "unknown");
        console.error(`[Voice] Backend initialization failed: ${message}`);
      });
  }
  return startSpeechBackendInitialization;
}
