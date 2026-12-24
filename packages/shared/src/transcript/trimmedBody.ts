import { isRecord } from "../plain-record.js";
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

/**
 * Whether trimming may have left `kept` of the tool input `full`: every value
 * is the same, or was cut to its start or emptied. False where a tool's own
 * reduction leaves too little to tell, such as only the headers of a patch.
 */
export function mayBeTrimmedInput(kept: unknown, full: unknown): boolean {
  if (Object.is(kept, full)) return true;
  if (typeof kept === "string" && typeof full === "string")
    return (
      kept === "" ||
      (kept.endsWith(OMITTED_TEXT) &&
        full.startsWith(kept.slice(0, -OMITTED_TEXT.length)))
    );
  if (Array.isArray(kept) && Array.isArray(full))
    return (
      kept.length === 0 ||
      (kept.length === full.length &&
        kept.every((item, index) => mayBeTrimmedInput(item, full[index])))
    );
  if (!isRecord(kept) || !isRecord(full)) return false;
  const fields = Object.keys(kept);
  return (
    fields.length === Object.keys(full).length &&
    fields.every(
      (field) =>
        Object.hasOwn(full, field) &&
        mayBeTrimmedInput(kept[field], full[field]),
    )
  );
}
