import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { Message } from "../../types";
import { parseMessageTimestampMs } from "./messageTimestamp";

export interface CompactBoundarySnapshot {
  count: number;
  latestKey: string | null;
  latestTimestampMs: number | null;
}

function isCompactBoundaryMessage(message: Message): boolean {
  return message.type === "system" && message.subtype === "compact_boundary";
}

function getCompactBoundaryKey(message: Message, index: number): string {
  return (
    getMessageId(message) ??
    `${index}:${typeof message.timestamp === "string" ? message.timestamp : ""}`
  );
}

export function getCompactBoundarySnapshot(
  messages: Message[],
): CompactBoundarySnapshot {
  let count = 0;
  let latestKey: string | null = null;
  let latestTimestampMs: number | null = null;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || !isCompactBoundaryMessage(message)) {
      continue;
    }

    count += 1;
    latestKey = getCompactBoundaryKey(message, index);
    latestTimestampMs = parseMessageTimestampMs(message.timestamp);
  }

  return { count, latestKey, latestTimestampMs };
}

export function compactBoundaryAdvancedSince(
  current: CompactBoundarySnapshot,
  baseline: CompactBoundarySnapshot | null,
): boolean {
  if (current.count === 0) {
    return false;
  }
  if (!baseline || baseline.count === 0) {
    return true;
  }
  if (current.latestKey === baseline.latestKey) {
    return false;
  }
  if (
    current.latestTimestampMs !== null &&
    baseline.latestTimestampMs !== null
  ) {
    return current.latestTimestampMs > baseline.latestTimestampMs;
  }
  return current.count > baseline.count;
}
