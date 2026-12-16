import type { EffortLevel } from "@yep-anywhere/shared";
import type { SessionMetadata } from "./SessionMetadataService.js";

export function withRequestedSessionModel(
  metadata: SessionMetadata,
  modelId: string | undefined,
  embeddedEffort?: EffortLevel,
): SessionMetadata {
  const requestedModel = modelId || undefined;
  const settings = metadata.effectiveLaunchSettings;
  const effort = embeddedEffort ?? settings?.effort ?? null;
  return {
    ...metadata,
    requestedModel,
    // Older sessions lack a complete launch snapshot. Keep their recovered
    // model and effort without replacing the existing permission recovery.
    requestedEffort: settings
      ? undefined
      : (embeddedEffort ??
        (requestedModel === metadata.requestedModel
          ? metadata.requestedEffort
          : undefined)),
    ...(settings &&
    (settings.requestedModel !== (requestedModel ?? null) ||
      settings.effort !== effort)
      ? {
          effectiveLaunchSettings: {
            ...settings,
            revision: settings.revision + 1,
            requestedModel: requestedModel ?? null,
            effort,
          },
        }
      : {}),
  };
}
