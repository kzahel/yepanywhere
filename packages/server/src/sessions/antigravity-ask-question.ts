import { isRecord } from "@yep-anywhere/shared";

export interface AntigravityAskQuestionOption {
  label: string;
  description: string;
}

export interface AntigravityAskQuestionItem {
  id?: string;
  question: string;
  header: string;
  options: AntigravityAskQuestionOption[];
  multiSelect: boolean;
  isOther?: boolean;
}

export interface AntigravityNormalizedAskQuestionInput {
  questions: AntigravityAskQuestionItem[];
}

export interface AntigravityAskQuestionResult {
  questions: AntigravityAskQuestionItem[];
  answers: Record<string, string | string[]>;
}

export interface AntigravityAskQuestionOutcome {
  answers: Record<string, string | string[]>;
  formattedText: string;
}

const SKIPPED_TEXT = "User Skipped";

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

export function isAntigravityAskQuestionUpdate(update: {
  name?: string;
  title?: string;
}): boolean {
  return update.name === "ask_question" || update.title === "ask_question";
}

function parseQuestionList(rawQuestions: unknown): unknown[] | undefined {
  if (Array.isArray(rawQuestions)) return rawQuestions;
  if (typeof rawQuestions === "string") {
    const trimmed = rawQuestions.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function normalizeOptions(rawOptions: unknown): AntigravityAskQuestionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: AntigravityAskQuestionOption[] = [];
  for (const entry of rawOptions) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      options.push({ label: entry, description: "" });
    } else if (isRecord(entry)) {
      const label = nonEmptyString(entry.label);
      if (label) {
        options.push({
          label,
          description:
            typeof entry.description === "string" ? entry.description : "",
        });
      }
    }
  }
  return options;
}

/**
 * Normalize Antigravity's native `ask_question` tool input into YA's canonical
 * `AskUserQuestion` display input. Accepts both raw native items (`options:
 * string[]`, `is_multi_select`) and already-normalized items so live and replay
 * paths stay idempotent. Returns `undefined` when no valid questions exist.
 */
export function normalizeAntigravityAskQuestionInput(
  rawInput: unknown,
): AntigravityNormalizedAskQuestionInput | undefined {
  if (!isRecord(rawInput)) return undefined;
  const list = parseQuestionList(rawInput.questions);
  if (!list || list.length === 0) return undefined;

  const parsed: Array<{
    question: string;
    header?: string;
    options: AntigravityAskQuestionOption[];
    multiSelect: boolean;
  }> = [];

  for (const item of list) {
    if (!isRecord(item)) continue;
    const question = nonEmptyString(item.question);
    if (!question) continue;
    parsed.push({
      question,
      header: nonEmptyString(item.header),
      options: normalizeOptions(item.options),
      multiSelect: item.is_multi_select === true || item.multiSelect === true,
    });
  }

  if (parsed.length === 0) return undefined;

  return {
    questions: parsed.map((q, index) => ({
      question: q.question,
      header: q.header ?? (parsed.length === 1 ? "Question" : `Q${index + 1}`),
      options: q.options,
      multiSelect: q.multiSelect,
    })),
  };
}

/**
 * Split a comma-joined multi-select answer line back into individual answers.
 * Matches known option labels greedily first so options containing `", "` stay
 * intact, then preserves any remaining custom write-in text.
 */
function splitMultiSelectAnswer(
  rawValue: string,
  options: readonly AntigravityAskQuestionOption[],
): string[] {
  const remaining = rawValue.trim();
  if (!remaining) return [];
  const labels = options.map((opt) => opt.label).filter(Boolean);
  if (labels.length === 0) return [remaining];

  // Longest labels first so a shorter prefix option cannot split a longer one.
  const sortedLabels = [...labels].sort((a, b) => b.length - a.length);
  const parts: string[] = [];
  let cursor = remaining;

  while (cursor.length > 0) {
    const matched = sortedLabels.find(
      (label) => cursor === label || cursor.startsWith(`${label}, `),
    );
    if (matched) {
      parts.push(matched);
      cursor =
        cursor.length === matched.length
          ? ""
          : cursor.slice(matched.length + 2).trimStart();
      continue;
    }
    const comma = cursor.indexOf(", ");
    if (comma < 0) {
      parts.push(cursor);
      break;
    }
    const head = cursor.slice(0, comma).trim();
    const tail = cursor.slice(comma + 2).trimStart();
    // If the rest starts with a known option label, treat `head` as its own
    // custom entry; otherwise `cursor` is a custom write-in containing commas.
    if (
      sortedLabels.some(
        (label) => tail === label || tail.startsWith(`${label}, `),
      )
    ) {
      if (head) parts.push(head);
      cursor = tail;
    } else {
      parts.push(cursor);
      break;
    }
  }

  return parts;
}

/**
 * Parse `agy`'s persisted `ask_question` GENERIC output (`A1: ...\nA2: ...`)
 * into YA's `AskUserQuestionResult.answers` map (keyed by question text).
 */
export function parseAntigravityAskQuestionAnswers(
  questions: readonly AntigravityAskQuestionItem[],
  content: string,
): Record<string, string | string[]> {
  const answers: Record<string, string | string[]> = {};
  if (!content.trim() || questions.length === 0) return answers;

  const headingPattern = /^A(\d+):[ \t]*/gm;
  const matches = [...content.matchAll(headingPattern)];
  if (matches.length === 0) return answers;

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]!;
    const questionIndex = Number(current[1]) - 1;
    const question = questions[questionIndex];
    if (!question) continue;
    const valueStart = (current.index ?? 0) + current[0].length;
    const valueEnd =
      i + 1 < matches.length
        ? (matches[i + 1]!.index ?? content.length)
        : content.length;
    const rawValue = content.slice(valueStart, valueEnd).trim();
    if (!rawValue) continue;
    if (
      rawValue === SKIPPED_TEXT &&
      !question.options.some((opt) => opt.label === SKIPPED_TEXT)
    ) {
      continue;
    }
    if (question.multiSelect) {
      const parsed = splitMultiSelectAnswer(rawValue, question.options);
      if (parsed.length > 0) {
        answers[question.question] = parsed;
      }
    } else {
      answers[question.question] = rawValue;
    }
  }

  return answers;
}

export function formatAntigravityAskQuestionOutput(
  questions: readonly AntigravityAskQuestionItem[],
  answers: Record<string, string | string[]>,
): string {
  return questions
    .map((question, index) => {
      const answer = answers[question.question];
      const formatted = Array.isArray(answer)
        ? answer.join(", ")
        : typeof answer === "string" && answer.trim().length > 0
          ? answer
          : SKIPPED_TEXT;
      return `A${index + 1}: ${formatted}`;
    })
    .join("\n");
}
