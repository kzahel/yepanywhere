import { isRecord } from "@yep-anywhere/shared";
import {
  type AntigravityAskQuestionItem,
  type AntigravityAskQuestionOutcome,
  formatAntigravityAskQuestionOutput,
} from "../../sessions/antigravity-ask-question.js";
import type { ToolApprovalResult } from "../types.js";
import type { StartSessionOptions } from "./types.js";

export interface ElicitationParams extends Record<string, unknown> {
  sessionId: string;
  toolCallId?: string;
  mode: "form";
  message?: string;
  requestedSchema: {
    type: "object";
    properties: Record<string, unknown>;
  };
}

export interface ElicitationChoice {
  value: string;
  label: string;
}

export interface ParsedElicitationQuestion {
  key: string;
  otherKey?: string;
  question: AntigravityAskQuestionItem;
  choices: ElicitationChoice[];
}

export interface ParsedElicitationForm {
  questions: ParsedElicitationQuestion[];
}

export const CANCELLED_ELICITATION = { action: "cancel" } as const;
export const DECLINED_ELICITATION = { action: "decline" } as const;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function extractChoices(schema: unknown): ElicitationChoice[] | null {
  if (!isRecord(schema)) return null;
  const rawChoices = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (rawChoices) {
    const choices: ElicitationChoice[] = [];
    for (const entry of rawChoices) {
      if (!isRecord(entry) || typeof entry.const !== "string") return null;
      choices.push({
        value: entry.const,
        label: nonEmptyString(entry.title) ?? entry.const,
      });
    }
    return choices;
  }
  if (Array.isArray(schema.enum)) {
    const choices: ElicitationChoice[] = [];
    for (const entry of schema.enum) {
      if (typeof entry !== "string") return null;
      choices.push({ value: entry, label: entry });
    }
    return choices;
  }
  return null;
}

function isPlainStringField(schema: unknown): boolean {
  return (
    isRecord(schema) &&
    schema.type === "string" &&
    !Array.isArray(schema.oneOf) &&
    !Array.isArray(schema.anyOf) &&
    !Array.isArray(schema.enum)
  );
}

/**
 * Parse an ACP `elicitation/create` form schema into YA's `AskUserQuestion`
 * input. Returns `null` when the schema uses unsupported field types so the
 * transport rejects it cleanly instead of mis-answering an unknown form.
 */
export function parseAntigravityElicitationForm(
  params: unknown,
): ParsedElicitationForm | null {
  if (!isRecord(params)) return null;
  if (typeof params.sessionId !== "string" || params.mode !== "form") {
    return null;
  }
  if (
    params.toolCallId !== undefined &&
    typeof params.toolCallId !== "string"
  ) {
    return null;
  }
  const schema = params.requestedSchema;
  if (
    !isRecord(schema) ||
    schema.type !== "object" ||
    !isRecord(schema.properties)
  ) {
    return null;
  }

  const properties = schema.properties;
  const keys = Object.keys(properties);
  if (keys.length === 0) return null;

  const pairedOtherKeys = new Set<string>();
  for (const key of keys) {
    if (key.endsWith("_other")) continue;
    const otherKey = `${key}_other`;
    if (otherKey in properties && isPlainStringField(properties[otherKey])) {
      pairedOtherKeys.add(otherKey);
    }
  }

  const primaryKeys = keys.filter((key) => !pairedOtherKeys.has(key));
  if (primaryKeys.length === 0) return null;

  const parsed: ParsedElicitationQuestion[] = [];
  for (let index = 0; index < primaryKeys.length; index++) {
    const key = primaryKeys[index]!;
    const prop = properties[key];
    if (!isRecord(prop)) return null;

    const otherKey = pairedOtherKeys.has(`${key}_other`)
      ? `${key}_other`
      : undefined;
    const questionText =
      nonEmptyString(prop.title) ?? nonEmptyString(prop.description) ?? key;
    const header = primaryKeys.length === 1 ? "Question" : `Q${index + 1}`;

    if (prop.type === "string") {
      const choices = extractChoices(prop);
      if (choices === null && !isPlainStringField(prop)) return null;
      const optionChoices = choices ?? [];
      parsed.push({
        key,
        otherKey,
        choices: optionChoices,
        question: {
          id: key,
          question: questionText,
          header,
          multiSelect: false,
          isOther: otherKey !== undefined || optionChoices.length === 0,
          options: optionChoices.map((choice) => ({
            label: choice.label,
            description: "",
          })),
        },
      });
    } else if (prop.type === "array") {
      const choices = extractChoices(prop.items);
      if (choices === null) return null;
      parsed.push({
        key,
        otherKey,
        choices,
        question: {
          id: key,
          question: questionText,
          header,
          multiSelect: true,
          isOther: otherKey !== undefined,
          options: choices.map((choice) => ({
            label: choice.label,
            description: "",
          })),
        },
      });
    } else {
      return null;
    }
  }

  return { questions: parsed };
}

