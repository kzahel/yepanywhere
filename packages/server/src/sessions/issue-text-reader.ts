import { basename } from "node:path";
import {
  parseCodexSessionEntry,
  type ClaudeSessionEntry,
  type CodexSessionEntry,
  type SessionContentDiagnostic,
} from "@yep-anywhere/shared";
import { isCodexUserMessageEventEntry } from "./codex-user-turn-provenance.js";
import { tagCodexEntrySourceByteOffset } from "./codex-message-identity.js";
import { normalizeIssueEntries } from "./normalization.js";
import type { VisibleMessageText } from "./message-text.js";
import {
  readAppendSourceBatch,
  type AppendSourceSegment,
} from "./transcript-append-source.js";

export interface IssueReadSegment extends AppendSourceSegment {
  /** Identify this segment's Codex records by their ordinal, not their offset. */
  ordinal?: boolean;
}
export interface IssueReadOptions {
  cursor?: string;
  signal: AbortSignal;
  maxRecords?: number;
  /**
   * Read for what the session was asked instead of for search: with what the
   * user typed while Claude was working (an attachment row, with no display ID
   * here) and the latest compaction, without Claude's side chains or
   * diagnostics.
   */
  scope?: boolean;
}
export interface IssueTextBatch {
  messages: VisibleMessageText[];
  cursor: string;
  done: boolean;
  partial: boolean;
  /** The last record is still being written; it is read again later. */
  unfinished?: boolean;
  /** With `scope`: the last compaction read, and its summary if readable. */
  compaction?: { id: string; timestamp?: string; summary?: string };
  bytesRead: number;
  /** Cumulative malformed/oversized records, excluding an unfinished live tail. */
  recordErrors?: boolean;
  restarted?: boolean;
  diagnostics?: SessionContentDiagnostic[];
}

function decodeClaude(value: unknown): ClaudeSessionEntry {
  if (value === null || typeof value !== "object")
    throw new TypeError("Record is not a JSON object");
  return value as ClaudeSessionEntry;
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
const decodeCodex = (value: unknown) =>
  (value !== null &&
    typeof value === "object" &&
    parseCodexSessionEntry(value)) ||
  undefined;
/** A Codex user message is identified together with the records after it. */
const isCodexUserMessage = (entry: CodexSessionEntry) =>
  entry.type === "response_item" &&
  entry.payload.type === "message" &&
  entry.payload.role === "user";

/**
 * The visible-text projection over the append source, for issue references
 * and content search. The source cursor travels with the id of the last
 * message returned, which anchors a later batch's diagnostics.
 */
export async function readIssueTextBatch(
  provider: "claude" | "codex",
  segments: IssueReadSegment[],
  options: IssueReadOptions,
): Promise<IssueTextBatch> {
  let sourceCursor: string | undefined;
  let lastMessageId: string | undefined;
  let codexUserEvents = false;
  // A job that has not read yet stores no cursor; that is a start, not a restart.
  if (options.cursor) {
    try {
      const [source, id, events] = JSON.parse(options.cursor) as unknown[];
      codexUserEvents = events === true;
      if (typeof id === "string") lastMessageId = id;
      // Anything else is a cursor from an older layout: the source restarts it.
      sourceCursor = typeof source === "string" ? source : "";
    } catch {
      sourceCursor = "";
    }
  }
  const source = {
    cursor: sourceCursor,
    signal: options.signal,
    budget: { records: options.maxRecords },
  };
  const batch =
    provider === "codex"
      ? await readAppendSourceBatch<CodexSessionEntry>(segments, {
          ...source,
          decode: decodeCodex,
          holdBack: isCodexUserMessage,
        })
      : await readAppendSourceBatch<ClaudeSessionEntry>(segments, {
          ...source,
          decode: decodeClaude,
        });
  if (batch.reset) {
    lastMessageId = undefined;
    codexUserEvents = false;
  }
  let compaction: IssueTextBatch["compaction"];
  // `kept[i]` is how many of the first `i` records the projection reads.
  const entries: Array<ClaudeSessionEntry | CodexSessionEntry> = [];
  const kept = [0];
  for (const record of batch.records) {
    if (provider === "codex") {
      const entry = record.entry as CodexSessionEntry;
      codexUserEvents ||= isCodexUserMessageEventEntry(entry);
      if (options.scope && entry.type === "compacted")
        compaction = {
          id: `codex-compacted-${record.offset}`,
          timestamp: entry.timestamp,
          summary: entry.payload.message?.trim() || undefined,
        };
      entries.push(
        tagCodexEntrySourceByteOffset(
          entry,
          segments[record.segment]?.ordinal && "ordinal" in entry
            ? Number(entry.ordinal)
            : record.offset,
        ),
      );
    } else {
      const entry = record.entry as ClaudeSessionEntry;
      if (entry.type === "user" || entry.type === "assistant") {
        if (!options.scope || !entry.isSidechain) entries.push(entry);
      } else if (options.scope) {
        const typed = midTurnUserEntry(entry);
        if (typed) entries.push(typed);
      }
    }
    kept.push(entries.length);
  }
  const messages = normalizeIssueEntries(provider, entries, codexUserEvents);
  const anchors = new Map<number, string | undefined>();
  const skipped = options.scope ? [] : batch.diagnostics;
  const diagnostics = skipped.map((diagnostic) => {
    const path = segments[diagnostic.segment]?.path ?? "";
    // A held-back record may have been counted and then left for later.
    const count = kept[Math.min(diagnostic.recordIndex, kept.length - 1)] ?? 0;
    if (!anchors.has(count))
      anchors.set(
        count,
        normalizeIssueEntries(
          provider,
          entries.slice(0, count),
          codexUserEvents,
        ).at(-1)?.id ?? lastMessageId,
      );
    return {
      id: `${path}:${diagnostic.offset}`,
      message: `${basename(path)} at byte ${diagnostic.offset}: ${diagnostic.reason}`,
      sourcePath: path,
      byteOffset: diagnostic.offset,
      messageId: anchors.get(count),
    };
  });
  return {
    messages,
    cursor: JSON.stringify([
      batch.cursor,
      messages.at(-1)?.id ?? lastMessageId ?? null,
      ...(codexUserEvents ? [true] : []),
    ]),
    done: batch.done,
    partial: batch.recordErrors || batch.incomplete,
    unfinished: batch.incomplete,
    recordErrors: batch.recordErrors,
    bytesRead: batch.bytesRead,
    diagnostics,
    compaction,
    ...(batch.reset ? { restarted: true } : {}),
  };
}
