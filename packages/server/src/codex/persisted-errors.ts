import type { CodexEventMsgEntry } from "@yep-anywhere/shared";
import { redactGatewayKeys } from "../services/gatewayServiceAuth.js";
import type { Message } from "../supervisor/types.js";

/**
 * The error a failed turn left in Codex's rollout. Codex saves an endpoint's
 * response as it came, so a key the endpoint repeated is still in the file.
 */
export function convertCodexTaskCompleteError(
  entry: CodexEventMsgEntry,
  sessionId: string,
): Message | null {
  const payload = entry.payload;
  if (payload.type !== "task_complete" || !payload.error?.message) {
    return null;
  }

  return {
    type: "error",
    uuid: `codex-error-${payload.turn_id}`,
    session_id: sessionId,
    error: redactGatewayKeys(payload.error.message),
    codexErrorInfo: payload.error.codex_error_info ?? null,
    codexWillRetry: false,
    codexErrorScope: "turn",
    codexTurnId: payload.turn_id,
    timestamp: entry.timestamp,
  };
}
