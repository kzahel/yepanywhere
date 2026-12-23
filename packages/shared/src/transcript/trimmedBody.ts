import type { ContentBlock } from "./message.js";

/** Stands for omitted text: still non-empty, never mistaken for it. */
export const OMITTED_TEXT = "…";
/** Enough of an old thought to keep its row and prove it is not the whole. */
export const KEPT_THINKING_CHARS = 80;

/**
 * Set on a session-detail message whose hidden tool bodies or thinking text
 * were omitted from a Conversation View response. The complete message is
 * available from the session's message hydration route.
 */
export interface TrimmedBodyMarker {
  _bodyTrimmed?: true;
}

export function isBodyTrimmed(message: object): boolean {
  return (message as TrimmedBodyMarker)._bodyTrimmed === true;
}

/**
 * Whether trimming shortened this thinking block. It is marked itself because
 * its message can be marked for another block while the thought is whole, and
 * a cut one can be too short to tell.
 */
export function isThinkingCut(block: ContentBlock): boolean {
  return block._thinkingCut === true;
}
