import {
  type ClaudeSessionEntry,
  type CodexSessionEntry,
  parseCodexSessionEntry,
} from "@yep-anywhere/shared";
import {
  normalizePiTimestamp,
  type PiSessionEntry,
} from "@yep-anywhere/shared/pi-schema";
import type { Message } from "../supervisor/types.js";
import { isCompactSummaryMessage } from "@yep-anywhere/shared/transcript/messageProjection";
import { convertClaudeMessage } from "./claude-message-conversion.js";
import { convertCodexEntries } from "./codex-entry-normalization.js";
import {
  CODEX_MESSAGE_SOURCE_BYTE_OFFSET,
  type MessageWithCodexSourceByteOffset,
  tagCodexEntrySourceByteOffset,
} from "./codex-message-identity.js";
import { isCodexUserMessageEventEntry } from "./codex-user-turn-provenance.js";
import type { IssueReadSegment } from "./issue-text-reader.js";
import { visibleMessageText } from "./message-text.js";
import {
  isPiCompaction,
  piAssistantExtraText,
  piEntry,
  piMessageId,
} from "./pi-transcript.js";
import {
  type AppendSourceBatch,
  readAppendSourceBatch,
} from "./transcript-append-source.js";

/**
 * A saved conversation read forward: what each side said, which tools ran and
 * where the harness compacted, each with its line in the transcript.
 */

export type ConversationRow = {
  /** Index into the batch's paths. */
  segment: number;
  /** Line in that file, from 1. */
  line: number;
} & (
  | {
      kind: "message";
      role: "user" | "assistant";
      id: string;
      timestamp?: string;
      text: string;
    }
  | { kind: "tool"; name: string }
  | { kind: "compaction"; timestamp?: string; summary?: string }
);

export interface ConversationRowQuery {
  cursor?: string;
  signal: AbortSignal;
}
export interface ConversationRowBatch {
  rows: ConversationRow[];
  /** The files the lines are in: a fork's ancestors, then its own. */
  paths: string[];
  cursor: string;
  /** Rows returned for earlier cursors are void. */
  restarted: boolean;
  /** Every finished record has been read. */
  done: boolean;
  /** The last record is still being written. */
  unfinished: boolean;
  /** A record has been skipped as damaged or too long. */
  skipped: boolean;
}

type Place = Pick<ConversationRow, "segment" | "line">;

function decodeObject<T>(value: unknown): T {
  if (value === null || typeof value !== "object")
    throw new TypeError("Record is not a JSON object");
  return value as T;
}

/** A message Claude took in mid-turn, as the user row it would have been. */
function midTurnUserEntry(value: unknown): ClaudeSessionEntry | undefined {
  const { type, uuid, timestamp, attachment } = value as {
    type?: unknown;
    uuid?: unknown;
    timestamp?: unknown;
    attachment?: Record<string, unknown>;
  };
  if (
    type !== "attachment" ||
    attachment?.type !== "queued_command" ||
    attachment.commandMode !== "prompt"
  )
    return undefined;
  return {
    type: "user",
    uuid: attachment.source_uuid ?? uuid,
    timestamp,
    message: { role: "user", content: attachment.prompt },
  } as ClaudeSessionEntry;
}

/** The text of a normalized message, then the tools it calls. */
function messageRows(message: Message, place: Place): ConversationRow[] {
  const rows: ConversationRow[] = [];
  const visible = visibleMessageText(message);
  if (visible?.role && visible.text.trim())
    rows.push({
      ...place,
      kind: "message",
      role: visible.role,
      id: visible.id,
      timestamp: visible.timestamp,
      text: visible.text,
    });
  const content = message.message?.content ?? message.content;
  if (Array.isArray(content))
    for (const block of content)
      if (block?.type === "tool_use" && typeof block.name === "string")
        rows.push({ ...place, kind: "tool", name: block.name });
  return rows;
}

function claudeRows(entry: ClaudeSessionEntry, place: Place) {
  const conversational = entry.type === "user" || entry.type === "assistant";
  const source = conversational ? entry : midTurnUserEntry(entry);
  if (!source || ("isSidechain" in source && source.isSidechain)) return [];
  const rows = messageRows(convertClaudeMessage(source, 0, new Set()), place);
  return rows.map(
    (row): ConversationRow =>
      row.kind === "message" &&
      row.role === "user" &&
      isCompactSummaryMessage({ type: "user", content: row.text })
        ? {
            ...place,
            kind: "compaction",
            timestamp: row.timestamp,
            summary: row.text.trim(),
          }
        : row,
  );
}

