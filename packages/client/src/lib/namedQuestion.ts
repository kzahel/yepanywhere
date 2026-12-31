import type { AsyncQuestion } from "./asyncQuestions";
import type { SessionCollectionRecord } from "./clientSummaryCollections";

/** Longer words, which say what a question is about. */
const words = (text: string) =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu));

/** Of the shorter text's words, how many both have for one to be the other. */
const MIN_SHARE = 0.3;

/**
 * The open question of another session that this one is about, by its words: a
 * boss can pass a question on and leave out which one it is. Undefined where
 * none is alike, or two are equally so. The words are only a likeness, so this
 * can say what to show but not where to send an answer.
 */
export function findQuestionMeant(
  { title, askedAtMs = Infinity }: Pick<AsyncQuestion, "title" | "askedAtMs">,
  session: Pick<SessionCollectionRecord, "asyncQuestions"> | undefined,
): { messageId: string; index: number } | undefined {
  const mine = words(title);
  let best = 0;
  let found: { messageId: string; index: number } | undefined;
  for (const question of session?.asyncQuestions?.questions ?? []) {
    // The boss cannot have passed on what was not asked yet.
    if (Date.parse(question.askedAt ?? "") > askedAtMs) continue;
    const theirs = words(question.title);
    const fewer = Math.min(mine.size, theirs.size);
    const shared = [...theirs].filter((word) => mine.has(word)).length;
    if (!shared || shared < Math.min(2, fewer)) continue;
    const share = shared / fewer;
    if (share < MIN_SHARE || share < best) continue;
    const { messageId, index } = question;
    found = share > best ? { messageId, index } : undefined;
    best = share;
  }
  return found;
}
