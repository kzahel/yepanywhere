import type { ContentBlock, Message } from "./message.js";

/**
 * First 32 decoded bytes of a Claude thinking-block signature carry a small
 * protobuf header whose field 8 (wire type 2, tag byte 0x42) identifies the
 * block kind: length 9 + "narration" vs length 8 + "thinking".
 */
const NARRATION_PROTO_TAG = "\x42\x09narration";
const SIGNATURE_PREFIX_B64_CHARS = 48; // 36 decoded bytes

function decodeBase64PrefixToLatin1(b64: string): string | null {
  const prefix = b64.slice(0, SIGNATURE_PREFIX_B64_CHARS);
  if (prefix.length < 16) return null;
  // Trim to a 4-char base64 boundary so atob/Buffer never rejects truncation.
  const aligned = prefix.slice(0, prefix.length - (prefix.length % 4));
  if (!aligned) return null;
  try {
    if (typeof atob === "function") {
      return atob(aligned);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(aligned, "base64").toString("latin1");
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Returns true when a Claude thinking block's cryptographic signature carries
 * the API's server-generated "narration" block tag (as opposed to ordinary
 * "thinking"). Works identically on persisted JSONL and live SDK frames.
 */
export function hasClaudeNarrationSignature(signature: unknown): boolean {
  if (typeof signature !== "string" || signature.length < 16) {
    return false;
  }
  const decoded = decodeBase64PrefixToLatin1(signature);
  return decoded?.includes(NARRATION_PROTO_TAG) ?? false;
}

/**
 * Detects a Claude mid-turn progress summary ("narration") block.
 *
 * The Anthropic API emits these as `type: "thinking"` content blocks right
 * ahead of tool calls after sustained tool stretches; Claude Code TUI surfaces
 * them as agent prose with a muted `· summary` marker. Ordinary assistant
 * `type: "text"` blocks (mid-turn or final) and regular `type: "thinking"`
 * blocks return false.
 */
export function isClaudeNarrationBlock(
  msg:
    | Pick<Message, "staysIfReplyIsCut" | "narration_block_indexes">
    | Record<string, unknown>,
  block: ContentBlock | Record<string, unknown>,
  blockIndex: number,
): boolean {
  if (!block || typeof block !== "object" || block.type !== "thinking") {
    return false;
  }
  if (msg.staysIfReplyIsCut === true) {
    return true;
  }
  const indexes = msg.narration_block_indexes;
  if (Array.isArray(indexes) && indexes.includes(blockIndex)) {
    return true;
  }
  return hasClaudeNarrationSignature(
    (block as { signature?: unknown }).signature,
  );
}
