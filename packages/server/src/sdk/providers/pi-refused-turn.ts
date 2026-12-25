/**
 * Lowering the thinking level of a pi turn its model server refused: which
 * level to try next, and setting the refused turn aside in pi's session.
 * topics/pi-provider.md § Thinking levels and refused turns owns the contract.
 */
import {
  EFFORT_LEVEL_ORDER,
  type EffortLevel,
  nearestGatewayEffortLevel,
  parseGatewayTemplateEffortRejection,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import type { SDKMessage } from "../types.js";
import type { PiThinkingState } from "./pi-controls.js";
import {
  PI_EFFORT_RETRY_COMMAND,
  PI_EFFORT_RETRY_ENTRY_TYPE,
  type PiEffortRetryRecord,
  piEffortRetryNoticeId,
  piEffortRetryNoticeText,
} from "./pi-effort-retry.js";
import type { PiRpcClient } from "./pi-rpc-client.js";

/** One refusal and the lower level the turn may be retried at. */
export interface PiRefusedTurn {
  record: PiEffortRetryRecord;
  lowered: EffortLevel;
}

/** A pi thinking level YA can lower from; `off` and `minimal` are not. */
function asEffortLevel(level: string | undefined): EffortLevel | undefined {
  return EFFORT_LEVEL_ORDER.find((candidate) => candidate === level);
}

/**
 * The level to retry at after a model server refused the current one.
 *
 * vLLM names the whole accepted set — "Supported types are xhigh (default),
 * medium, and low." — so the answer is the highest of those at or below what
 * was asked for. A server that only says the level is unusable gets one step
 * down YA's own order. Returns undefined when the failure is about something
 * else entirely, or when there is nothing lower left to try.
 */
export function loweredEffortForRejection(
  errorMessage: string,
  current: EffortLevel | undefined,
): EffortLevel | undefined {
  if (!current) return undefined;
  const narrowed = parseGatewayTemplateEffortRejection(errorMessage);
  if (narrowed) {
    const next = nearestGatewayEffortLevel(
      { levels: narrowed.levels },
      current,
    );
    return next && next !== current ? next : undefined;
  }
  if (!/reasoning[_ ]?effort|thinking level/iu.test(errorMessage)) {
    return undefined;
  }
  const below = EFFORT_LEVEL_ORDER.indexOf(current) - 1;
  return below >= 0 ? EFFORT_LEVEL_ORDER[below] : undefined;
}

/** The refusal a failed turn's result reports, when a lower level is left. */
export function readPiRefusedTurn(
  result: SDKMessage,
  thinking: PiThinkingState,
): PiRefusedTurn | undefined {
  if (!result.error) return undefined;
  const error = String(result.error);
  const current = thinking.effort ?? asEffortLevel(thinking.level);
  const lowered = loweredEffortForRejection(error, current);
  return current && lowered
    ? {
        record: { refusedLevel: current, retryLevel: lowered, error },
        lowered,
      }
    : undefined;
}

/**
 * Move pi's session back to before the refused prompt, recording the refusal.
 *
 * Sending the prompt again without this leaves it in the model context and
 * the session file twice: pi keeps the refused prompt and drops only its
 * error reply from what it sends. True only when the extension command ran
 * without an `extension_error`.
 */
export async function setAsideRefusedPiTurn(
  client: PiRpcClient,
  record: PiEffortRetryRecord,
  sessionId: string,
): Promise<{ ok: boolean; entryId?: string }> {
  const failures: string[] = [];
  let entryId: string | undefined;
  const stopObserving = client.onExtensionError((event) => {
    if (event.extensionPath === `command:${PI_EFFORT_RETRY_COMMAND}`) {
      failures.push(event.error ?? "unknown error");
    }
  });
  const unsubscribe = client.subscribe((event) => {
    if (event.type !== "entry_appended") return;
    const entry = event.entry as
      | { type?: unknown; customType?: unknown; id?: unknown }
      | undefined;
    if (
      entry?.type === "custom" &&
      entry.customType === PI_EFFORT_RETRY_ENTRY_TYPE &&
      typeof entry.id === "string" &&
      entry.id
    ) {
      entryId = entry.id;
    }
  });
  try {
    const response = await client.request({
      type: "prompt",
      message: `/${PI_EFFORT_RETRY_COMMAND} ${JSON.stringify(record)}`,
    });
    if (response.success && failures.length === 0) return { ok: true, entryId };
    getLogger().warn(
      { sessionId, failures, error: response.error },
      "pi: refused turn could not be set aside; not resending it",
    );
    return { ok: false };
  } catch (error) {
    getLogger().warn(
      { sessionId, error },
      "pi: refused turn could not be set aside; not resending it",
    );
    return { ok: false };
  } finally {
    unsubscribe();
    stopObserving();
  }
}

/**
 * Say that the model refused the thinking level, and what happens next.
 *
 * An assistant message rather than a transient status: the user chose a level
 * the picker offered, and the record of the model refusing it belongs in the
 * transcript beside the answer that level did not produce. When the turn was
 * set aside, pi's session also holds the record, and the reader shows the
 * same text from it under the same custom-entry id.
 */
export function piEffortRetryNotice(
  sessionId: string,
  record: PiEffortRetryRecord,
  resent: boolean,
  entryId?: string,
): SDKMessage {
  return {
    type: "assistant",
    session_id: sessionId,
    uuid: piEffortRetryNoticeId(resent, entryId),
    message: {
      role: "assistant",
      content: piEffortRetryNoticeText(record, resent),
    },
  } as SDKMessage;
}
