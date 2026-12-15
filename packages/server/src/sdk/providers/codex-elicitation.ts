import { isRecord, type PermissionMode } from "@yep-anywhere/shared";
import type { ToolApprovalResult } from "../types.js";
import type { JsonRpcServerRequest } from "./codex-json-rpc.js";
import { log } from "./codex-log.js";
import type {
  McpServerElicitationRequestParams,
  McpServerElicitationRequestResponse,
} from "./codex-protocol/index.js";
import type { StartSessionOptions } from "./types.js";

type Response = McpServerElicitationRequestResponse;
type FormValue = string | boolean | number | string[];
type ElicitationContext = Pick<
  McpServerElicitationRequestParams,
  "threadId"
> & {
  serverName: string | undefined;
  turnId: string | null;
  environmentId: string | null;
  message: string;
};

interface Question {
  id: string;
  header: string;
  question: string;
  options: { label: string; description: string }[];
  isOther: boolean;
  multiSelect: boolean;
}

interface Field {
  key: string;
  required: boolean;
  question: Question;
  decode: (answer: unknown) => FormValue | undefined;
}

type Elicitation = {
  toolName: string;
  toolInput: Record<string, unknown>;
} & (
  | { kind: "tool" }
  | { kind: "url" }
  | { kind: "confirmation"; isToolCall: boolean }
  | { kind: "form"; fields: Field[]; isToolCall: boolean }
);

const DECISION_ID = "decision";
const CANCEL: Response = { action: "cancel", content: null, _meta: null };
const DECLINE: Response = { action: "decline", content: null, _meta: null };
const INTERRUPTED_APPROVAL: Response = {
  ...CANCEL,
  _meta: { codex_approval_cancellation_reason: "interrupted" },
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function getMode(params: Record<string, unknown>): unknown {
  if (params.mode !== undefined) return params.mode;
  if (params.requestedSchema !== undefined && params.url === undefined)
    return "form";
  if (params.url !== undefined && params.requestedSchema === undefined)
    return "url";
  return undefined;
}

function parseHttpUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^/\\\s]/i.test(value) || /\s/.test(value))
    return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function decisionQuestion(
  header: string,
  question: string,
  allowDescription: string,
  declineDescription: string,
): Question {
  return {
    id: DECISION_ID,
    header,
    question,
    options: [
      { label: "Allow", description: allowDescription },
      { label: "Decline", description: declineDescription },
    ],
    multiSelect: false,
    isOther: false,
  };
}

function parseElicitation(
  params: Record<string, unknown>,
  mode: "form" | "url",
): Elicitation | undefined {
  const { threadId, turnId, environmentId, serverName, message } = params;
  if (
    typeof threadId !== "string" ||
    !threadId.trim() ||
    typeof message !== "string" ||
    (serverName !== undefined && typeof serverName !== "string") ||
    !isNullableString(turnId) ||
    !isNullableString(environmentId)
  ) {
    return undefined;
  }
  const server = nonEmptyString(serverName);
  const context: ElicitationContext = {
    message,
    serverName: server,
    threadId,
    turnId: turnId ?? null,
    environmentId: environmentId ?? null,
  };

  if (mode === "url") {
    const { url, elicitationId } = params;
    if (
      typeof url !== "string" ||
      ((params.mode === "url" || elicitationId !== undefined) &&
        !nonEmptyString(elicitationId))
    )
      return undefined;
    const parsed = parseHttpUrl(url);
    if (!parsed) return undefined;
    const question = decisionQuestion(
      server ? `${server} (${parsed.host})` : parsed.host,
      message.trim() ? `${message}\n\n${url}` : url,
      "Continue after reviewing or opening this URL",
      "Decline this request",
    );
    return {
      kind: "url",
      toolName: "AskUserQuestion",
      toolInput: { questions: [question], ...context, url, elicitationId },
    };
  }

  const fields = parseFields(params.requestedSchema);
  if (!fields) return undefined;
  const meta = params._meta;
  const isToolCall =
    isRecord(meta) && meta.codex_approval_kind === "mcp_tool_call";
  const requiresUserInput =
    isToolCall && meta.codex_requires_user_input === true;
  if (fields.length === 0) {
    if (isToolCall && !requiresUserInput) {
      const toolName = nonEmptyString(meta.tool_name);
      const args = meta.tool_params;
      return {
        kind: "tool",
        toolName: server
          ? `${server}:${toolName ?? "mcp_tool"}`
          : toolName
            ? `mcp:${toolName}`
            : "McpTool",
        toolInput: isRecord(args)
          ? args
          : args !== undefined
            ? { arguments: args }
            : {},
      };
    }

    const fallback = server
      ? `Allow request from ${server}?`
      : "Allow this MCP request?";
    const question = decisionQuestion(
      server ?? "MCP",
      message.trim() ? message : fallback,
      "Allow this request and continue",
      "Decline this request and continue",
    );
    return {
      kind: "confirmation",
      isToolCall,
      toolName: "AskUserQuestion",
      toolInput: { questions: [question], ...context },
    };
  }

  const first = fields[0]?.question;
  const prompt = nonEmptyString(message);
  if (first && prompt && !first.question.includes(prompt)) {
    first.question = `${message}\n\n${first.question}`;
  }
  return {
    kind: "form",
    toolName: "AskUserQuestion",
    toolInput: {
      questions: fields.map(({ question }) => question),
      ...context,
    },
    fields,
    isToolCall,
  };
}

