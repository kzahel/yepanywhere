import {
  type ProviderName,
  resolveSteerNowDefault,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useMemo } from "react";
import { resolveSessionProviderCapabilities } from "../lib/providerCapabilities";
import { useProviders } from "./useProviders";
import type { useVersion } from "./useVersion";

/** What the session's provider supports, as the session page reads it. */
export function useSessionProviderFeatures(
  effectiveProvider: ProviderName | undefined,
  versionInfo: ReturnType<typeof useVersion>["version"],
) {
  const { providers, catalogLoaded } = useProviders();
  const providerCapabilities = resolveSessionProviderCapabilities({
    providers,
    providerName: effectiveProvider,
    catalogLoaded,
  });
  const { providerInfo: currentProviderInfo, readOnly } = providerCapabilities;
  const providerServiceTiers = useMemo(
    () =>
      currentProviderInfo?.models?.flatMap((model) => model.serviceTiers ?? []),
    [currentProviderInfo],
  );
  // Default to true for backwards compatibility (except slash commands)
  const supportsPermissionMode =
    currentProviderInfo?.supportsPermissionMode ?? true;
  const supportsThinkingToggle =
    currentProviderInfo?.supportsThinkingToggle ?? true;
  const { generallySupportsSteering, supportsSteerNow } = providerCapabilities;
  const steerNowDefault = resolveSteerNowDefault(
    versionInfo?.clientDefaults,
    effectiveProvider,
  );
  const steersRegularQueued =
    generallySupportsSteering &&
    serverHasCapability(versionInfo, SERVER_CAPABILITIES.steerQueuedMessages);
  const supportsForkFromTurn =
    currentProviderInfo?.supportsForkSession === true;
  return {
    providers,
    currentProviderInfo,
    readOnly,
    providerServiceTiers,
    supportsPermissionMode,
    supportsThinkingToggle,
    generallySupportsSteering,
    supportsSteerNow,
    steerNowDefault,
    steersRegularQueued,
    supportsForkFromTurn,
  };
}
