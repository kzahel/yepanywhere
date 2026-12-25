import type { getLogger } from "../../logging/logger.js";
import { asRecordValue, nonemptyString } from "./grok-acp-value-guards.js";
import type { StartSessionOptions } from "./types.js";

/**
 * Handle the two blocking xAI extension requests that correspond to YA's
 * existing pending-input surfaces. Unknown methods remain protocol errors
 * rather than receiving a success-shaped empty response.
 */
export async function handleExtensionMethod(
  method: string,
  params: Record<string, unknown>,
  options: StartSessionOptions,
  signal: AbortSignal,
  log: ReturnType<typeof getLogger>,
): Promise<Record<string, unknown>> {
  switch (method) {
    case "x.ai/ask_user_question":
      return handleAskUserQuestion(params, options, signal, log);
    case "x.ai/exit_plan_mode":
      return handleExitPlanMode(params, options, signal, log);
    default:
      throw new Error(`Unsupported Grok ACP extension method: ${method}`);
  }
}

async function handleAskUserQuestion(
  params: Record<string, unknown>,
  options: StartSessionOptions,
  signal: AbortSignal,
  log: ReturnType<typeof getLogger>,
): Promise<Record<string, unknown>> {
  const questions = grokQuestions(params.questions);
  if (signal.aborted || !options.onToolApproval || questions.length === 0) {
    return { outcome: "cancelled" };
  }

  try {
    const result = await options.onToolApproval(
      "AskUserQuestion",
      { questions },
      { signal },
    );
    if (result.behavior !== "allow") {
      return { outcome: "cancelled" };
    }
    return grokQuestionResponse(questions, result.updatedInput);
  } catch (error) {
    log.warn(
      { error },
      "Grok AskUserQuestion handling failed; cancelling request",
    );
    return { outcome: "cancelled" };
  }
}

function grokQuestions(value: unknown): Array<{
  question: string;
  header: string;
  options: Array<{
    label: string;
    description: string;
    preview?: string;
  }>;
  multiSelect: boolean;
}> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const question = asRecordValue(item);
    const text = nonemptyString(question?.question);
    if (!text) return [];
    const options = Array.isArray(question?.options)
      ? question.options.flatMap((item) => {
          const option = asRecordValue(item);
          const label = nonemptyString(option?.label);
          if (!label) return [];
          const preview = nonemptyString(option?.preview);
          return [
            {
              label,
              description: nonemptyString(option?.description) ?? "",
              ...(preview ? { preview } : {}),
            },
          ];
        })
      : [];
    return [
      {
        question: text,
        header: nonemptyString(question?.header) ?? `Question ${index + 1}`,
        options,
        multiSelect:
          question?.multiSelect === true || question?.multi_select === true,
      },
    ];
  });
}

function grokQuestionResponse(
  questions: ReturnType<typeof grokQuestions>,
  updatedInput: unknown,
): Record<string, unknown> {
  const answers = asRecordValue(asRecordValue(updatedInput)?.answers);
  const accepted: Record<string, string[]> = {};
  const annotations: Record<string, { notes?: string; preview?: string }> = {};

  for (const question of questions) {
    const rawAnswer = answers?.[question.question];
    const values = (Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer]).filter(
      (value): value is string =>
        typeof value === "string" && value.trim().length > 0,
    );
    if (values.length === 0) continue;

    const optionLabels = new Set(
      question.options.map((option) => option.label),
    );
    const selected = values.filter((value) => optionLabels.has(value));
    const notes = values
      .filter((value) => !optionLabels.has(value))
      .map((value) => value.trim());
    if (selected.length === 0 && notes.length > 0) {
      selected.push("Other");
    }
    if (selected.length > 0) {
      accepted[question.question] = selected;
    }

    const preview =
      question.multiSelect || selected.length !== 1
        ? undefined
        : question.options.find((option) => option.label === selected[0])
            ?.preview;
    if (notes.length > 0 || preview) {
      annotations[question.question] = {
        ...(preview ? { preview } : {}),
        ...(notes.length > 0 ? { notes: notes.join("\n") } : {}),
      };
    }
  }

  return {
    outcome: "accepted",
    answers: accepted,
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

async function handleExitPlanMode(
  params: Record<string, unknown>,
  options: StartSessionOptions,
  signal: AbortSignal,
  log: ReturnType<typeof getLogger>,
): Promise<Record<string, unknown>> {
  if (signal.aborted || !options.onToolApproval) {
    return { outcome: "cancelled" };
  }

  try {
    const result = await options.onToolApproval(
      "ExitPlanMode",
      { plan: nonemptyString(params.planContent) ?? "" },
      { signal },
    );
    if (result.behavior === "allow") {
      return { outcome: "approved" };
    }
    const feedback = result.message?.trim();
    return {
      outcome: "cancelled",
      ...(feedback && feedback !== "User denied permission"
        ? { feedback }
        : {}),
    };
  } catch (error) {
    log.warn(
      { error },
      "Grok ExitPlanMode handling failed; cancelling request",
    );
    return { outcome: "cancelled" };
  }
}
