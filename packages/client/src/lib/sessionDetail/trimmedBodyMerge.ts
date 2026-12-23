import type { Message } from "../../types";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";

/**
 * Everything one trimming decision covers. These fields always travel together:
 * a result from one copy beside a marker or structured result from another
 * would describe a message no server ever sent.
 */
const BODY_FIELDS = [
  "content",
  "toolUse",
  "toolUseResult",
  "tool_use_result",
  "_projectPathLinks",
  "_bodyTrimmed",
] as const;

function messageBlocks(message: Message): unknown {
  return message.message?.content ?? message.content;
}

function blockShape(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const { type, id, tool_use_id } = block as Record<string, unknown>;
  return `${type}:${type === "tool_use" ? id : type === "tool_result" ? tool_use_id : ""}`;
}

/**
 * Trimming keeps every block and tool ID, so a copy with other blocks is a
 * different revision of the message (for example a live row that was still
 * growing), not a fuller one.
 */
function hasSameBlocks(left: Message, right: Message): boolean {
  const leftBlocks = messageBlocks(left);
  const rightBlocks = messageBlocks(right);
  if (!Array.isArray(leftBlocks) || !Array.isArray(rightBlocks)) {
    return typeof leftBlocks === typeof rightBlocks;
  }
  return (
    leftBlocks.length === rightBlocks.length &&
    leftBlocks.every(
      (block, index) => blockShape(block) === blockShape(rightBlocks[index]),
    )
  );
}

/** Whether an untrimmed copy has the whole body that `trimmed` lost. */
function completesBody(message: Message, trimmed: Message): boolean {
  return message._isStreaming !== true && hasSameBlocks(message, trimmed);
}

/**
 * Set on a row that was loaded trimmed and has since been completed, so that
 * what its body reveals is still known to be history.
 */
const LOADED_TRIMMED_FIELD = "_loadedTrimmed";

/** Whether this row first arrived without its body, complete now or not. */
export function wasLoadedTrimmed(message: Message): boolean {
  return isBodyTrimmed(message) || message[LOADED_TRIMMED_FIELD] === true;
}

/** `metadata` with every body field taken from `body`, including absences. */
export function withBodyOf(metadata: Message, body: Message): Message {
  if (metadata === body) return metadata;
  const merged: Message = { ...metadata };
  for (const field of BODY_FIELDS) {
    if (body[field] === undefined) delete merged[field];
    else Object.assign(merged, { [field]: body[field] });
  }
  if (metadata.message && metadata.message !== body.message) {
    const { content: _content, ...envelope } = metadata.message;
    merged.message =
      body.message?.content === undefined
        ? envelope
        : { ...envelope, content: body.message.content };
  } else if (body.message) {
    merged.message = body.message;
  }
  return merged;
}

function completeRow(metadata: Message, full: Message): Message {
  return { ...withBodyOf(metadata, full), [LOADED_TRIMMED_FIELD]: true };
}

function bodyLength(message: Message): number {
  return JSON.stringify([
    message.message?.content,
    ...BODY_FIELDS.map((field) => message[field]),
  ]).length;
}

/**
 * Settle which copy's body a by-ID merge keeps. `merged` already holds the
 * winning metadata; this only decides the body, and returns `merged` untouched
 * when neither copy was trimmed.
 */
export function mergeTrimmedBodies(
  existing: Message,
  incoming: Message,
  merged: Message,
  incomingSource: "sdk" | "jsonl",
): Message {
  const existingTrimmed = isBodyTrimmed(existing);
  const incomingTrimmed = isBodyTrimmed(incoming);
  if (!existingTrimmed && !incomingTrimmed) return merged;
  if (!incomingTrimmed) {
    // The durable copy is the message; a live one must first prove it covers it.
    const complete =
      incomingSource === "jsonl" || completesBody(incoming, existing);
    return complete
      ? completeRow(merged, incoming)
      : withBodyOf(merged, existing);
  }
  if (!existingTrimmed) {
    return withBodyOf(
      merged,
      completesBody(existing, incoming) ? existing : incoming,
    );
  }
  // How much each window trims varies (its newest thinking stays whole).
  return withBodyOf(
    merged,
    hasSameBlocks(existing, incoming) &&
      bodyLength(existing) > bodyLength(incoming)
      ? existing
      : incoming,
  );
}

