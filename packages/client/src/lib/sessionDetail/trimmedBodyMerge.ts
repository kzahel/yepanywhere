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
function withBodyOf(metadata: Message, body: Message): Message {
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

/**
 * Whether trimming took nothing from `kept`, a block of the same message. The
 * server also annotates blocks, and which one shows the current task list
 * depends on the page it read, so neither counts.
 */
function saysTheSame(kept: unknown, complete: unknown): boolean {
  const text = (block: unknown) =>
    JSON.stringify(
      Object.entries(block ?? {}).filter(([field]) => !field.startsWith("_")),
      (field, value) => (field === "_taskSnapshot" ? undefined : value),
    );
  return kept === complete || text(kept) === text(complete);
}

function fillBlocks(
  kept: unknown,
  complete: unknown,
  keepsStructured: boolean,
): unknown {
  if (!Array.isArray(kept) || !Array.isArray(complete)) return complete;
  return complete.map((block, index) =>
    saysTheSame(kept[index], block) &&
    (keepsStructured || block?.type !== "tool_result")
      ? kept[index]
      : block,
  );
}

/**
 * Hydration renders a message from the page the server found it on, where its
 * prose can cite fewer sources than the window the reader is looking at. So it
 * supplies the blocks that lost something, and the others stay as they are.
 */
function fillOmittedBlocks(row: Message, complete: Message): Message {
  if (!hasSameBlocks(row, complete)) return completeRow(row, complete);
  // An edit's short result text stays whole while its patch is left out.
  const keepsStructured =
    saysTheSame(row.toolUseResult, complete.toolUseResult) &&
    saysTheSame(row.tool_use_result, complete.tool_use_result);
  const nested = fillBlocks(
    row.message?.content,
    complete.message?.content,
    keepsStructured,
  );
  const content = fillBlocks(row.content, complete.content, keepsStructured);
  const shown = Array.isArray(nested) ? nested : content;
  const keepsResults =
    Array.isArray(shown) &&
    shown.every(
      (block, index) =>
        block?.type !== "tool_result" ||
        block === (messageBlocks(row) as unknown[])[index],
    );
  const { toolUseResult, tool_use_result } = keepsResults ? row : complete;
  return completeRow(row, {
    ...complete,
    content: content as Message["content"],
    ...(complete.message
      ? {
          message: {
            ...complete.message,
            content: nested as Message["content"],
          },
        }
      : {}),
    toolUseResult,
    tool_use_result,
    _projectPathLinks: row._projectPathLinks,
  });
}

/** Fill the bodies of loaded trimmed rows, in place and only by ID. */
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
    return fillOmittedBlocks(message, full);
  });
  return changed ? next : messages;
}

export function trimmedMessageIds(messages: readonly Message[]): string[] {
  return messages.flatMap((message) => {
    const id = isBodyTrimmed(message) ? getMessageId(message) : "";
    return id ? [id] : [];
  });
}
