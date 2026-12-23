import { isRecord } from "../plain-record.js";

/** Codex tools whose `message` to a child only the provider can read. */
const ENCRYPTED_MESSAGE_TOOLS = new Set([
  "spawn_agent",
  "send_message",
  "followup_task",
]);

/**
 * One Fernet token: version byte and timestamp give the prefix, and even the
 * shortest has 100 characters, two of them padding. Trimming may have cut it
 * short with "…".
 */
const FERNET_TOKEN = /^gAAAA[\w-]{93,}={0,2}…?$/;

/** Repeated projections of one record must return the same input object. */
const readable = new WeakMap<object, object>();

/**
 * The input of an agent call without a message that Codex encrypted. Rows,
 * tooltips, copied text, search and expanded views all start from this value.
 */
export function withoutEncryptedAgentText(
  toolName: string,
  input: unknown,
): unknown {
  if (
    !ENCRYPTED_MESSAGE_TOOLS.has(toolName) ||
    !isRecord(input) ||
    typeof input.message !== "string" ||
    !FERNET_TOKEN.test(input.message)
  )
    return input;
  const known = readable.get(input);
  if (known) return known;
  const { message: _message, ...next } = input;
  readable.set(input, next);
  return next;
}
