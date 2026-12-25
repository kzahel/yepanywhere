import {
  type CodexSessionEntry,
  parseCodexSessionEntry,
} from "@yep-anywhere/shared";
import {
  parseYaAskBlocks,
  YA_ASK_MARKER,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  parseYaDoneBlocks,
  YA_DONE_MARKER,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import { isCompressedCodexRolloutPath } from "../utils/codexRolloutFiles.js";
import {
  codexUserMessageEventText,
  isCodexUserMessageEventEntry,
} from "./codex-user-turn-provenance.js";
import {
  getCodexAssistantText,
  getCodexAsyncAgentMessageItem,
} from "./codex-agent-message-item.js";
import { readCodexSessionMeta } from "./codex-rollout-lineage.js";
import {
  estimateQuestionBytes,
  OpenQuestionScan,
  QUESTION_PREVIEW_BYTES,
  type QuestionSummary,
} from "./open-question-scan.js";
import { createTailPointQuery, readTranscriptTail } from "./transcript-tail.js";

/** Codex's own async questions first, then the ones the text asks. */
function observeMessage(
  scan: OpenQuestionScan,
  entry: CodexSessionEntry,
): void {
  const native = getCodexAsyncAgentMessageItem(entry);
  const message = getCodexAssistantText(entry);
  const id = native?.id ?? message?.id;
  if (!id) return;
  const joined = message ? message.texts.join("\n") : undefined;
  scan.message({
    id,
    timestamp: entry.timestamp,
    questions: [
      ...(native?.questions?.map(({ title }) => ({ title })) ?? []),
      ...(joined ? parseYaAskBlocks(joined) : []),
    ],
    done: joined ? parseYaDoneBlocks(joined) : undefined,
  });
}

const previews = createTailPointQuery<QuestionSummary>({
  name: "codex-open-questions",
  maxRetainedBytes: 8 * 1024 * 1024,
  estimateBytes: estimateQuestionBytes,
  compute: async (filePath, size) => {
    const meta = await readCodexSessionMeta(filePath);
    const { lines, startOmitted } = await readTranscriptTail(
      filePath,
      size,
      QUESTION_PREVIEW_BYTES,
    );
    const scan = new OpenQuestionScan();
    for (let index = lines.length - 1; index >= 0 && !scan.done; index--) {
      const line = lines[index]!;
      if (
        !line.includes('"item_completed"') &&
        !line.includes('"user_message"') &&
        !line.includes(YA_ASK_MARKER) &&
        !line.includes(YA_DONE_MARKER)
      )
        continue;
      const entry = parseCodexSessionEntry(line);
      if (!entry) continue;
      if (isCodexUserMessageEventEntry(entry))
        scan.userTurn(codexUserMessageEventText(entry));
      else observeMessage(scan, entry);
    }
    return scan.result(startOmitted || Boolean(meta.payload.history_base));
  },
});

export async function readCodexAsyncQuestions(
  filePath: string,
): Promise<QuestionSummary | undefined> {
  if (isCompressedCodexRolloutPath(filePath)) return undefined;
  return previews(filePath);
}
