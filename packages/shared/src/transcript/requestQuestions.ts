/**
 * What an answer to one question of a harness's request is filed under: its id,
 * or its text if it has none. Undefined when it has neither to answer by.
 */
export function requestQuestionKey(question: unknown): string | undefined {
  if (!question || typeof question !== "object") return undefined;
  const { id, question: text } = question as Record<string, unknown>;
  return [id, text].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
}
