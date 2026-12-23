import type { ContentBlock, Message } from "./message.js";
import { isBodyTrimmed, type TrimmedBodyMarker } from "./trimmedBody.js";
import type { TrimmedToolOutput } from "./trimmedToolOutput.js";

/** What a shortened `tool_use` input keeps, on the block's `_trimmedInput`. */
export interface TrimmedToolInput {
  /** `codexCallDigest` of the complete input. */
  codexCall?: string;
}

/**
 * Trim facts count only on a message the server marked as trimmed. Providers
 * pass unknown block fields through, so elsewhere they are provider data.
 */
export function trimmedInputFacts(
  message: object,
  block: ContentBlock,
): TrimmedToolInput | undefined {
  return isBodyTrimmed(message) ? block._trimmedInput : undefined;
}

/** Facts of a `tool_result` block, under the same rule as its input's. */
export function trimmedOutputFacts(
  message: object,
  block: ContentBlock,
): TrimmedToolOutput | undefined {
  return isBodyTrimmed(message) ? block._trimmedOutput : undefined;
}

/** Object spread drops the non-enumerable symbols server normalizers attach. */
export function copyWithPrivateMetadata<T extends object>(
  source: T,
  fields: object,
): T {
  const copy = { ...source, ...fields };
  for (const symbol of Object.getOwnPropertySymbols(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, symbol);
    if (descriptor && !descriptor.enumerable)
      Object.defineProperty(copy, symbol, descriptor);
  }
  return copy;
}

function withoutBlockFacts(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    if (!("_trimmedInput" in block) && !("_trimmedOutput" in block))
      return block;
    changed = true;
    const { _trimmedInput: _input, _trimmedOutput: _output, ...rest } = block;
    return rest;
  });
  return changed ? next : content;
}

/**
 * A provider's message without the fields that only this server's trimming may
 * set, or the message itself when it has none. Apply it where provider data
 * enters, so that a marker or fact seen later is known to be the server's.
 */
export function withoutTrimFacts<T extends object>(message: T): T {
  const { content, message: nested } = message as T & Partial<Message>;
  const nextContent = withoutBlockFacts(content);
  const nestedContent = nested?.content;
  const nextNested = withoutBlockFacts(nestedContent);
  if (
    !("_bodyTrimmed" in message) &&
    nextContent === content &&
    nextNested === nestedContent
  )
    return message;
  const copy = copyWithPrivateMetadata(message, {
    ...(nextContent === content ? {} : { content: nextContent }),
    ...(nextNested === nestedContent
      ? {}
      : { message: { ...nested, content: nextNested } }),
  });
  delete (copy as TrimmedBodyMarker)._bodyTrimmed;
  return copy;
}
