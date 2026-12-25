import type { SDKMessage, TimestampedSDKMessage } from "../sdk/types.js";

/**
 * Ensure every emitted/replayed message has a timestamp.
 * Some providers (notably Codex stream messages) omit this field.
 */
export function withMessageTimestamp<T extends SDKMessage>(
  message: T,
): TimestampedSDKMessage<T> {
  if (
    typeof message.timestamp === "string" &&
    message.timestamp.trim().length > 0
  ) {
    return message as TimestampedSDKMessage<T>;
  }
  return {
    ...message,
    timestamp: new Date().toISOString(),
  } as TimestampedSDKMessage<T>;
}
