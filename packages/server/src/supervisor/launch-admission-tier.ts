import type { AdmissionTier } from "../sdk/providers/provider-memory-budget.mjs";
import type { UserMessage } from "../sdk/types.js";
import { creationProvenanceForHeaders } from "../sessions/creation-provenance.js";
import type { CreationContext } from "../sessions/SessionCreationStore.js";
import type { ModelSettings } from "./SessionActivationCoordinator.js";

/**
 * Tier a saved creation's trusted context decides by itself. A web or desktop
 * request can still carry a queued message, so those leave it to the message.
 */
export function creationAdmissionTier({
  source,
}: CreationContext): AdmissionTier | undefined {
  if (source.kind === "internal") return "auxiliary";
  return source.kind === "request" && source.provenance.surface === "api"
    ? "automated"
    : undefined;
}

/**
 * Tier of an ordinary route's cold start, decided as for a creation: a request
 * without a YA client identity came from an agent or script. A client's own
 * requests leave it to the message.
 */
export function requestAdmissionTier(
  headers: Headers,
): AdmissionTier | undefined {
  return creationProvenanceForHeaders(headers).surface === "api"
    ? "automated"
    : undefined;
}

/**
 * Memory-admission tier of one launch. The initial message carries its own
 * origin through worker queues and saved creations, so a launch that waited
 * keeps its tier. Everything not known to be automatic counts as a person.
 */
export function launchAdmissionTier(
  settings: Pick<ModelSettings, "admissionTier"> | undefined,
  message: Pick<UserMessage, "automaticSource" | "metadata"> | undefined,
): AdmissionTier {
  if (settings?.admissionTier) return settings.admissionTier;
  return message?.automaticSource || message?.metadata?.apiSubmissionId
    ? "automated"
    : "interactive";
}
