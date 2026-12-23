import { isRecord } from "../plain-record.js";

/** Codex tools whose message to a child is recorded encrypted. */
const AGENT_MESSAGE_TOOLS = new Set([
  "spawn_agent",
  "send_message",
  "followup_task",
  "send_input",
]);

/** How every encrypted message starts, also when trimming shortened it. */
const ENCRYPTED_PREFIX = "gAAAA";

const isEncrypted = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith(ENCRYPTED_PREFIX);

/** Repeated projections of one record must return the same input object. */
const readable = new WeakMap<object, object>();

/**
 * The input of an agent call without fields only the provider can read. Rows,
 * tooltips, copied text, search and raw views all start from this value.
 */
export function withoutEncryptedAgentText(
  toolName: string,
  input: unknown,
): unknown {
  if (!AGENT_MESSAGE_TOOLS.has(toolName) || !isRecord(input)) return input;
  if (!Object.values(input).some(isEncrypted)) return input;
  const known = readable.get(input);
  if (known) return known;
  const next = Object.fromEntries(
    Object.entries(input).filter(([, value]) => !isEncrypted(value)),
  );
  readable.set(input, next);
  return next;
}
