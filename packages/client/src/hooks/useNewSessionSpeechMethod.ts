import { useCallback, useMemo } from "react";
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
import type { useModelSettings } from "./useModelSettings";
import type { useSpeechSourceRuntime } from "./useSpeechSourceRuntime";
import type { useVersion } from "./useVersion";

/**
 * The New Session microphone's speech method: what this server and browser
 * offer, which one is selected, and whether it can stream and end turns.
 */
export function useNewSessionSpeechMethod({
  hasBrowserXaiSttApiKey,
  modelSettings: {
    voiceInputEnabled,
    speechMethod,
    hasStoredSpeechMethod,
    setSpeechMethod,
    speechSmartTurnSettings,
    setSpeechSmartTurnSettings,
  },
  speechSource: { relayTransport, relayedServerSpeechAvailable },
  versionInfo,
}: {
  hasBrowserXaiSttApiKey: boolean;
  modelSettings: ReturnType<typeof useModelSettings>;
  speechSource: ReturnType<typeof useSpeechSourceRuntime>;
  versionInfo: ReturnType<typeof useVersion>["version"];
}) {
  // Build STT backend options for the mic-attached speech menu.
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
        setSpeechMethod(next);
      }
    },
    [setSpeechMethod],
  );
  const showSpeechMethodSelector =
    voiceInputEnabled && speechMethodOptions.length > 1;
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
    speechMethodOptions,
    selectedSpeechMethod,
    handleSpeechMethodSelect,
    showSpeechMethodSelector,
    supportsSelectedSpeechSmartTurn,
    activeSpeechSmartTurnSettings,
    setSpeechSmartTurnSettings,
  };
}

export type NewSessionSpeechMethod = ReturnType<
  typeof useNewSessionSpeechMethod
>;
