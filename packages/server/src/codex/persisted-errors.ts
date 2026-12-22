import type { CodexEventMsgEntry } from "@yep-anywhere/shared";
import { redactGatewayKeys } from "../services/gatewayServiceAuth.js";
import type { Message } from "../supervisor/types.js";

/**
 * Scrubs any `Bearer <token>` left in an upstream error after its key was
 * rotated or removed (active keys are already replaced first, including keys
 * with spaces or JSON/URL escapes).
 */
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([^\s"'\\<>]+)/giu;

export function redactPersistedCodexError(text: string): string {
  return redactGatewayKeys(text).replace(BEARER_TOKEN_PATTERN, "$1[REDACTED]");
}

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
    error: redactPersistedCodexError(payload.error.message),
    codexErrorInfo: payload.error.codex_error_info ?? null,
    codexWillRetry: false,
    codexErrorScope: "turn",
    codexTurnId: payload.turn_id,
    timestamp: entry.timestamp,
  };
}
