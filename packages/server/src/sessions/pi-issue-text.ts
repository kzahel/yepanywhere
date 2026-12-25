import { basename } from "node:path";
import type { IssueReadOptions, IssueTextBatch } from "./issue-text-reader.js";
import type { VisibleMessageText } from "./message-text.js";
import { piEntry, piVisibleText } from "./pi-transcript.js";
import { readAppendSourceBatch } from "./transcript-append-source.js";

/** Search physical native turns, preserving the display IDs of Pi's active branch. */
export async function readPiIssueTextBatch(
  path: string,
  options: IssueReadOptions,
): Promise<IssueTextBatch> {
  let sourceCursor: string | undefined;
  let lastMessageId: string | undefined;
  let lastUserId: string | undefined;
  if (options.cursor) {
    try {
      const [source, id, userId] = JSON.parse(options.cursor) as unknown[];
      sourceCursor = typeof source === "string" ? source : "";
      if (typeof id === "string") lastMessageId = id;
      if (typeof userId === "string") lastUserId = userId;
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

  if (batch.reset) lastMessageId = lastUserId = undefined;
  const messages: VisibleMessageText[] = [];
  const anchors = [lastMessageId];
  for (const { entry } of batch.records) {
    const visible = piVisibleText(entry);
    if (visible) {
      // An effort retry saves the prompt again under the same YA UUID, and
      // no other user message comes between the two copies.
      const typed = visible.role === "user";
      const resent = typed && visible.id === lastUserId;
      messages.push(resent ? { ...visible, resent } : visible);
      lastMessageId = visible.id;
      if (typed) lastUserId = visible.id;
    }
    anchors.push(lastMessageId);
  }
  return {
    messages,
    cursor: JSON.stringify([
      batch.cursor,
      lastMessageId ?? null,
      lastUserId ?? null,
    ]),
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
