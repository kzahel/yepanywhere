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
 * Whether trimming shortened this thinking block. The marker is the message's,
 * and a message can be marked for another block while a thought in it is whole.
 */
export function isThinkingCut({ thinking, signature }: ContentBlock): boolean {
  return (
    signature === undefined &&
    thinking?.endsWith(OMITTED_TEXT) === true &&
    thinking.length <= KEPT_THINKING_CHARS + OMITTED_TEXT.length &&
    // One less when the cut would have split a surrogate pair.
    thinking.length >= KEPT_THINKING_CHARS
  );
}
