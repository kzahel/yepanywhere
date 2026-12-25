import {
  parseYaAskBlocks,
  YA_ASK_MARKER,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  antigravityStepMessageId,
  parseAntigravityLogRecord,
} from "./antigravity-log-projection.js";
import { resolvePhysicalBrainTranscriptPath } from "./antigravity-subagent-links.js";
import {
  estimateQuestionBytes,
  OpenQuestionScan,
  QUESTION_PREVIEW_BYTES,
  type QuestionSummary,
} from "./open-question-scan.js";
import { createTailPointQuery, readTranscriptTail } from "./transcript-tail.js";

/** `<store>/brain/<conversation>/.system_generated/logs/<file>` */
const conversationOf = (logPath: string) => logPath.split(/[\\/]/).at(-4)!;

const previews = createTailPointQuery<QuestionSummary>({
  name: "antigravity-open-questions",
  maxRetainedBytes: 1024 * 1024,
  estimateBytes: estimateQuestionBytes,
  compute: async (logPath, size) => {
    const { lines, startOmitted } = await readTranscriptTail(
      logPath,
      size,
      QUESTION_PREVIEW_BYTES,
      YA_ASK_MARKER,
    );
    const conversationId = conversationOf(logPath);
    const scan = new OpenQuestionScan();
    for (let index = lines.length - 1; index >= 0 && !scan.done; index--) {
      const line = lines[index]!;
      if (!line.includes(YA_ASK_MARKER) && !line.includes('"USER_INPUT"'))
        continue;
      const record = parseAntigravityLogRecord(line);
      if ("unknown" in record) continue;
      if (record.type === "USER_INPUT") scan.userTurn(record.text);
      else if (record.type === "PLANNER_RESPONSE" && record.content)
        scan.message({
          id: antigravityStepMessageId(conversationId, record.step, "text"),
          timestamp: record.createdAt,
          questions: parseYaAskBlocks(record.content),
        });
    }
    return scan.result(startOmitted);
  },
});

/**
 * The `[YA-ASK]` questions still open near the end of a conversation's log.
 * `scope` is the store's physical `conversations` directory. Undefined when
 * the log is missing, unreadable or changed during the read.
 */
export async function readAntigravityAskQuestions(
  scope: string,
  conversationId: string,
): Promise<QuestionSummary | undefined> {
  const log = await resolvePhysicalBrainTranscriptPath(
    scope,
    conversationId,
    "transcript_full.jsonl",
  );
  if (log.status !== "ok") return undefined;
  return previews(log.physicalTranscript).catch(() => undefined);
}
