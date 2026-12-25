import { open, stat } from "node:fs/promises";
import type { AppSessionSummary } from "@yep-anywhere/shared";
import { parseCodexSessionEntry } from "@yep-anywhere/shared";
import {
  collectQuoteReplies,
  quoteReplyKey,
} from "@yep-anywhere/shared/transcript/quoteReplies";
import { SourceVersionedSingleFlight } from "../lib/sourceVersionedSingleFlight.js";
import { isCompressedCodexRolloutPath } from "../utils/codexRolloutFiles.js";
import {
  codexUserMessageEventText,
  isCodexUserMessageEventEntry,
} from "./codex-user-turn-provenance.js";
import { getCodexAsyncAgentMessageItem } from "./codex-agent-message-item.js";
import { readCodexSessionMeta } from "./codex-rollout-lineage.js";

type QuestionSummary = NonNullable<AppSessionSummary["asyncQuestions"]>;
const CODEX_QUESTION_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_QUESTIONS = 128;
const MAX_TURN_AGE = 32;
const previews = new SourceVersionedSingleFlight<string, QuestionSummary>({
  maxRetainedBytes: 8 * 1024 * 1024,
  estimateBytes: (value) => 256 + JSON.stringify(value).length * 2,
});

function version(stats: Awaited<ReturnType<typeof stat>>): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

async function readRolloutRange(
  filePath: string,
  start: number,
  end: number,
): Promise<string> {
  const file = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        buffer.length - offset,
        start + offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await file.close();
  }
}

/** Newest first; a reply answers the latest question that has its title. */
function addUnansweredQuestions(
  message: { id: string; questions: ReadonlyArray<{ title: string }> },
  asked: { timestamp: string; age: number },
  replies: Set<string>,
  questions: QuestionSummary["questions"],
): void {
  const askedAt = Number.isFinite(Date.parse(asked.timestamp))
    ? asked.timestamp
    : undefined;
  for (let index = message.questions.length - 1; index >= 0; index--) {
    const question = message.questions[index]!;
    if (replies.delete(quoteReplyKey(question.title))) continue;
    questions.push({
      messageId: message.id,
      index,
      title: question.title.slice(0, 320),
      age: asked.age,
      ...(askedAt ? { askedAt } : {}),
    });
    if (questions.length === MAX_QUESTIONS) return;
  }
}

/** Walks the rollout's lines back to the oldest turn a question is kept for. */
function collectOpenQuestions(
  lines: readonly string[],
  startOmitted: boolean,
): QuestionSummary {
  const questions: QuestionSummary["questions"] = [];
  const seen = new Set<string>();
  const replies = new Set<string>();
  let age = 0;
  let omitted = startOmitted;
  for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex--) {
    const line = lines[lineIndex]!;
    if (!line.includes('"item_completed"') && !line.includes('"user_message"'))
      continue;
    const entry = parseCodexSessionEntry(line);
    if (!entry) continue;
    if (isCodexUserMessageEventEntry(entry)) {
      for (const key of collectQuoteReplies(
        codexUserMessageEventText(entry),
      ).keys())
        replies.add(key);
      age += 1;
      if (age >= MAX_TURN_AGE) {
        omitted = false;
        break;
      }
    }
    const message = getCodexAsyncAgentMessageItem(entry);
    if (!message?.questions || seen.has(message.id)) continue;
    seen.add(message.id);
    addUnansweredQuestions(
      { id: message.id, questions: message.questions },
      { timestamp: entry.timestamp, age },
      replies,
      questions,
    );
    if (questions.length === MAX_QUESTIONS) {
      omitted = true;
      break;
    }
  }
  return { questions: questions.reverse(), omitted };
}

export async function readCodexAsyncQuestions(
  filePath: string,
): Promise<QuestionSummary | undefined> {
  if (isCompressedCodexRolloutPath(filePath)) return undefined;
  const stats = await stat(filePath);
  const result = await previews.run({
    // Callers reach one rollout through different spellings (a symlinked
    // sessions directory, /tmp vs /private/tmp); keying by file identity
    // lets them share one scan per version instead of each rereading it.
    key: `${stats.dev}:${stats.ino}`,
    sourceVersion: version(stats),
    isCurrent: async (sourceVersion) =>
      version(await stat(filePath)) === sourceVersion,
    compute: async () => {
      const meta = await readCodexSessionMeta(filePath);
      const start = Math.max(
        0,
        Number(stats.size) - CODEX_QUESTION_PREVIEW_BYTES,
      );
      const text = await readRolloutRange(filePath, start, Number(stats.size));
      const lines = text.split("\n");
      if (start > 0) lines.shift();
      return collectOpenQuestions(
        lines,
        start > 0 || Boolean(meta.payload.history_base),
      );
    },
  });
  return result.status === "stale" ? undefined : result.value;
}
