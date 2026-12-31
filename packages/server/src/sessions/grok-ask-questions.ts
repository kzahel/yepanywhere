import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  askFingerprint,
  parseYaAskBlocks,
  YA_ASK_MARKER,
  yaAskTitle,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import {
  parseYaDoneBlocks,
  YA_DONE_MARKER,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import {
  estimateQuestionBytes,
  OpenQuestionScan,
  QUESTION_PREVIEW_BYTES,
  type QuestionSummary,
} from "./open-question-scan.js";
import { createTailPointQuery, readTranscriptTail } from "./transcript-tail.js";

const USER_QUERY_WRAPPER =
  /^\s*<user_query>\r?\n?([\s\S]*?)\r?\n?<\/user_query>\s*$/;
const SYNTHETIC_USER_PREFIX = /^\s*<(?:user_info|system-reminder)\b/i;

function extractContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function unwrapUserQuery(text: string): string {
  const match = USER_QUERY_WRAPPER.exec(text);
  return match ? match[1]! : text;
}

function isSyntheticGrokUserRow(
  record: Record<string, unknown>,
  rawText: string,
): boolean {
  if (
    typeof record.synthetic_reason === "string" &&
    record.synthetic_reason.length > 0
  ) {
    return true;
  }
  if (
    record.prompt_index === undefined &&
    SYNTHETIC_USER_PREFIX.test(rawText)
  ) {
    return true;
  }
  return false;
}

function nearestPromptIndex(
  lines: readonly string[],
  beforeIndex: number,
): number | undefined {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const candidate = lines[i]!;
    if (!candidate.includes('"prompt_index"')) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (
        parsed.type === "user" &&
        typeof parsed.prompt_index === "number" &&
        !parsed.synthetic_reason
      ) {
        return parsed.prompt_index;
      }
    } catch {
      // Ignore malformed line.
    }
  }
  return undefined;
}

function grokChatMessageId(
  record: Record<string, unknown>,
  line: string,
  promptIndex?: number,
): string {
  if (typeof record.uuid === "string" && record.uuid) return record.uuid;
  if (typeof record.id === "string" && record.id) return record.id;
  const hash = createHash("sha256").update(line).digest("hex").slice(0, 16);
  return promptIndex !== undefined
    ? `grok-chat-p${promptIndex}-${hash}`
    : `grok-chat-${hash}`;
}

const previews = createTailPointQuery<QuestionSummary>({
  name: "grok-open-questions",
  maxRetainedBytes: 1024 * 1024,
  estimateBytes: estimateQuestionBytes,
  compute: async (logPath, size) => {
    const { lines, startOmitted } = await readTranscriptTail(
      logPath,
      size,
      QUESTION_PREVIEW_BYTES,
      [YA_ASK_MARKER, YA_DONE_MARKER],
    );
    const scan = new OpenQuestionScan();
    for (let index = lines.length - 1; index >= 0 && !scan.done; index--) {
      const line = lines[index]!;
      if (
        !line.includes(YA_ASK_MARKER) &&
        !line.includes(YA_DONE_MARKER) &&
        !line.includes('"user"')
      ) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const record = parsed as Record<string, unknown>;
      if (record.type === "user") {
        const rawText = extractContentText(record.content);
        if (!rawText || isSyntheticGrokUserRow(record, rawText)) continue;
        scan.userTurn(unwrapUserQuery(rawText));
      } else if (record.type === "assistant") {
        const text = extractContentText(record.content);
        if (!text) continue;
        const promptIndex =
          typeof record.uuid === "string" || typeof record.id === "string"
            ? undefined
            : nearestPromptIndex(lines, index);
        scan.message({
          id: grokChatMessageId(record, line, promptIndex),
          timestamp:
            typeof record.timestamp === "string" ? record.timestamp : undefined,
          questions: parseYaAskBlocks(text).map((ask) => ({
            ...ask,
            // As the client names one that has no words of its own.
            askFingerprint: askFingerprint({ ...ask, title: yaAskTitle(ask) }),
          })),
          done: parseYaDoneBlocks(text),
        });
      }
    }
    return scan.result(startOmitted);
  },
});

/**
 * The `[YA-ASK]` questions and `[YA-DONE]` completion block still open near
 * the end of a Grok session's `chat_history.jsonl`.
 */
export async function readGrokAskQuestions(
  sessionDir: string,
): Promise<QuestionSummary | undefined> {
  return previews(join(sessionDir, "chat_history.jsonl")).catch(
    () => undefined,
  );
}
