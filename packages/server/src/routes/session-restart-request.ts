import {
  isSessionHandoffTarget,
  type SessionHandoffTarget,
  type SessionSandboxLevel,
} from "@yep-anywhere/shared";
import type { SessionMetadata } from "../metadata/index.js";
import { retiredExecutorError } from "../sessions/session-launch-settings.js";
import { persistedSandboxNetworkFirewall } from "../sessions/session-sandbox-inheritance.js";
import { getSessionSandboxSettingsError } from "../session-sandbox.js";
import {
  permissionModeError,
  type RestartSessionBody,
} from "./session-launch-request.js";
import { parseHelperSettings } from "./session-request-helpers.js";
import { parseRestartHandoffText } from "./session-restart-handoff-text.js";
import { parseSessionSandboxLevel } from "./session-sandbox-settings.js";

/** A restart request that may go on to read the source session. */
export interface RestartRequest {
  restartMode: "handoff" | "fork";
  /** The edited draft to send, when the user supplied one. */
  handoffText: string | undefined;
  /** Where the preview the user confirmed said the handoff starts. */
  expectedHandoffTarget: SessionHandoffTarget | undefined;
  helperSettings: ReturnType<typeof parseHelperSettings>;
  /** The source's own boundary, which a restart cannot change. */
  sandboxLevel: SessionSandboxLevel;
  sandboxNetworkFirewall: boolean;
}

export interface RefusedRestartRequest {
  error: string;
  status: 400 | 409;
}

const invalid = (error: string): RefusedRestartRequest => ({
  error,
  status: 400,
});

/**
 * Check everything a restart body and the source's saved settings decide by
 * themselves. It touches nothing, so a refused request leaves the source
 * session as it was.
 */
export function resolveRestartRequest(
  body: RestartSessionBody,
  source: {
    metadata: SessionMetadata | undefined;
    executor: () => string | undefined;
  },
): RestartRequest | RefusedRestartRequest {
  const modeError = permissionModeError(body.mode);
  if (modeError) return invalid(modeError);

  const parsedHandoffText = parseRestartHandoffText(body.handoffText);
  if ("error" in parsedHandoffText) return invalid(parsedHandoffText.error);

  if (
    body.expectedHandoffTarget !== undefined &&
    !isSessionHandoffTarget(body.expectedHandoffTarget)
  )
    return invalid(
      "expectedHandoffTarget must be the handoffTarget of a handoff preview",
    );

  const bodyExecutorError = retiredExecutorError(body.executor);
  if (bodyExecutorError) return invalid(bodyExecutorError);
  const helperSettings = parseHelperSettings(body);
  if (helperSettings.error) return invalid(helperSettings.error);

  const { metadata } = source;
  const sourceLevel = metadata?.sandboxLevel ?? "none";
  const sourceNetworkFirewall = persistedSandboxNetworkFirewall(metadata);
  const requested = parseSessionSandboxLevel(
    body.sandboxLevel,
    body.sandboxNetworkFirewall,
    sourceLevel,
    sourceNetworkFirewall,
  );
  if ("error" in requested) return invalid(requested.error);
  const { sandboxLevel, sandboxNetworkFirewall } = requested;
  const sandboxSettingsError = getSessionSandboxSettingsError(
    sandboxLevel,
    helperSettings.recapMode ?? metadata?.recapMode,
  );
  if (sandboxSettingsError) return invalid(sandboxSettingsError);

  const savedExecutorError = retiredExecutorError(source.executor());
  if (savedExecutorError) return invalid(savedExecutorError);

  if (
    sandboxLevel !== sourceLevel ||
    sandboxNetworkFirewall !== sourceNetworkFirewall
  ) {
    return {
      error:
        "A restarted session inherits the source sandbox boundary and cannot change it",
      status: 409,
    };
  }
  return {
    restartMode: body.restartMode ?? "handoff",
    handoffText: parsedHandoffText.handoffText,
    expectedHandoffTarget: body.expectedHandoffTarget,
    helperSettings,
    sandboxLevel,
    sandboxNetworkFirewall,
  };
}
