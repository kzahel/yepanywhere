import type { ContentBlock } from "./message.js";
import { isBodyTrimmed } from "./trimmedBody.js";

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
