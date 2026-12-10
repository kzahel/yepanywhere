/**
 * Single source of truth for unwrapping `agy`'s `USER_INPUT` wrapper format
 * (`<USER_REQUEST>\n...\n</USER_REQUEST>` plus optional `<ADDITIONAL_METADATA>`
 * and `<USER_SETTINGS_CHANGE>` trailers, and 192,000-byte clipped prompts).
 * Shared by `antigravity-log-projection.ts` and `antigravity-subagent-links.ts`.
 */

const ANTIGRAVITY_USER_OPEN = "<USER_REQUEST>\n";
const ANTIGRAVITY_USER_CLOSE = "\n</USER_REQUEST>";

/** The blocks observed after a request, each at most once. */
const USER_TRAILER =
  /^(?:\n<ADDITIONAL_METADATA>\n(?:(?!<\/?ADDITIONAL_METADATA>)[\s\S])*\n<\/ADDITIONAL_METADATA>)?(?:\n<USER_SETTINGS_CHANGE>\n(?:(?!<\/?USER_SETTINGS_CHANGE>)[\s\S])*\n<\/USER_SETTINGS_CHANGE>)?$/;

/**
 * How `agy` 1.5.13 and 1.5.14 end a prompt they clip in `transcript_full.jsonl`:
 * they keep the first 192,000 UTF-8 bytes of the wrapped request (cut at a
 * character boundary) and append this with the count of bytes dropped
 * (topics/antigravity-native-storage.md, "Clipped prompts").
 */
const ANTIGRAVITY_USER_CLIP_BYTES = 192_000;
const CLIP_MARK =
  /\n<truncated ([1-9]\d{0,15}) bytes>\n\nNOTE: The output was truncated because it was too long\. Use a more targeted query or a smaller range to get the information you need\.$/;

/** Compact `transcript.jsonl` middle-cut marker (`truncated_fields: ["content"]`). */
const COMPACT_TRUNCATION_MARK = /\n<truncated [1-9]\d{0,15} bytes>\n/;

const TRAILER_BLOCKS = ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"];

/**
 * The most that may follow a real close in a clipped record: the longest
 * trailer measured was 387 characters (metadata and settings blocks).
 */
const CLIP_TRAILER_CHARS = 512;

interface ParsedAntigravityUserRequest {
  text: string;
  /** `agy` kept only the start of this prompt: the bytes it dropped. */
  clipped?: number;
}

/**
 * Whether `rest`, what follows a closed request, is the start of the
 * observed trailer: whole blocks, then at most one cut inside a block.
 */
function trailerStart(rest: string): boolean {
  let at = 0;
  for (const name of TRAILER_BLOCKS) {
    const open = `\n<${name}>\n`;
    const close = `\n</${name}>`;
    const tail = rest.slice(at);
    if (open.startsWith(tail)) return true;
    if (!tail.startsWith(open)) continue;
    const end = tail.indexOf(close, open.length);
    const body = tail.slice(open.length, end < 0 ? undefined : end);
    if (body.includes(`<${name}>`) || body.includes(`</${name}>`)) return false;
    if (end < 0) return true;
    at += end + close.length;
  }
  return at === rest.length;
}

/** A prompt `agy` clipped at 192,000 bytes, in the measured form, or undefined. */
function clippedRequest(
  content: string,
): ParsedAntigravityUserRequest | undefined {
  const mark = CLIP_MARK.exec(content);
  if (!mark) return undefined;
  const kept = content.slice(0, mark.index);
  const bytes = Buffer.byteLength(kept, "utf8");
  if (
    !kept.startsWith(ANTIGRAVITY_USER_OPEN) ||
    bytes > ANTIGRAVITY_USER_CLIP_BYTES ||
    bytes < ANTIGRAVITY_USER_CLIP_BYTES - 3
  )
    return undefined;
  // The request closed before the cut (only its trailer was clipped) when
  // the last close is followed by no more than a trailer and reads as one;
  // any other close is part of the pasted text.
  const close = kept.lastIndexOf(ANTIGRAVITY_USER_CLOSE);
  const rest =
    close < 0 ? "" : kept.slice(close + ANTIGRAVITY_USER_CLOSE.length);
  if (
    close >= ANTIGRAVITY_USER_OPEN.length - 1 &&
    rest.length <= CLIP_TRAILER_CHARS &&
    trailerStart(rest)
  )
    return { text: kept.slice(ANTIGRAVITY_USER_OPEN.length, close) };
  // Cut inside the request, or inside its closing marker.
  let text = kept.slice(ANTIGRAVITY_USER_OPEN.length);
  for (let length = ANTIGRAVITY_USER_CLOSE.length - 1; length >= 2; length--)
    if (text.endsWith(ANTIGRAVITY_USER_CLOSE.slice(0, length))) {
      text = text.slice(0, -length);
      break;
    }
  return { text, clipped: Number(mark[1]) };
}

/**
 * Parse a wrapped `USER_INPUT` `content` string into the user's prompt text
 * (and optional `clipped` byte count), or `undefined` if it is not in the
 * observed `<USER_REQUEST>` form.
 */
export function parseAntigravityUserRequest(
  content: string,
): ParsedAntigravityUserRequest | undefined {
  const clip = clippedRequest(content);
  if (clip) return clip;
  const close = content.lastIndexOf(ANTIGRAVITY_USER_CLOSE);
  if (
    !content.startsWith(ANTIGRAVITY_USER_OPEN) ||
    close < ANTIGRAVITY_USER_OPEN.length - 1 ||
    !USER_TRAILER.test(content.slice(close + ANTIGRAVITY_USER_CLOSE.length))
  )
    return undefined;
  return {
    text: content.slice(
      ANTIGRAVITY_USER_OPEN.length,
      Math.max(close, ANTIGRAVITY_USER_OPEN.length),
    ),
  };
}

/**
 * True when `content` carries a compact `transcript.jsonl` middle truncation
 * marker (distinct from a 192,000-byte tail clip).
 */
export function hasCompactTruncationMarker(
  content: string | undefined,
): boolean {
  return typeof content === "string" && COMPACT_TRUNCATION_MARK.test(content);
}

/**
 * Match a logged `USER_INPUT.content` against the raw unwrapped `promptText`
 * submitted to `session/prompt`. Strictly unwraps `<USER_REQUEST>\n...` records
 * (including 192,000-byte clipped records via prefix match); keeps a plain
 * trimmed fallback only when `content` does not start with `<USER_REQUEST>\n`
 * so synthetic unwrapped fixtures remain supported.
 */
export function matchesAntigravityUserPrompt(
  recordContent: string | undefined,
  promptText: string,
): boolean {
  if (typeof recordContent !== "string") return false;
  const expected = promptText.trim();
  if (!expected) return false;
  if (!recordContent.startsWith(ANTIGRAVITY_USER_OPEN)) {
    return recordContent.trim() === expected;
  }
  const parsed = parseAntigravityUserRequest(recordContent);
  if (!parsed) return false;
  if (parsed.clipped !== undefined) {
    return parsed.text.length > 0 && promptText.startsWith(parsed.text);
  }
  return parsed.text.trim() === expected;
}
