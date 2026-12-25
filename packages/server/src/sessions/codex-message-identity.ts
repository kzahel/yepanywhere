import type { CodexSessionEntry } from "@yep-anywhere/shared";
import type { Message } from "../supervisor/types.js";

const CODEX_PROVIDER_FORK_TURN_ID = Symbol("codexProviderForkTurnId");
const CODEX_SOURCE_BYTE_OFFSET = Symbol("codexSourceByteOffset");
export const CODEX_MESSAGE_SOURCE_BYTE_OFFSET = Symbol(
  "codexMessageSourceByteOffset",
);
const CODEX_MESSAGE_SOURCE_ID = Symbol("codexMessageSourceId");

type CodexEntryWithSourceByteOffset = CodexSessionEntry & {
  [CODEX_SOURCE_BYTE_OFFSET]?: number;
};

export type MessageWithCodexSourceByteOffset = Message & {
  [CODEX_MESSAGE_SOURCE_BYTE_OFFSET]?: number;
};

type MessageWithCodexSourceId = Message & {
  [CODEX_MESSAGE_SOURCE_ID]?: string;
};

/** Keep plain-rollout message identities stable across bounded and full reads. */
export function tagCodexEntrySourceByteOffset(
  entry: CodexSessionEntry,
  sourceByteOffset: number,
): CodexSessionEntry {
  Object.defineProperty(entry, CODEX_SOURCE_BYTE_OFFSET, {
    configurable: false,
    enumerable: false,
    value: sourceByteOffset,
    writable: false,
  });
  return entry;
}

/** Where a record read forward stands: its ordinal in a fork, or its offset. */
export function codexRecordPosition(
  entry: CodexSessionEntry,
  offset: number,
  segment: { ordinal?: boolean } | undefined,
): number {
  return segment?.ordinal && "ordinal" in entry
    ? Number(entry.ordinal)
    : offset;
}

function tagCodexMessageSourceId(message: Message, sourceId: string): void {
  Object.defineProperty(message, CODEX_MESSAGE_SOURCE_ID, {
    configurable: false,
    enumerable: false,
    value: sourceId,
    writable: false,
  });
}

/**
 * Identify a Codex message by where it was read from, for a consumer that
 * re-reads the same rollout and must recognize a message it already has.
 * Plain-rollout reads carry a byte offset, ordinal reads their ordinal.
 */
export function getCodexMessageSourceId(message: Message): string | undefined {
  return (message as MessageWithCodexSourceId)[CODEX_MESSAGE_SOURCE_ID];
}

export function tagCodexMessageSourceByteOffset(
  message: Message,
  entry: CodexSessionEntry,
): Message {
  const sourceByteOffset = (entry as CodexEntryWithSourceByteOffset)[
    CODEX_SOURCE_BYTE_OFFSET
  ];
  const ordinal = (entry as { ordinal?: unknown }).ordinal;
  if (Number.isSafeInteger(ordinal))
    tagCodexMessageSourceId(message, `codex-ordinal-${ordinal}`);
  else if (sourceByteOffset !== undefined)
    tagCodexMessageSourceId(message, `codex-byte-${sourceByteOffset}`);
  if (sourceByteOffset === undefined) return message;
  Object.defineProperty(message, CODEX_MESSAGE_SOURCE_BYTE_OFFSET, {
    configurable: false,
    enumerable: false,
    value: sourceByteOffset,
    writable: false,
  });
  return message;
}

export function codexEntryPosition(
  entry: CodexSessionEntry,
  fallbackIndex: number,
): string {
  const sourceByteOffset = (entry as CodexEntryWithSourceByteOffset)[
    CODEX_SOURCE_BYTE_OFFSET
  ];
  return sourceByteOffset === undefined
    ? String(fallbackIndex)
    : `byte-${sourceByteOffset}`;
}

/** Recover the plain-rollout byte cursor carried by bounded-history paging. */
export function parseCodexSourceByteCursor(cursor: string): number | null {
  const match = /^codex-(?:compacted|cursor)-byte-(\d+)(?:-|$)/.exec(cursor);
  if (!match?.[1]) return null;
  const sourceByteOffset = Number(match[1]);
  return Number.isSafeInteger(sourceByteOffset) && sourceByteOffset >= 0
    ? sourceByteOffset
    : null;
}

/**
 * Return a source cursor for the first visible Codex message in a bounded read.
 * Compact boundaries retain their real message id; narrower turn windows use an
 * opaque cursor so durable message identity remains unchanged.
 */
export function getCodexMessageSourceByteCursor(
  message: Message,
): string | undefined {
  const sourceByteOffset = (message as MessageWithCodexSourceByteOffset)[
    CODEX_MESSAGE_SOURCE_BYTE_OFFSET
  ];
  if (sourceByteOffset === undefined) return undefined;

  const messageId =
    message.uuid ?? (typeof message.id === "string" ? message.id : undefined);
  return messageId && parseCodexSourceByteCursor(messageId) === sourceByteOffset
    ? messageId
    : `codex-cursor-byte-${sourceByteOffset}`;
}

type MessageWithCodexForkTurnId = Message & {
  [CODEX_PROVIDER_FORK_TURN_ID]?: string;
};

/** Read server-only Codex turn identity retained during rollout normalization. */
export function getCodexProviderForkTurnId(message: Message): string | null {
  return (
    (message as MessageWithCodexForkTurnId)[CODEX_PROVIDER_FORK_TURN_ID] ?? null
  );
}

export function attachCodexProviderForkTurnId(
  message: Message,
  turnId: string | null,
): void {
  if (!turnId) return;
  Object.defineProperty(message, CODEX_PROVIDER_FORK_TURN_ID, {
    configurable: false,
    enumerable: false,
    value: turnId,
    writable: false,
  });
}
