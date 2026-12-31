import type { InputRequest } from "@yep-anywhere/shared";
import { requestQuestionKey } from "@yep-anywhere/shared/transcript/requestQuestions";
import { CoreApiError } from "./errors.js";
import type { RequestResponse } from "./session-control-contracts.js";

/**
 * The key of each question, or undefined where a caller of v0 must not answer:
 * a secret is only for the user to type, and a part that cannot be read might
 * be one.
 */
function answerableKeys({ toolInput }: InputRequest): string[] | undefined {
  const { questions } = (toolInput ?? {}) as { questions?: unknown };
  if (!Array.isArray(questions) || !questions.length) return undefined;
  const keys: string[] = [];
  for (const question of questions as unknown[]) {
    const key = requestQuestionKey(question);
    const { isSecret } = (question ?? {}) as { isSecret?: unknown };
    if (key === undefined || (isSecret !== undefined && isSecret !== false))
      return undefined;
    keys.push(key);
  }
  return keys;
}

/** Whether a caller of v0 may settle a request. */
export function canRespond(request: InputRequest): boolean {
  return (
    request.type === "tool-approval" || answerableKeys(request) !== undefined
  );
}

/** Refuses answers that would leave the session with a part unanswered. */
export function assertAnswers(
  request: InputRequest,
  { response, answers }: RequestResponse,
): void {
  const refuse = (message: string) => {
    throw new CoreApiError("invalid_request", message, 400);
  };
  if (request.type === "tool-approval" || response === "deny") {
    if (answers) refuse("Only an approved question takes answers");
    return;
  }
  const keys = answerableKeys(request) ?? [];
  const given = Object.keys(answers ?? {});
  if (
    !keys.length ||
    given.length !== new Set(keys).size ||
    given.some((key) => !keys.includes(key))
  )
    refuse(
      `Give one answer for each question, by these keys: ${JSON.stringify(keys)}`,
    );
}
