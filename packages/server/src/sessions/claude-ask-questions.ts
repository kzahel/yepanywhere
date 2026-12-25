import type { ClaudeSessionEntry } from "@yep-anywhere/shared";
import type { SessionSummary } from "../supervisor/types.js";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import { isTaskNotificationMessage } from "@yep-anywhere/shared/transcript/parseTaskNotification";
import {
  YA_ASK_MARKER,
  yaAskBlocksInContent,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  YA_DONE_MARKER,
  yaDoneBlocksInContent,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import { convertClaudeMessage } from "./claude-message-conversion.js";
import { claudeMidTurnUserEntry } from "./conversation-rows.js";
import { visibleMessageText } from "./message-text.js";
import {
  estimateQuestionBytes,
  OpenQuestionScan,
  QUESTION_PREVIEW_BYTES,
  type QuestionSummary,
} from "./open-question-scan.js";
import { createTailPointQuery, readTranscriptTail } from "./transcript-tail.js";

/** Rows Claude writes as the user that are not the user speaking. */
const NOT_SPEECH = /^\s*(?:<local-command-|\[Request interrupted by user)/;

/** Which lines are worth parsing; quoted JSON in a string is escaped. */
function mayMatter(line: string): boolean {
  if (line.includes('"type":"tool_result"')) return false;
  return (
    line.includes(YA_ASK_MARKER) ||
    line.includes(YA_DONE_MARKER) ||
    line.includes('"type":"user"') ||
    line.includes('"queued_command"')
  );
}

function parseEntry(line: string): ClaudeSessionEntry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value))
      return undefined;
    return claudeMidTurnUserEntry(value) ?? (value as ClaudeSessionEntry);
  } catch {
    // A line still being written, or a damaged one.
    return undefined;
  }
}

function observe(scan: OpenQuestionScan, entry: ClaudeSessionEntry): void {
  if ("isSidechain" in entry && entry.isSidechain) return;
  if (entry.type !== "user" && entry.type !== "assistant") return;
  const message = convertClaudeMessage(entry, 0, new Set());
  const visible = visibleMessageText(message);
  if (!visible) return;
  if (visible.role === "assistant") {
    const content = message.message?.content ?? message.content;
    scan.message({
      id: visible.id,
      timestamp: visible.timestamp,
      questions: yaAskBlocksInContent(content),
      done: yaDoneBlocksInContent(content),
    });
    return;
  }
  if (
    isRealUserTurn(message) &&
    !isTaskNotificationMessage({ type: "user", content: visible.text }) &&
    !NOT_SPEECH.test(visible.text)
  )
    scan.userTurn(visible.text);
}

/** The `[YA-ASK]` questions still open near the end of a Claude transcript. */
export const readClaudeAskQuestions = createTailPointQuery<QuestionSummary>({
  name: "claude-open-questions",
  maxRetainedBytes: 4 * 1024 * 1024,
  estimateBytes: estimateQuestionBytes,
  compute: async (filePath, size) => {
    const { lines, startOmitted } = await readTranscriptTail(
      filePath,
      size,
      QUESTION_PREVIEW_BYTES,
      [YA_ASK_MARKER, YA_DONE_MARKER],
    );
    const scan = new OpenQuestionScan();
    for (let index = lines.length - 1; index >= 0 && !scan.done; index--) {
      const line = lines[index]!;
      if (!mayMatter(line)) continue;
      const entry = parseEntry(line);
      if (entry) observe(scan, entry);
    }
    return scan.result(startOmitted);
  },
});

/** Adds them to a summary, unless the file went away or changed meanwhile. */
export async function withAskQuestions(
  filePath: string,
  summary: SessionSummary | null,
): Promise<SessionSummary | null> {
  if (!summary) return null;
  const asyncQuestions = await readClaudeAskQuestions(filePath).catch(
    () => undefined,
  );
  return asyncQuestions ? { ...summary, asyncQuestions } : summary;
}