function parseFields(schema: unknown): Field[] | undefined {
  if (
    !isRecord(schema) ||
    schema.type !== "object" ||
    !isRecord(schema.properties)
  ) {
    return undefined;
  }
  const { properties, required = [] } = schema;
  if (
    !Array.isArray(required) ||
    !required.every(
      (key) => typeof key === "string" && Object.hasOwn(properties, key),
    )
  ) {
    return undefined;
  }

  const fields: Field[] = [];
  for (const [key, property] of Object.entries(properties)) {
    const field = parseField(key, property, required.includes(key));
    if (!field) return undefined;
    fields.push(field);
  }
  return fields;
}

interface Choice {
  label: string;
  value: string;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function parseChoices(
  schema: Record<string, unknown>,
  multiSelect: boolean,
): Choice[] | undefined {
  let choices: Choice[] = [];
  const titled = multiSelect ? (schema.anyOf ?? schema.oneOf) : schema.oneOf;
  if (titled !== undefined) {
    if (
      !Array.isArray(titled) ||
      schema.enum !== undefined ||
      schema.enumNames !== undefined
    )
      return undefined;
    for (const option of titled) {
      if (
        !isRecord(option) ||
        typeof option.const !== "string" ||
        typeof option.title !== "string"
      )
        return undefined;
      choices.push({ value: option.const, label: option.title });
    }
  } else {
    const { enum: values, enumNames } = schema;
    if (!isStringArray(values)) return undefined;
    if (enumNames !== undefined && !isStringArray(enumNames)) return undefined;
    choices = values.map((value, index) => ({
      value,
      label: enumNames?.[index] ?? value,
    }));
  }
  // The question panel sends labels and reserves this value for write-ins.
  const labels = choices.map(({ label }) => label);
  return labels.length > 0 &&
    labels.every((label) => label.trim() && label !== "__other__") &&
    new Set(labels).size === labels.length
    ? choices
    : undefined;
}

function decodeChoice(choices: Choice[], answer: unknown): string | undefined {
  return (
    choices.find(({ label }) => label === answer) ??
    choices.find(({ value }) => value === answer)
  )?.value;
}

function parseBounds(
  min: unknown,
  max: unknown,
  count = false,
): ((value: number) => boolean) | undefined {
  const isBound = (value: unknown): value is number | undefined =>
    value === undefined ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      (!count || (Number.isInteger(value) && value >= 0)));
  if (
    !isBound(min) ||
    !isBound(max) ||
    (min !== undefined && max !== undefined && min > max)
  )
    return undefined;
  return (value) =>
    (min === undefined || value >= min) && (max === undefined || value <= max);
}

function parseField(
  key: string,
  schema: unknown,
  required: boolean,
): Field | undefined {
  if (
    !isRecord(schema) ||
    (schema.title !== undefined && typeof schema.title !== "string") ||
    (schema.description !== undefined && typeof schema.description !== "string")
  )
    return undefined;

  // The panel's per-question state uses object keys. Escape empty or inherited
  // names, including the escape prefix itself, while preserving the wire key.
  const id =
    !key || key.startsWith(":") || Object.hasOwn(Object.prototype, key)
      ? `:${key}`
      : key;
  const title = nonEmptyString(schema.title);
  const description = nonEmptyString(schema.description);
  const question: Question = {
    id,
    header: title ?? (key || "Question"),
    question:
      title && description && title !== description
        ? `${title} — ${description}`
        : (title ?? description ?? (key || "Question")),
    isOther: false,
    multiSelect: false,
    options: [],
  };
  const field = (decode: Field["decode"]): Field => ({
    key,
    required,
    question,
    decode,
  });
  const select = (choices: Choice[]) => {
    question.options = choices.map(({ label }) => ({ label, description: "" }));
  };

  const { type } = schema;
  if (type === "array") {
    const { items } = schema;
    if (
      !isRecord(items) ||
      (items.type !== undefined && items.type !== "string")
    )
      return undefined;
    const choices = parseChoices(items, true);
    const withinBounds = parseBounds(schema.minItems, schema.maxItems, true);
    if (!choices || !withinBounds) return undefined;
    select(choices);
    question.multiSelect = true;
    return field((answer) => {
      const answers = typeof answer === "string" ? [answer] : answer;
      if (!isStringArray(answers)) return undefined;
      const values = new Set<string>();
      for (const item of answers) {
        const value = decodeChoice(choices, item);
        if (value === undefined) return undefined;
        values.add(value);
      }
      return withinBounds(values.size) ? [...values] : undefined;
    });
  }

  const hasChoices = ["enum", "enumNames", "oneOf", "anyOf"].some((name) =>
    Object.hasOwn(schema, name),
  );
  if (hasChoices) {
    if (type !== "string" || schema.anyOf !== undefined) return undefined;
    const choices = parseChoices(schema, false);
    if (!choices) return undefined;
    select(choices);
    return field((answer) => decodeChoice(choices, answer));
  }

  switch (type) {
    case "boolean":
      question.options = ["Yes", "No"].map((label) => ({
        label,
        description: "",
      }));
      return field((answer) => {
        if (answer === "Yes") return true;
        if (answer === "No") return false;
        return undefined;
      });
    case "string": {
      const withinBounds = parseBounds(
        schema.minLength,
        schema.maxLength,
        true,
      );
      if (!withinBounds) return undefined;
      question.isOther = true;
      return field((answer) =>
        typeof answer === "string" && withinBounds([...answer].length)
          ? answer
          : undefined,
      );
    }
    case "number":
    case "integer": {
      const withinBounds = parseBounds(schema.minimum, schema.maximum);
      if (!withinBounds) return undefined;
      question.isOther = true;
      const syntax =
        type === "integer"
          ? /^[+-]?\d+$/
          : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
      const isValid =
        type === "integer" ? Number.isSafeInteger : Number.isFinite;
      return field((answer) => {
        if (typeof answer !== "string" || !syntax.test(answer.trim()))
          return undefined;
        const value = Number(answer);
        return isValid(value) && withinBounds(value) ? value : undefined;
      });
    }
    default:
      return undefined;
  }
}