/** Whether an inbound `elicitation/create` payload is a supported form request. */
export function isElicitationRequest(
  params: unknown,
): params is ElicitationParams {
  return parseAntigravityElicitationForm(params) !== null;
}

function extractAnswerMap(
  updatedInput: unknown,
): Record<string, string | string[]> | undefined {
  if (!isRecord(updatedInput) || !isRecord(updatedInput.answers)) {
    return undefined;
  }
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(updatedInput.answers)) {
    if (typeof value === "string") {
      result[key] = value;
    } else if (Array.isArray(value)) {
      const strings = value.filter(
        (entry): entry is string => typeof entry === "string",
      );
      result[key] = strings;
    }
  }
  return result;
}

function matchChoice(
  choices: readonly ElicitationChoice[],
  raw: string,
): ElicitationChoice | undefined {
  // Match displayed label first so numeric option labels (e.g. "2") are not
  // confused with another option's 1-based const value.
  return (
    choices.find((choice) => choice.label === raw) ??
    choices.find((choice) => choice.value === raw)
  );
}

/**
 * Convert YA's `AskUserQuestion` approval result into an ACP
 * `elicitation/create` response and display outcome for the live transcript.
 */
export function buildAntigravityElicitationReply(
  form: ParsedElicitationForm,
  result: ToolApprovalResult,
): {
  reply:
    | { action: "accept"; content: Record<string, string | string[]> }
    | typeof DECLINED_ELICITATION;
  outcome: AntigravityAskQuestionOutcome;
} {
  const displayQuestions = form.questions.map((entry) => entry.question);
  if (result.behavior !== "allow") {
    return {
      reply: DECLINED_ELICITATION,
      outcome: {
        answers: {},
        formattedText: formatAntigravityAskQuestionOutput(displayQuestions, {}),
      },
    };
  }

  const rawAnswers = extractAnswerMap(result.updatedInput) ?? {};
  const content: Record<string, string | string[]> = {};
  const displayAnswers: Record<string, string | string[]> = {};

  for (const entry of form.questions) {
    const raw = rawAnswers[entry.key] ?? rawAnswers[entry.question.question];
    const items = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (items.length === 0) continue;

    const matchedValues: string[] = [];
    const matchedLabels: string[] = [];
    const customValues: string[] = [];

    for (const item of items) {
      const choice = matchChoice(entry.choices, item);
      if (choice) {
        if (!matchedValues.includes(choice.value)) {
          matchedValues.push(choice.value);
          matchedLabels.push(choice.label);
        }
      } else {
        customValues.push(item);
      }
    }

    if (entry.question.multiSelect) {
      if (matchedValues.length > 0) {
        content[entry.key] = matchedValues;
      }
      if (customValues.length > 0 && entry.otherKey) {
        content[entry.otherKey] = customValues.join(", ");
      }
      const combinedDisplay = [
        ...matchedLabels,
        ...(entry.otherKey ? customValues : []),
      ];
      if (combinedDisplay.length > 0) {
        displayAnswers[entry.question.question] = combinedDisplay;
      }
    } else if (matchedValues.length > 0) {
      content[entry.key] = matchedValues[0]!;
      displayAnswers[entry.question.question] = matchedLabels[0]!;
    } else if (customValues.length > 0) {
      const writeIn = customValues.join(", ");
      if (entry.otherKey) {
        content[entry.otherKey] = writeIn;
        displayAnswers[entry.question.question] = writeIn;
      } else if (entry.choices.length === 0) {
        content[entry.key] = writeIn;
        displayAnswers[entry.question.question] = writeIn;
      }
    }
  }

  return {
    reply: { action: "accept", content },
    outcome: {
      answers: displayAnswers,
      formattedText: formatAntigravityAskQuestionOutput(
        displayQuestions,
        displayAnswers,
      ),
    },
  };
}