/**
 * Fill a loaded trimmed row from a complete live or replayed copy of the same
 * message. Returns undefined when `incoming` completes nothing, so the caller
 * goes on with its ordinary replay rules.
 *
 * `matchToolIds` is for a provider whose live tool messages carry neither the
 * durable message ID nor a timestamp, but do carry its own tool call ID.
 */
export function completeTrimmedMessage(
  messages: Message[],
  incoming: Message,
  matchToolIds: boolean,
): Message[] | undefined {
  if (incoming._isStreaming === true || isBodyTrimmed(incoming)) return;
  const id = getMessageId(incoming);
  const identity = matchToolIds ? trimmedBodyIdentity(incoming) : undefined;
  const toolKey = identity?.hasToolId ? identity.key : undefined;
  if (!id && !toolKey) return;
  const index = messages.findIndex(
    (message) =>
      isBodyTrimmed(message) &&
      ((id && getMessageId(message) === id) ||
        (toolKey && trimmedBodyIdentity(message).key === toolKey)),
  );
  const trimmed = messages[index];
  if (!trimmed || !completesBody(incoming, trimmed)) return;
  const next = [...messages];
  next[index] = completeRow(trimmed, incoming);
  return next;
}

/**
 * A replacement window drops the rows it replaces. Bodies already loaded for
 * messages it still holds must survive that, or reconnecting would make an
 * expanded turn lose its content.
 */
export function keepLoadedBodies(
  previous: readonly Message[],
  replacement: Message[],
): Message[] {
  if (
    !replacement.some(isBodyTrimmed) &&
    !previous.some((message) => wasLoadedTrimmed(message))
  ) {
    return replacement;
  }
  const previousById = new Map(
    previous.map((message) => [getMessageId(message), message]),
  );
  return replacement.map((message) => {
    const loaded = previousById.get(getMessageId(message));
    if (!loaded) return message;
    const merged = mergeTrimmedBodies(loaded, message, message, "jsonl");
    return wasLoadedTrimmed(loaded) && !wasLoadedTrimmed(merged)
      ? completeRow(merged, merged)
      : merged;
  });
}

/** Replace the bodies of loaded trimmed rows, in place and only by ID. */
export function hydrateTrimmedMessages(
  messages: Message[],
  complete: readonly Message[],
): Message[] {
  const completeById = new Map(
    complete
      .filter((message) => !isBodyTrimmed(message))
      .map((message) => [getMessageId(message), message]),
  );
  let changed = false;
  const next = messages.map((message) => {
    const full = isBodyTrimmed(message)
      ? completeById.get(getMessageId(message))
      : undefined;
    if (!full) return message;
    changed = true;
    return completeRow(message, full);
  });
  return changed ? next : messages;
}

export function trimmedMessageIds(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => {
    const id = isBodyTrimmed(message) ? getMessageId(message) : "";
    return id ? [id] : [];
  });
}

/**
 * What a trimmed message still says about its identity: block kinds, tool IDs
 * and prose. Used where rows with different IDs are matched by content.
 */
export function trimmedBodyIdentity(message: Message): {
  key: string;
  hasToolId: boolean;
} {
  const content = messageBlocks(message);
  const blocks = Array.isArray(content) ? content : [content];
  let hasToolId = false;
  const parts = blocks.map((block) => {
    if (typeof block === "string") return `text:${block}`;
    const shape = blockShape(block);
    if (shape.startsWith("tool_")) hasToolId = true;
    const text = (block as { text?: unknown } | null | undefined)?.text;
    return typeof text === "string" ? `${shape}${text}` : shape;
  });
  return { key: `${message.type}|${parts.join("|")}`, hasToolId };
}