function singleAnswer(answer: unknown): unknown {
  return Array.isArray(answer) && answer.length === 1 ? answer[0] : answer;
}

function buildContent(
  fields: Field[],
  updatedInput: unknown,
): Record<string, FormValue> | undefined {
  const raw = isRecord(updatedInput) ? updatedInput.answers : undefined;
  if (raw !== undefined && !isRecord(raw)) return undefined;
  const answers = raw ?? {};
  const entries: [string, FormValue][] = [];
  for (const field of fields) {
    const { id, multiSelect } = field.question;
    if (!Object.hasOwn(answers, id)) {
      if (field.required) return undefined;
      continue;
    }
    const answer = multiSelect ? answers[id] : singleAnswer(answers[id]);
    const value = field.decode(answer);
    if (value === undefined) return undefined;
    entries.push([field.key, value]);
  }
  return Object.fromEntries(entries);
}

export async function handleCodexElicitation(
  request: JsonRpcServerRequest,
  options: StartSessionOptions,
  signal: AbortSignal,
  permissionMode: PermissionMode,
): Promise<Response> {
  const params = request.params;
  if (!isRecord(params)) {
    log.warn(
      { requestId: request.id },
      "Invalid Codex MCP elicitation params; cancelling",
    );
    return CANCEL;
  }
  const mode = getMode(params);
  if (mode !== "form" && mode !== "url") {
    log.warn(
      {
        requestId: request.id,
        mode: typeof mode === "string" ? mode : undefined,
      },
      "Unsupported or missing Codex MCP elicitation mode; cancelling",
    );
    return CANCEL;
  }
  const elicitation = parseElicitation(params, mode);
  if (!elicitation) {
    log.warn(
      { requestId: request.id, mode },
      "Invalid Codex MCP elicitation params or unsupported schema; cancelling",
    );
    return CANCEL;
  }

  const cancelled =
    elicitation.kind === "tool" ||
    (elicitation.kind !== "url" && elicitation.isToolCall)
      ? INTERRUPTED_APPROVAL
      : CANCEL;
  if (signal.aborted) return cancelled;
  if (!options.onToolApproval) return DECLINE;

  let onAbort: (() => void) | undefined;
  const abort = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  let result: ToolApprovalResult | undefined;
  try {
    result = await Promise.race([
      options.onToolApproval(elicitation.toolName, elicitation.toolInput, {
        signal,
        permissionMode,
      }),
      abort,
    ]);
  } catch (error) {
    if (signal.aborted) return cancelled;
    log.warn(
      { requestId: request.id, error },
      "Codex MCP elicitation approval callback failed; declining",
    );
    return DECLINE;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted || result?.cancelled) return cancelled;
  if (!result) return DECLINE;
  if (result.behavior !== "allow") return DECLINE;

  if (elicitation.kind === "tool") {
    return { action: "accept", content: {}, _meta: null };
  }
  if (elicitation.kind === "confirmation" || elicitation.kind === "url") {
    const input = result.updatedInput;
    const answers = isRecord(input) ? input.answers : undefined;
    const decision =
      isRecord(answers) && Object.hasOwn(answers, DECISION_ID)
        ? singleAnswer(answers[DECISION_ID])
        : undefined;
    if (decision === "Decline") return DECLINE;
    if (decision !== "Allow") return CANCEL;
    return {
      action: "accept",
      content: elicitation.kind === "url" ? null : {},
      _meta: null,
    };
  }

  const content = buildContent(elicitation.fields, result.updatedInput);
  if (content === undefined) {
    log.warn(
      { requestId: request.id },
      "Invalid Codex MCP elicitation answers; cancelling",
    );
    return CANCEL;
  }
  return { action: "accept", content, _meta: null };
}
