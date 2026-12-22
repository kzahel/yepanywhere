import { getLogger } from "../../logging/logger.js";
import { BOUND_RUNTIME_FEATURE } from "./bound-runtime-identity.mjs";

/**
 * Features the provider host process advertises in its `status` reply
 * (scripts/provider-runtime-host.mjs). These describe the running host
 * build, not server capabilities, though some names coincide.
 */
export const PROVIDER_HOST_FEATURE = {
  creationOwner: "session-creation-owner-v1",
  codexCreation: "session-creation-codex-v1",
  opencodeCreation: "session-creation-opencode-v1",
  piCreation: "session-creation-pi-v1",
  adaptersCreation: "session-creation-adapters-v1",
  sandboxCreation: "session-creation-sandbox-v1",
  nativeBinding: BOUND_RUNTIME_FEATURE,
  agentApiRevocation: "agent-api-revocation",
  agentApiManagement: "agent-api-management",
  agentApiPeers: "agent-api-peers",
  bootInstructions: "session-boot-instructions-v1",
  admissionTiers: "admission-tier-v1",
} as const;

/** Whether a host `status` reply advertises `feature`. */
export function providerHostHasFeature(
  status: Record<string, unknown>,
  feature: (typeof PROVIDER_HOST_FEATURE)[keyof typeof PROVIDER_HOST_FEATURE],
): boolean {
  return Array.isArray(status.features) && status.features.includes(feature);
}

/**
 * Refuse a hosted launch with boot instructions on a host that predates
 * them: its worker would ignore the option and load the operator's layer.
 */
export async function assertHostBootSupport(
  getStatus: () => Promise<Record<string, unknown>>,
): Promise<void> {
  if (
    !providerHostHasFeature(
      await getStatus(),
      PROVIDER_HOST_FEATURE.bootInstructions,
    )
  )
    throw new Error(
      "Restart the provider host before starting a session with boot instructions",
    );
}

/**
 * A provider host outlives server reloads and applies its own memory
 * admission. One that predates tiers ignores `admissionTier` and refuses by a
 * fixed share of RAM, which only restarting it changes, so tell the operator.
 */
export async function warnOfHostWithoutAdmissionTiers(
  getStatus: () => Promise<Record<string, unknown>>,
): Promise<void> {
  try {
    if (
      providerHostHasFeature(
        await getStatus(),
        PROVIDER_HOST_FEATURE.admissionTiers,
      )
    )
      return;
  } catch {
    // The host went away before answering; the next attach asks again.
    return;
  }
  getLogger().warn(
    {
      event: "provider_host_lacks_admission_tiers",
      feature: PROVIDER_HOST_FEATURE.admissionTiers,
    },
    "The running provider host predates tiered memory admission and still caps providers at half of memory. Restart the provider host to apply the new limits",
  );
}
