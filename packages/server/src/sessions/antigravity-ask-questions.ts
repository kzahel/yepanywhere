import { stat } from "node:fs/promises";
import {
  parseYaAskBlocks,
  askFingerprint,
  YA_ASK_MARKER,
  yaAskTitle,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  parseYaDoneBlocks,
  YA_DONE_MARKER,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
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
import {
  createTailPointQuery,
  readLinesBackward,
  readTranscriptTail,
  TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
} from "./transcript-tail.js";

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
      [YA_ASK_MARKER, YA_DONE_MARKER],
    );
    const conversationId = conversationOf(logPath);
    const scan = new OpenQuestionScan();
    for (let index = lines.length - 1; index >= 0 && !scan.done; index--) {
      const line = lines[index]!;
      if (
        !line.includes(YA_ASK_MARKER) &&
        !line.includes(YA_DONE_MARKER) &&
        !line.includes('"USER_INPUT"')
      )
        continue;
      const record = parseAntigravityLogRecord(line);
      if ("unknown" in record) continue;
      if (record.type === "USER_INPUT") scan.userTurn(record.text);
      else if (record.type === "PLANNER_RESPONSE" && record.content)
        scan.message({
          id: antigravityStepMessageId(conversationId, record.step, "text"),
          timestamp: record.createdAt,
          questions: parseYaAskBlocks(record.content).map((ask) => ({
            ...ask,
            // As the client names one that has no words of its own.
            askFingerprint: askFingerprint({ ...ask, title: yaAskTitle(ask) }),
          })),
          done: parseYaDoneBlocks(record.content),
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

/**
 * What the planner step of a log asked first, whether or not it is still open.
 * Undefined when the step is not near the log's end or asks nothing.
 */
export async function readAntigravityAskTitle(
  scope: string,
  conversationId: string,
  step: number,
): Promise<string | undefined> {
  const log = await resolvePhysicalBrainTranscriptPath(
    scope,
    conversationId,
    "transcript_full.jsonl",
  );
  if (log.status !== "ok") return undefined;
  const { size } = await stat(log.physicalTranscript);
  for await (const { lines } of readLinesBackward(log.physicalTranscript, {
    endByte: size,
    maxBytes: TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
  }))
    for (const line of lines) {
      if (!line.includes(YA_ASK_MARKER)) continue;
      const record = parseAntigravityLogRecord(line);
      if (
        "unknown" in record ||
        record.type !== "PLANNER_RESPONSE" ||
        record.step !== step
      )
        continue;
      const [ask] = parseYaAskBlocks(record.content ?? "");
      return ask && yaAskTitle(ask);
    }
  return undefined;
}
