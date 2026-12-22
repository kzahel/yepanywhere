import type { SDKMessage } from "./types.js";

const INPUT_TAKEN = "input_taken";

/**
 * An adapter's notice, in its place among the provider's output, that the
 * provider began acting on these inputs. Accepting a steer into the provider's
 * queue is not that. `Process` consumes the notice and never publishes it.
 */
export function inputTakenNotice(
  sessionId: string,
  inputMessageIds: string[],
): SDKMessage {
  return {
    type: "system",
    subtype: INPUT_TAKEN,
    session_id: sessionId,
    inputMessageIds,
  } as SDKMessage;
}

export const isInputTakenNotice = (message: SDKMessage): boolean =>
  message.type === "system" && message.subtype === INPUT_TAKEN;

/** The inputs a provider message reports as taken, if it reports any. */
export function takenInputIds(message: SDKMessage): string[] {
  // Claude Code reports each queued command's own lifecycle.
  if ((message.type as string) === "command_lifecycle")
    return message.state === "started" &&
      typeof message.command_uuid === "string"
      ? [message.command_uuid]
      : [];
  return isInputTakenNotice(message) ? (message.inputMessageIds ?? []) : [];
}
