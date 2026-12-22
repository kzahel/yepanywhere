import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { SDKMessage } from "../sdk/types.js";
import { redactGatewayKeys } from "../services/gatewayServiceAuth.js";
import { getLogger } from "../logging/logger.js";

export function recordTurnInterruption(
  metadata: SessionMetadataService | undefined,
  sessionId: string,
  message: SDKMessage,
) {
  if (
    !metadata ||
    message.subtype !== "turn_aborted" ||
    !message.uuid ||
    typeof message.interruptSource !== "string"
  )
    return;
  void metadata
    .recordInterrupt(sessionId, message.uuid, message.interruptSource)
    .catch((error) => {
      getLogger().warn(
        { sessionId, error },
        "Failed to save Codex interrupt source",
      );
    });
}

export function interruptedTurnId(turnId: string): string {
  return `codex-turn-interrupted-${turnId}`;
}

export function abortedTurnRow(
  payload: { error?: { message: string }; message?: string; reason?: string },
  turnId: string | undefined,
  fallbackId: string,
  timestamp: string,
) {
  return {
    uuid: turnId ? interruptedTurnId(turnId) : fallbackId,
    type: "system",
    subtype: "turn_aborted",
    content: interruptionText(
      (payload.error && redactGatewayKeys(payload.error.message)) ||
        payload.message ||
        payload.reason,
    ),
    timestamp,
  };
}

export function interruptionText(content: unknown, source?: string): string {
  const detail =
    typeof content === "string" &&
    content !== "interrupted" &&
    content !== "Conversation interrupted"
      ? content
      : "";
  if (!source) return detail || "Conversation interrupted";
  const trigger =
    source === "esc" ? " (Esc)" : source === "button" ? " (Stop button)" : "";
  return `Interrupted by YA${trigger}${detail ? ` — ${detail}` : ""}`;
}
