import {
  antigravityStepMessageId,
  parseAntigravityLogRecord,
  type AntigravityLogRecord,
} from "./antigravity-log-projection.js";
import { openPhysicalBrainTranscript } from "./antigravity-subagent-links.js";
import type { IssueReadOptions, IssueTextBatch } from "./issue-text-types.js";
import type { VisibleMessageText } from "./message-text.js";
import { readAppendSourceBatch } from "./transcript-append-source.js";

function visibleText(
  conversationId: string,
  record: AntigravityLogRecord,
): VisibleMessageText | undefined {
  const turn =
    record.type === "USER_INPUT"
      ? { role: "user" as const, text: record.text, part: undefined }
      : record.type === "PLANNER_RESPONSE"
        ? {
            role: "assistant" as const,
            text: record.content,
            part: "text" as const,
          }
        : undefined;
  return turn?.text
    ? {
        id: antigravityStepMessageId(conversationId, record.step, turn.part),
        role: turn.role,
        text: turn.text,
        timestamp: record.createdAt,
      }
    : undefined;
}

/** What the user and the agent wrote in one `agy` conversation's log. */
export async function readAntigravitySearchText(
  scope: string,
  conversationId: string,
  options: IssueReadOptions,
): Promise<IssueTextBatch> {
  const opened = await openPhysicalBrainTranscript(
    scope,
    conversationId,
    "transcript_full.jsonl",
  );
  if (opened.status !== "ok")
    throw new Error(`Antigravity log ${opened.status}`);
  await opened.handle.close();
  const batch = await readAppendSourceBatch<AntigravityLogRecord>(
    [{ path: opened.path }],
    {
      cursor: options.cursor,
      signal: options.signal,
      budget: { records: options.maxRecords },
      decode: (value) => {
        const record = parseAntigravityLogRecord(JSON.stringify(value));
        return "unknown" in record ? undefined : record;
      },
    },
  );
  return {
    messages: batch.records.flatMap(
      ({ entry }) => visibleText(conversationId, entry) ?? [],
    ),
    cursor: batch.cursor,
    done: batch.done,
    partial: batch.recordErrors || batch.incomplete,
    recordErrors: batch.recordErrors,
    bytesRead: batch.bytesRead,
    ...(batch.reset ? { restarted: true } : {}),
  };
}