/**
 * Bridge an inbound ACP `session/request_permission` request through YA's
 * approval handler, respecting both session and request abort signals.
 */
export async function handleAntigravityPermission(
  params: Record<string, unknown>,
  options: StartSessionOptions,
  sessionSignal: AbortSignal,
  requestSignal: AbortSignal,
): Promise<unknown> {
  const cancelled = { outcome: { outcome: "cancelled" } };
  if (
    sessionSignal.aborted ||
    requestSignal.aborted ||
    !options.onToolApproval
  ) {
    return cancelled;
  }
  const tool = params.toolCall as {
    toolCallId: string;
    title?: string;
    rawInput?: unknown;
  };
  const choices = params.options as Array<{
    optionId: string;
    name: string;
    kind: string;
  }>;
  if (!tool || !Array.isArray(choices)) return cancelled;

  const controller = new AbortController();
  const abort = () => controller.abort();
  sessionSignal.addEventListener("abort", abort, { once: true });
  requestSignal.addEventListener("abort", abort, { once: true });
  try {
    const question = tool.toolCallId.startsWith("interaction_");
    const prompt = tool.title || "Choose an option";
    const result = await options.onToolApproval(
      question ? "AskUserQuestion" : tool.title || "Antigravity tool",
      question
        ? {
            questions: [
              {
                question: prompt,
                header: "Question",
                multiSelect: false,
                allowCustomAnswer: false,
                isOther: false,
                options: choices.map((choice) => ({
                  label: choice.name,
                  description: choice.name,
                })),
              },
            ],
          }
        : { ...tool, input: tool.rawInput },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return cancelled;
    let choice: (typeof choices)[number] | undefined;
    if (question && result.behavior === "allow") {
      const answers = (
        result.updatedInput as
          | { answers?: Record<string, string | string[]> }
          | undefined
      )?.answers;
      const answer = answers?.[prompt];
      const label = Array.isArray(answer) ? answer[0] : answer;
      choice = choices.find(
        (entry) => entry.name === label || entry.optionId === label,
      );
    } else if (!question) {
      // Never invent option IDs or expand Allow once to Allow always.
      choice = choices.find(
        (entry) =>
          entry.kind ===
          (result.behavior === "allow" ? "allow_once" : "reject_once"),
      );
    }
    return choice
      ? { outcome: { outcome: "selected", optionId: choice.optionId } }
      : cancelled;
  } finally {
    sessionSignal.removeEventListener("abort", abort);
    requestSignal.removeEventListener("abort", abort);
  }
}

/**
 * Bridge an inbound ACP `elicitation/create` request through YA's
 * `AskUserQuestion` approval flow, respecting both session and request abort
 * signals.
 */
export async function handleAntigravityElicitation(
  params: ElicitationParams,
  options: StartSessionOptions,
  sessionSignal: AbortSignal,
  requestSignal: AbortSignal,
  onOutcome?: (
    toolCallId: string,
    outcome: AntigravityAskQuestionOutcome,
  ) => void,
): Promise<unknown> {
  if (
    sessionSignal.aborted ||
    requestSignal.aborted ||
    !options.onToolApproval
  ) {
    return CANCELLED_ELICITATION;
  }
  const form = parseAntigravityElicitationForm(params);
  if (!form) return CANCELLED_ELICITATION;

  const controller = new AbortController();
  const abort = () => controller.abort();
  sessionSignal.addEventListener("abort", abort, { once: true });
  requestSignal.addEventListener("abort", abort, { once: true });
  try {
    const result = await options.onToolApproval(
      "AskUserQuestion",
      {
        questions: form.questions.map((entry) => entry.question),
      },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return CANCELLED_ELICITATION;
    const { reply, outcome } = buildAntigravityElicitationReply(form, result);
    if (params.toolCallId) {
      onOutcome?.(params.toolCallId, outcome);
    }
    return reply;
  } finally {
    sessionSignal.removeEventListener("abort", abort);
    requestSignal.removeEventListener("abort", abort);
  }
}
