import {
  getMessageId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import { isUserPromptMessage } from "@yep-anywhere/shared/transcript/messageProjection";
import { sliceAtCompactBoundaries } from "./pagination.js";
import type { Message as ServerMessage } from "../supervisor/types.js";

export interface ConversationWindowRequest {
  tailCompactions: number;
  maxBytes: number;
  maxRecords: number;
  signal: AbortSignal;
  /**
   * Drops content the reader's response excludes, keeping every message and its
   * ID. It runs only when `maxBytes` would otherwise cut history, on messages
   * not reduced before, and sees at most `MAX_REDUCED_INPUT_FACTOR` budgets.
   */
  reduce?(messages: Message[]): readonly Message[];
}

/** Bounds what one over-budget window may hand to `reduce`. */
const MAX_REDUCED_INPUT_FACTOR = 4;

/** Index of the oldest message of the newest suffix within the budget. */
function suffixStart(
  messages: readonly Message[],
  maxBytes: number,
  maxRecords: number,
  signal: AbortSignal,
): number {
  let bytes = 0;
  let index = messages.length;
  while (index > 0 && messages.length - index < maxRecords) {
    signal.throwIfAborted();
    bytes += Buffer.byteLength(JSON.stringify(messages[index - 1]));
    if (bytes > maxBytes) break;
    index--;
  }
  return index;
}

/** Select only after native branch/lineage normalization. Indexing is optional. */
export function selectConversationWindow(
  messages: Message[],
  request: ConversationWindowRequest,
) {
  request.signal.throwIfAborted();
  const scoped = sliceAtCompactBoundaries(
    messages as ServerMessage[],
    request.tailCompactions,
  );
  const whole = scoped.messages as Message[];
  const window = selectSuffix(whole, request);
  if (!request.reduce || !window.limitedBy.has("bytes"))
    return withCoverage(messages, scoped, window);
  const start = suffixStart(
    whole,
    request.maxBytes * MAX_REDUCED_INPUT_FACTOR,
    request.maxRecords,
    request.signal,
  );
  // The newest record alone is over the wider bound; its omission stands.
  if (start === whole.length) return withCoverage(messages, scoped, window);
  const reduced = selectSuffix(request.reduce(whole.slice(start)), request);
  if (start > 0 && reduced.first === 0)
    reduced.limitedBy.add(
      whole.length - start >= request.maxRecords ? "records" : "bytes",
    );
  return withCoverage(messages, scoped, {
    ...reduced,
    first: start + reduced.first,
  });
}

interface SelectedSuffix {
  messages: Message[];
  first: number;
  limitedBy: Set<"bytes" | "records">;
}

/** The newest whole records within the budget. */
function selectSuffix(
  messages: readonly Message[],
  request: ConversationWindowRequest,
): SelectedSuffix {
  const selected: Message[] = [];
  let bytes = 2;
  let first = messages.length;
  const limitedBy = new Set<"bytes" | "records">();
  for (let index = messages.length - 1; index >= 0; index--) {
    request.signal.throwIfAborted();
    const message = messages[index]!;
    const size = Buffer.byteLength(JSON.stringify(message));
    if (
      selected.length >= request.maxRecords ||
      (selected.length > 0 && bytes + size + 1 > request.maxBytes)
    ) {
      limitedBy.add(
        selected.length >= request.maxRecords ? "records" : "bytes",
      );
      break;
    }
    // Preserve an explicit visible omission instead of losing an oversized tail.
    const fits = size + 3 <= request.maxBytes;
    const selectedMessage: Message = fits
      ? message
      : {
          type: isUserPromptMessage(message) ? "user" : "assistant",
          uuid: getMessageId(message),
          timestamp: message.timestamp,
          isSubagent: message.isSubagent,
          content: [{ type: "conversation-acquisition-omission" }],
        };
    selected.push(selectedMessage);
    bytes +=
      (fits ? size : Buffer.byteLength(JSON.stringify(selectedMessage))) + 1;
    first = index;
    if (!fits) limitedBy.add("bytes");
  }
  return { messages: selected.reverse(), first, limitedBy };
}

function withCoverage(
  messages: Message[],
  scoped: ReturnType<typeof sliceAtCompactBoundaries>,
  { messages: selected, first, limitedBy }: SelectedSuffix,
) {
  const absoluteStart = messages.length - scoped.messages.length + first;
  let leadingUserMessageId: string | null = null;
  for (let index = absoluteStart - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!message.isSubagent && isUserPromptMessage(message)) {
      leadingUserMessageId = getMessageId(message) || null;
      break;
    }
  }
  return {
    messages: selected,
    sourceCoverage: {
      complete: limitedBy.size === 0,
      earlierOutsideScope: scoped.pagination.hasOlderMessages
        ? ("yes" as const)
        : ("no" as const),
      earlierInScope: first > 0,
      leadingUserMessageId,
      limitedBy: [...limitedBy],
    },
  };
}
