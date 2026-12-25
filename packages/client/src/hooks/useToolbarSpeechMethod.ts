import {
  VOICE_INPUT_CAPABILITY,
  hasServerCapabilityAdvertisement,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useMemo } from "react";
import type { ToolbarSpeechControl } from "../components/ComposerToolbarMicrophone";
import type { FilterOption } from "../components/FilterDropdown";
import {
  canSpeechMethodStream,
  getSpeechMethodCapabilities,
  getSpeechMethods,
  isBrowserNativeSpeechAvailable,
  isSpeechMethodId,
  resolveSpeechMethod,
  type SpeechMethodId,
} from "../lib/speechProviders/methods";
import type { SpeechSmartTurnSettings } from "../lib/speechProviders/SpeechProvider";
import { useBrowserXaiSttApiKey } from "./useBrowserXaiSttApiKey";
import type { useVersion } from "./useVersion";

/** Resolves the speech method and its options, without the voice button. */
export function useToolbarSpeechMethod({
  versionInfo,
  microphoneVisible,
  voiceInputEnabled,
  speechMethod,
  hasStoredSpeechMethod,
  setSpeechMethod,
  speechSmartTurnSettings,
  setSpeechSmartTurnSettings,
  relayTransport,
  relayedServerSpeechAvailable,
  voiceDisabled,
}: {
  versionInfo: ReturnType<typeof useVersion>["version"];
  microphoneVisible: boolean;
  voiceInputEnabled: boolean;
  speechMethod: SpeechMethodId;
  hasStoredSpeechMethod: boolean;
  setSpeechMethod: ((method: SpeechMethodId) => void) | undefined;
  speechSmartTurnSettings: SpeechSmartTurnSettings | undefined;
  setSpeechSmartTurnSettings:
    | ((settings: SpeechSmartTurnSettings) => void)
    | undefined;
  relayTransport: boolean;
  relayedServerSpeechAvailable: boolean;
  voiceDisabled: boolean | undefined;
}): Omit<ToolbarSpeechControl, "voiceButton"> {
  const serverVoiceEnabled =
    !hasServerCapabilityAdvertisement(versionInfo) ||
    serverHasCapability(versionInfo, VOICE_INPUT_CAPABILITY);
  const { hasBrowserXaiSttApiKey } = useBrowserXaiSttApiKey();
  const speechMethodOptions = useMemo((): FilterOption<SpeechMethodId>[] => {
    const serverBackends = versionInfo?.voiceBackends ?? [];
    return getSpeechMethods(serverBackends, undefined, {
      directXaiAvailable: hasBrowserXaiSttApiKey,
    }).map((method) => ({
      value: method.id,
      label: method.label,
      description: method.description,
      disabled: !method.clientSupported,
    }));
  }, [versionInfo?.voiceBackends, hasBrowserXaiSttApiKey]);
  const selectedSpeechMethod = useMemo(
    () =>
      resolveSpeechMethod(
        speechMethod,
        versionInfo?.voiceBackends,
        hasStoredSpeechMethod,
        {
          directXaiAvailable: hasBrowserXaiSttApiKey,
          browserNativeAvailable: isBrowserNativeSpeechAvailable(),
        },
      ),
    [
      speechMethod,
      versionInfo?.voiceBackends,
      hasStoredSpeechMethod,
      hasBrowserXaiSttApiKey,
    ],
  );
  const handleSpeechMethodSelect = useCallback(
    (selected: string[]) => {
      const next = selected[0];
      if (next && isSpeechMethodId(next)) {
        setSpeechMethod?.(next);
      }
    },
    [setSpeechMethod],
  );
  const showSpeechMethodSelector =
    microphoneVisible &&
    voiceInputEnabled &&
    serverVoiceEnabled &&
    speechMethodOptions.length > 1;
  const selectedSpeechMethodCapabilities =
    selectedSpeechMethod === null
      ? {}
      : getSpeechMethodCapabilities(
          selectedSpeechMethod,
          versionInfo?.voiceBackendCapabilities,
        );
  const selectedSpeechCanStream =
    selectedSpeechMethod !== null &&
    canSpeechMethodStream({
      methodId: selectedSpeechMethod,
      serverCapabilities: versionInfo?.voiceBackendCapabilities,
      relayTransport,
      relayedServerSpeechAvailable,
    });
  const supportsSelectedSpeechSmartTurn =
    selectedSpeechCanStream &&
    selectedSpeechMethodCapabilities.smartTurn === true;
  const activeSpeechSmartTurnSettings: SpeechSmartTurnSettings | undefined =
    supportsSelectedSpeechSmartTurn ? speechSmartTurnSettings : undefined;

  return {
    showMethodSelector: showSpeechMethodSelector,
    methodOptions: speechMethodOptions,
    selectedMethod: selectedSpeechMethod,
    onMethodChange: handleSpeechMethodSelect,
    smartTurnSettings: activeSpeechSmartTurnSettings,
    onSmartTurnSettingsChange: supportsSelectedSpeechSmartTurn
      ? setSpeechSmartTurnSettings
      : undefined,
    smartTurnDisabled: voiceDisabled,
  };
}