/** Codex pairs records, so a batch is normalized together and then placed. */
function codexRows(
  batch: AppendSourceBatch<CodexSessionEntry>,
  segments: readonly IssueReadSegment[],
  userEvents: boolean,
): ConversationRow[] {
  const places = new Map<number, Place & { entry: CodexSessionEntry }>();
  const entries = batch.records.map(({ entry, segment, offset, line }) => {
    // The identities these messages have wherever YA shows them.
    const position =
      segments[segment]?.ordinal && "ordinal" in entry
        ? Number(entry.ordinal)
        : offset;
    places.set(position, { segment, line: line ?? 0, entry });
    return tagCodexEntrySourceByteOffset(entry, position);
  });
  const rows: ConversationRow[] = [];
  for (const message of convertCodexEntries(entries, "", userEvents)) {
    const found = places.get(
      (message as MessageWithCodexSourceByteOffset)[
        CODEX_MESSAGE_SOURCE_BYTE_OFFSET
      ] ?? -1,
    );
    if (!found) continue;
    const { entry, ...place } = found;
    if (message.subtype === "compact_boundary")
      rows.push({
        ...place,
        kind: "compaction",
        timestamp: message.timestamp,
        // Newer versions save it encrypted and leave this empty.
        summary:
          (entry.type === "compacted" && entry.payload.message?.trim()) ||
          undefined,
      });
    else rows.push(...messageRows(message, place));
  }
  return rows;
}

function piRows(entry: PiSessionEntry, place: Place): ConversationRow[] {
  if (entry.type === "compaction")
    return [
      {
        ...place,
        kind: "compaction",
        timestamp: normalizePiTimestamp(entry.timestamp),
        summary: isPiCompaction(entry) ? entry.summary.trim() : undefined,
      },
    ];
  if (entry.type !== "message") return [];
  const { message } = entry;
  if (message?.role !== "user" && message?.role !== "assistant") return [];
  const extra =
    message.role === "assistant" ? piAssistantExtraText(message) : undefined;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const rows = messageRows(
    {
      type: message.role,
      uuid: piMessageId(entry.id, message),
      timestamp: normalizePiTimestamp(entry.timestamp, message.timestamp),
      content: extra ? [...blocks, extra] : message.content,
    } as Message,
    place,
  );
  for (const block of blocks)
    if (block?.type === "toolCall")
      rows.push({ ...place, kind: "tool", name: block.name });
  return rows;
}

export async function readConversationRows(
  provider: "claude" | "codex" | "pi",
  segments: readonly IssueReadSegment[],
  options: ConversationRowQuery,
): Promise<ConversationRowBatch> {
  // Whether Codex has said which user rows are the user's own, then the source.
  const known = options.cursor?.startsWith("+") ?? false;
  const source = {
    cursor: options.cursor?.slice(1),
    signal: options.signal,
  };
  const finish = (
    batch: AppendSourceBatch<unknown>,
    rows: ConversationRow[],
    userEvents = false,
  ): ConversationRowBatch => ({
    rows,
    paths: segments.map(({ path }) => path),
    cursor: `${userEvents ? "+" : "-"}${batch.cursor}`,
    restarted: batch.reset,
    done: batch.done,
    unfinished: batch.incomplete,
    skipped: batch.recordErrors,
  });
  if (provider === "codex") {
    const batch = await readAppendSourceBatch<CodexSessionEntry>(segments, {
      ...source,
      decode: (value) =>
        parseCodexSessionEntry(decodeObject(value)) ?? undefined,
      // A user row is told from harness context by the record after it.
      holdBack: (entry) =>
        entry.type === "response_item" &&
        entry.payload.type === "message" &&
        entry.payload.role === "user",
    });
    const userEvents =
      (known && !batch.reset) ||
      batch.records.some(({ entry }) => isCodexUserMessageEventEntry(entry));
    return finish(batch, codexRows(batch, segments, userEvents), userEvents);
  }
  const rowsOf =
    provider === "claude"
      ? (value: unknown, place: Place) =>
          claudeRows(value as ClaudeSessionEntry, place)
      : (value: unknown, place: Place) => {
          const entry = piEntry(value);
          return entry ? piRows(entry, place) : [];
        };
  const batch = await readAppendSourceBatch<unknown>(segments, {
    ...source,
    decode: (value) => decodeObject<unknown>(value),
  });
  return finish(
    batch,
    batch.records.flatMap(({ entry, segment, line }) =>
      rowsOf(entry, { segment, line: line ?? 0 }),
    ),
  );
}
