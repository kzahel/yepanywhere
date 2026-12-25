import { normalizeAntigravityAskQuestionInput } from "./antigravity-ask-question.js";
import { normalizeInvokeSubagentInput } from "./antigravity-subagent-links.js";

/**
 * Normalizes Antigravity's tool calls and command results, from its log or
 * its live stream, into the tool names and shapes the clients render.
 */

function decodeAntigravityArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

export function decodeAntigravityArgs(
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    decoded[key] = decodeAntigravityArgValue(value);
  }
  return decoded;
}

function asNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

const ANTIGRAVITY_COMMAND_EXIT_RE =
  /(?:^|\n)Command exited with code (-?\d+)\./;
const ANTIGRAVITY_COMMAND_OUTPUT_RE = /(?:^|\n)Command output:\r?\n([\s\S]*)$/;

export interface AntigravityCommandToolResult {
  stdout: string;
  stderr: string;
  interrupted: boolean;
  isImage: boolean;
  exitCode?: number;
}

/**
 * Unwrap Antigravity's `run_command` text or ACP `{ output }` envelope into the
 * canonical Bash `toolUseResult` surface (`topics/provider-output-contract.md`).
 * Keeps providers free of commentary logic while letting downstream renderers
 * (Bash metadata, ACLI commentary, workflow tags) read clean `stdout`.
 */
export function unwrapAntigravityToolOutput(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    typeof (raw as { output?: unknown }).output === "string"
  ) {
    return (raw as { output: string }).output;
  }
  return raw === undefined || raw === null ? "" : JSON.stringify(raw);
}

export function normalizeAntigravityCommandResult(
  raw: unknown,
  explicitExitCode?: number,
): AntigravityCommandToolResult | undefined {
  const text = unwrapAntigravityToolOutput(raw);
  const exitMatch = ANTIGRAVITY_COMMAND_EXIT_RE.exec(text);
  const outputMatch = ANTIGRAVITY_COMMAND_OUTPUT_RE.exec(text);
  const parsedExit = exitMatch?.[1]
    ? Number.parseInt(exitMatch[1], 10)
    : undefined;
  const exitCode = explicitExitCode ?? parsedExit;
  if (!exitMatch && !outputMatch && exitCode === undefined) {
    return undefined;
  }
  const stdout = outputMatch?.[1] ?? "";
  return {
    stdout,
    stderr: "",
    interrupted: false,
    isImage: false,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

export function normalizeAntigravityLogToolCall(
  name: string,
  rawArgs: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } {
  return normalizeAntigravityToolCall(name, decodeAntigravityArgs(rawArgs));
}

export function normalizeAntigravityToolCall(
  name: string,
  args: Record<string, unknown>,
): { name: string; input: Record<string, unknown> } {
  if (name === "invoke_subagent") {
    return { name: "spawn_agent", input: normalizeInvokeSubagentInput(args) };
  }
  if (name === "ask_question") {
    const normalized = normalizeAntigravityAskQuestionInput(args);
    if (normalized) {
      return { name: "AskUserQuestion", input: { ...normalized } };
    }
  }
  if (name === "read_file") {
    const filePath = asNonEmpty(args.Path);
    if (filePath) {
      const startLine = asPositiveInt(args.StartLine);
      const endLine = asPositiveInt(args.EndLine);
      const limit =
        startLine !== undefined && endLine !== undefined && endLine >= startLine
          ? endLine - startLine + 1
          : undefined;
      return {
        name: "Read",
        input: {
          file_path: filePath,
          ...(startLine !== undefined ? { offset: startLine } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
  }
  if (name === "run_command") {
    const command = asNonEmpty(args.CommandLine);
    if (command) {
      const description = asNonEmpty(args.toolSummary);
      return {
        name: "Bash",
        input: {
          command,
          ...(description ? { description } : {}),
        },
      };
    }
  }
  if (name === "edit_file") {
    const filePath = asNonEmpty(args.Path);
    if (filePath && typeof args.Target === "string") {
      return {
        name: "Edit",
        input: {
          file_path: filePath,
          old_string: args.Target,
          new_string:
            typeof args.Replacement === "string" ? args.Replacement : "",
        },
      };
    }
  }
  if (name === "write_file") {
    const filePath = asNonEmpty(args.Path);
    if (filePath && typeof args.Content === "string") {
      return {
        name: "Write",
        input: {
          file_path: filePath,
          content: args.Content,
        },
      };
    }
  }
  if (name === "search_web") {
    const query = asNonEmpty(args.query);
    if (query) {
      return { name: "WebSearch", input: { query } };
    }
  }
  if (name === "send_message") {
    const recipient = asNonEmpty(args.Recipient);
    const message = asNonEmpty(args.Message);
    if (recipient && message) {
      return { name: "SendMessage", input: { to: recipient, message } };
    }
  }
  if (name === "update_steps" && Array.isArray(args.steps)) {
    const todos = args.steps
      .filter(
        (s): s is { title: string; status?: string } =>
          !!s &&
          typeof s === "object" &&
          typeof (s as { title?: unknown }).title === "string",
      )
      .map((s) => ({
        content: s.title,
        activeForm: s.title,
        status:
          s.status === "done"
            ? "completed"
            : s.status === "in_progress"
              ? "in_progress"
              : "pending",
      }));
    if (todos.length > 0) {
      return { name: "TodoWrite", input: { todos } };
    }
  }
  return { name, input: args };
}
