import { basename } from "node:path";
import { normalizePiTimestamp } from "@yep-anywhere/shared/pi-schema";
import type { IssueReadOptions, IssueTextBatch } from "./issue-text-reader.js";
import { visibleMessageText, type VisibleMessageText } from "./message-text.js";
import { piAssistantExtraText, piEntry } from "./pi-transcript.js";
import { readAppendSourceBatch } from "./transcript-append-source.js";

/** Search physical native turns, preserving the display IDs of Pi's active branch. */
export async function readPiIssueTextBatch(
  path: string,
  options: IssueReadOptions,
): Promise<IssueTextBatch> {
  let sourceCursor: string | undefined;
  let lastMessageId: string | undefined;
  if (options.cursor) {
    try {
      const [source, id] = JSON.parse(options.cursor) as unknown[];
      sourceCursor = typeof source === "string" ? source : "";
      if (typeof id === "string") lastMessageId = id;
    } catch {
      sourceCursor = "";
    }
  }
  const batch = await readAppendSourceBatch([{ path }], {
    cursor: sourceCursor,
    signal: options.signal,
    budget: { records: options.maxRecords },
    decode(value) {
      if (value === null || typeof value !== "object")
        throw new TypeError("Record is not a JSON object");
      const entry = piEntry(value);
      return entry?.type === "message" ? entry : undefined;
    },
  });

  if (batch.reset) lastMessageId = undefined;
  const messages: VisibleMessageText[] = [];
  const anchors = [lastMessageId];
  for (const { entry } of batch.records) {
    const message = entry.message;
    if (message?.role === "user" || message?.role === "assistant") {
      const extra =
        message.role === "assistant"
          ? piAssistantExtraText(message)
          : undefined;
      const content = extra
        ? [...(Array.isArray(message.content) ? message.content : []), extra]
        : message.content;
      const visible = visibleMessageText({
        type: message.role,
        uuid:
          message.role === "assistant" &&
          typeof message.yaMessageId === "string" &&
          message.yaMessageId
            ? message.yaMessageId
            : entry.id,
        timestamp: normalizePiTimestamp(entry.timestamp, message.timestamp),
        content:
          message.role === "assistant" && !Array.isArray(content)
            ? undefined
            : content,
      });
      if (visible) {
        messages.push(visible);
        lastMessageId = visible.id;
      }
    }
    anchors.push(lastMessageId);
  }
  return {
    messages,
    cursor: JSON.stringify([batch.cursor, lastMessageId ?? null]),
    done: batch.done,
    partial: batch.recordErrors || batch.incomplete,
    recordErrors: batch.recordErrors,
    bytesRead: batch.bytesRead,
    diagnostics: batch.diagnostics.map(({ offset, reason, recordIndex }) => ({
      id: `${path}:${offset}`,
      message: `${basename(path)} at byte ${offset}: ${reason}`,
      sourcePath: path,
      byteOffset: offset,
      messageId: anchors[recordIndex],
    })),
    ...(batch.reset ? { restarted: true } : {}),
  };
}
