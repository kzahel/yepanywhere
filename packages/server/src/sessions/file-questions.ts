import { readClaudeAskQuestions } from "./claude-ask-questions.js";
import { readCodexAsyncQuestions } from "./codex-async-questions.js";
import type { QuestionSummary } from "./open-question-scan.js";
import type { ProviderCatalogFamily } from "./provider-catalog-family.js";

/** Reads the open questions at the end of one saved transcript. */
export type FileQuestionReader = (
  filePath: string,
) => Promise<QuestionSummary | undefined>;

/**
 * The families whose catalog rows get their questions from the transcript at
 * their path. An Antigravity row's path is a database, so its adapter reads
 * the log itself.
 */
export function fileQuestionReader(
  family: ProviderCatalogFamily,
): FileQuestionReader | undefined {
  if (family === "codex") return readCodexAsyncQuestions;
  if (family === "claude") return readClaudeAskQuestions;
  return undefined;
}
