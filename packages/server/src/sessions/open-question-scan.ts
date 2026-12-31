import type { AppSessionSummary } from "@yep-anywhere/shared";
import {
  directAnswersInTurn,
  targetAnswerKey,
} from "@yep-anywhere/shared/transcript/askPointers";
import {
  collectQuoteReplies,
  quoteReplyKey,
} from "@yep-anywhere/shared/transcript/quoteReplies";
import {
  QUESTION_PREVIEW_TITLE_LIMIT,
  questionTurnText,
  type YaAskBlock,
  type YaAskMode,
  yaAskTitle,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import type { YaDoneBlock } from "@yep-anywhere/shared/transcript/yaDoneBlocks";

export type QuestionSummary = NonNullable<AppSessionSummary["asyncQuestions"]>;

/** Transcript bytes, from the end, that a question preview may read. */
export const QUESTION_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_QUESTIONS = 128;
const MAX_TURN_AGE = 32;

export const estimateQuestionBytes = (value: QuestionSummary) =>
  256 + JSON.stringify(value).length * 2;

interface AskingMessage {
  id: string;
  timestamp?: string;
  /** No mode for a harness's own asynchronous question. */
  questions: ReadonlyArray<{
    title: string;
    mode?: YaAskMode;
    askFingerprint?: string;
    /** The question of another session that this one passes on. */
    target?: YaAskBlock["target"];
  }>;
  /** Formal `[YA-DONE]` completion blocks in this message, in order. */
  done?: readonly YaDoneBlock[];
}

/**
 * The questions (and latest formal completion signal) still open near the end
 * of a transcript, whatever provider wrote it. The caller walks from the newest
 * record to the oldest and says what each one is; once `done`, older records
 * cannot matter.
 *
 * A quote reply answers the latest question with its title. A blocking
 * question is also answered by any later user turn, since the agent stopped
 * for the user and the user has spoken. A question passed on from another
 * session is answered when a note to this boss says that the user answered it.
 */
export class OpenQuestionScan {
  private readonly questions: QuestionSummary["questions"] = [];
  private readonly seen = new Set<string>();
  private readonly replies = new Set<string>();
  private readonly directAnswers = new Set<string>();
  private latestDone: QuestionSummary["latestDone"];
  private age = 0;
  private full = false;

  get done(): boolean {
    return this.full || this.age >= MAX_TURN_AGE;
  }

  userTurn(text: string): void {
    for (const key of directAnswersInTurn(text).keys())
      this.directAnswers.add(key);
    const prompt = questionTurnText(text);
    if (prompt === undefined) return;
    for (const key of collectQuoteReplies(prompt).keys()) this.replies.add(key);
    this.age += 1;
  }

  message({ id, timestamp, questions, done }: AskingMessage): void {
    const hasDone = Boolean(done?.length);
    if ((!questions.length && !hasDone) || this.seen.has(id)) return;
    this.seen.add(id);
    const askedAt =
      timestamp && Number.isFinite(Date.parse(timestamp))
        ? timestamp
        : undefined;
    if (hasDone && !this.latestDone) {
      const last = done![done!.length - 1]!;
      this.latestDone = {
        scope: last.scope,
        summary: last.summary,
        messageId: id,
        age: this.age,
        ...(askedAt ? { doneAt: askedAt } : {}),
      };
    }
    for (let index = questions.length - 1; index >= 0; index--) {
      const { title: asked, mode, askFingerprint, target } = questions[index]!;
      const answerKey = target && targetAnswerKey(target);
      if (answerKey && this.directAnswers.has(answerKey)) continue;
      if (asked && this.replies.delete(quoteReplyKey(asked))) continue;
      const title = yaAskTitle({ title: asked, target });
      if (mode === "blocking" && !target && this.age > 0) continue;
      this.questions.push({
        messageId: id,
        index,
        title: title.slice(0, QUESTION_PREVIEW_TITLE_LIMIT),
        age: this.age,
        ...(askedAt ? { askedAt } : {}),
        ...(mode ? { mode } : {}),
        ...(askFingerprint ? { askFingerprint } : {}),
      });
      if (this.questions.length === MAX_QUESTIONS) {
        this.full = true;
        return;
      }
    }
  }

  /** `startOmitted`: older records exist that the caller did not read. */
  result(startOmitted: boolean): QuestionSummary {
    return {
      questions: [...this.questions].reverse(),
      omitted: this.full || (startOmitted && this.age < MAX_TURN_AGE),
      ...(this.latestDone ? { latestDone: this.latestDone } : {}),
    };
  }
}
