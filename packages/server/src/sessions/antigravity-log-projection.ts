import type { Message } from "../supervisor/types.js";
import {
  type AntigravityNormalizedAskQuestionInput,
  normalizeAntigravityAskQuestionInput,
  parseAntigravityAskQuestionAnswers,
} from "./antigravity-ask-question.js";
import {
  extractAntigravityInboxContent,
  normalizeInvokeSubagentInput,
  summarizeFirstLine,
} from "./antigravity-subagent-links.js";
import { parseAntigravityUserRequest } from "./antigravity-user-request.js";

/**
 * Projects `agy`'s brain log (`transcript_full.jsonl`) into the normalized
 * messages the Antigravity reader returns. Pure: the caller reads the file.
 * topics/antigravity-native-storage.md describes the records, including the
 * tool-group rule this follows, and states what a window needs from outside
 * itself.
 */

export interface AntigravityLogLine {
  text: string;
  /** Byte offsets of the line in the stream, excluding its newline. */
  start: number;
  end: number;
  /** False only for a final line without a newline: an append in progress. */
  terminated: boolean;
  /** The line's bytes are not valid UTF-8; `text` then has replacements. */
  invalidUtf8?: true;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes without a second pass unless a replacement character appears. */
export function decodeAntigravityLogLine(
  bytes: Buffer,
): Pick<AntigravityLogLine, "text" | "invalidUtf8"> {
  const text = bytes.toString("utf8");
  if (!text.includes("\uFFFD")) return { text };
  try {
    strictUtf8.decode(bytes);
    return { text };
  } catch {
    return { text, invalidUtf8: true };
  }
}

/** Splits a byte stream into lines without decoding a line twice. */
export async function* antigravityLogLines(
  chunks: AsyncIterable<Uint8Array>,
  offset = 0,
): AsyncGenerator<AntigravityLogLine> {
  let pending: Buffer[] = [];
  let pendingStart = offset;
  let position = offset;
  for await (const chunk of chunks) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    let from = 0;
    for (
      let newline = bytes.indexOf(10);
      newline >= 0;
      newline = bytes.indexOf(10, from)
    ) {
      const line = bytes.subarray(from, newline);
      const decoded = decodeAntigravityLogLine(
        pending.length ? Buffer.concat([...pending, line]) : line,
      );
      const end = position + newline;
      yield { ...decoded, start: pendingStart, end, terminated: true };
      pending = [];
      from = newline + 1;
      pendingStart = position + from;
    }
    if (from < bytes.length) pending.push(bytes.subarray(from));
    position += bytes.length;
  }
  // An unterminated tail may end inside a character; it is not a record.
  if (pending.length)
    yield {
      text: Buffer.concat(pending).toString("utf8"),
      start: pendingStart,
      end: position,
      terminated: false,
    };
}

interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export type AntigravityLogRecord = {
  step: number;
  createdAt: string;
  /** Shown from its first bytes only: too large to hold. */
  oversized?: true;
  /** Fields YA does not know, holding plain values; not shown. */
  newFields?: string[];
} & (
  | {
      type: "USER_INPUT";
      text: string;
      /** `agy` kept only the start of this prompt: the bytes it dropped. */
      clipped?: number;
    }
  | {
      type: "PLANNER_RESPONSE";
      model?: string;
      content?: string;
      thinking?: string;
      calls: ToolCall[];
      error?: string;
      /** Interrupted mid-response (`agy` 1.5.28 logs `status: "CANCELED"`). */
      canceled?: true;
      /** The model call's tokens, in the nested message's usage shape. */
      usage?: AntigravityStepUsage;
      /** Its calls are unknown; the results after it are not shown. */
      opaque?: true;
    }
  | {
      type: "GENERIC";
      status: AntigravityResultStatus;
      content: string;
      exitCode?: number;
    }
  /**
   * A line whose step is readable but whose record is not. It keeps the
   * place a record of its type would have (`generic`: a tool result), so
   * the records around it are still shown.
   */
  | { type: "UNREADABLE"; generic: boolean; reason: string }
  /** The text inside the `<SYSTEM_MESSAGE>` wrapper. */
  | { type: "SYSTEM_MESSAGE"; content: string }
  | { type: "CHECKPOINT"; content: string }
  | { type: "ERROR_MESSAGE"; error: string }
);

/**
 * `CANCELED` (`agy` 1.5.26): a call cut off when the turn stopped, such as
 * an `ask_question` nobody answered; its content is only "Step was canceled".
 * `INVALID`: a call refused for its arguments, before it ran.
 */
type AntigravityResultStatus =
  | "DONE"
  | "ERROR"
  | "RUNNING"
  | "CANCELED"
  | "INVALID";

type RecordType = AntigravityLogRecord["type"];
interface Shape {
  source: string;
  statuses: readonly string[];
  /** The one field the type cannot lack. */
  required?: string;
  /** Optional fields besides the common ones. */
  keys: readonly string[];
}

const TOKEN_KEYS = ["input_tokens", "cache_read_tokens", "output_tokens"];

/**
 * A step's tokens as Claude's API names them: `input_tokens` is the input
 * not read from cache, so the context the call filled is the sum of the two
 * input counts.
 */
export interface AntigravityStepUsage {
  input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
}

function stepUsage(
  field: (key: string) => unknown,
): { usage: AntigravityStepUsage } | Record<string, never> {
  const input = field("input_tokens");
  if (typeof input !== "number") return {};
  const count = (key: string) => {
    const value = field(key);
    return typeof value === "number" ? value : 0;
  };
  return {
    usage: {
      input_tokens: input,
      cache_read_input_tokens: count("cache_read_tokens"),
      output_tokens: count("output_tokens"),
    },
  };
}
const COMMON_KEYS = ["step_index", "source", "type", "status", "created_at"];
const SHAPES = new Map<string, Shape>([
  [
    "USER_INPUT",
    {
      source: "USER_EXPLICIT",
      statuses: ["DONE"],
      required: "content",
      keys: [],
    },
  ],
  [
    "PLANNER_RESPONSE",
    {
      source: "MODEL",
      statuses: ["DONE", "ERROR", "CANCELED"],
      keys: [
        "model",
        "content",
        "thinking",
        "tool_calls",
        "error",
        "error_code",
        "response_id",
        ...TOKEN_KEYS,
      ],
    },
  ],
  [
    "GENERIC",
    {
      source: "MODEL",
      statuses: ["DONE", "ERROR", "RUNNING", "CANCELED", "INVALID"],
      required: "content",
      keys: ["error", "error_code", "media", "exit_code"],
    },
  ],
  [
    "SYSTEM_MESSAGE",
    { source: "SYSTEM", statuses: ["DONE"], required: "content", keys: [] },
  ],
  [
    "CHECKPOINT",
    {
      source: "SYSTEM",
      statuses: ["DONE"],
      required: "content",
      keys: ["response_id", ...TOKEN_KEYS],
    },
  ],
  [
    "ERROR_MESSAGE",
    {
      source: "SYSTEM",
      statuses: ["DONE"],
      required: "error",
      keys: ["content", "error_code"],
    },
  ],
]);
/** Every field some type has: on another type, it is not a new field. */
const KNOWN_KEYS = new Set(
  [...SHAPES.values()].flatMap(({ required, keys }) =>
    required ? [required, ...keys] : keys,
  ),
);
const STRING_KEYS = new Set(["model", "content", "thinking", "error"]);

const SYSTEM_OPEN =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";
const SYSTEM_CLOSE = "\n</SYSTEM_MESSAGE>";

/** All a `CANCELED` result holds after its time lines (1.5.26). */
const CANCELED_CONTENT = "Step was canceled";
/** `agy`'s inbox delivery, as a wake and a notice begin. */
const INBOX_MESSAGE = "[Message] ";
/** Background task launch line emitted by Antigravity `run_command` when async. */
const BACKGROUND_TASK_ID_RE =
  /Tool is running as a background task with task id:\s*(\S+)/;
/** Inbox notification emitted when a background task is canceled or fails. */
const BACKGROUND_TASK_TERMINAL_ERROR_RE =
  /^Task id "([^"]+)" (?:was canceled|failed) with result:/;

/** The time lines `agy` puts before a tool's output; the step has its time. */
const RESULT_TIMES =
  /^(?:(?:Created|Completed) At: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\n)+/;

export function antigravityResultText(content: string): string {
  return content.replace(RESULT_TIMES, "");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A diagnostic for an arbitrary JSON value that coerces nothing. */
function describe(value: unknown): string {
  return typeof value === "string"
    ? JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)
    : value === null
      ? "null"
      : Array.isArray(value)
        ? "an array"
        : typeof value;
}

/**
 * One log line as a record, or the reason it is not one YA recognizes. A
 * source, status, field type or wrapper outside what was observed is a
 * reason, and so is a new field holding a list or an object, which may be
 * content. A new field holding a plain value is reported in `newFields` and
 * the record is read without it: refusing it hid every reply when `agy`
 * 1.6.4 added `response_id`. Never throws.
 */
export function parseAntigravityLogRecord(
  line: string,
): AntigravityLogRecord | { unknown: string; error?: unknown } {
  try {
    return parseRecord(line);
  } catch (error) {
    // A bug, not a record shape: callers still fall back, but never show
    // the line as an unreadable record in place.
    return {
      unknown: `the projection failed: ${error instanceof Error ? error.message : describe(error)}`,
      error,
    };
  }
}

function parseRecord(line: string): AntigravityLogRecord | { unknown: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { unknown: "a line is not JSON" };
  }
  if (!isObject(raw)) return { unknown: "a line is not a JSON object" };
  const field = (key: string): unknown =>
    Object.hasOwn(raw, key) ? raw[key] : undefined;
  const step = field("step_index");
  if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 0)
    return { unknown: "a record has no valid step_index" };
  const type = field("type");
  const shape = typeof type === "string" ? SHAPES.get(type) : undefined;
  if (typeof type !== "string" || !shape)
    return { unknown: `record type ${describe(type)} at step ${step}` };
  const at = `${type} at step ${step}`;
  const source = field("source");
  const status = field("status");
  if (
    source !== shape.source ||
    typeof status !== "string" ||
    !shape.statuses.includes(status)
  )
    return {
      unknown: `${at} has source ${describe(source)} and status ${describe(status)}`,
    };
  const createdAt = field("created_at");
  if (typeof createdAt !== "string")
    return { unknown: `${at} has no created_at` };
  const newFields: string[] = [];
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (
      !COMMON_KEYS.includes(key) &&
      key !== shape.required &&
      !shape.keys.includes(key)
    ) {
      if (KNOWN_KEYS.has(key) || (typeof value === "object" && value !== null))
        return { unknown: `${at} has an unrecognized field ${describe(key)}` };
      newFields.push(`${type}.${key.slice(0, 40)}`);
      continue;
    }
    if (
      (STRING_KEYS.has(key) && typeof value !== "string") ||
      (TOKEN_KEYS.includes(key) && typeof value !== "number") ||
      ((key === "exit_code" || key === "error_code") &&
        (typeof value !== "number" || !Number.isSafeInteger(value))) ||
      (key === "media" && !Array.isArray(value)) ||
      (key === "tool_calls" && !Array.isArray(value))
    )
      return { unknown: `${at} has ${describe(value)} for ${key}` };
  }
  if (shape.required && typeof field(shape.required) !== "string")
    return { unknown: `${at} has no ${shape.required}` };
  const base = {
    step,
    createdAt,
    ...(newFields.length ? { newFields } : {}),
  };
  const text = (key: string) => field(key) as string | undefined;
  switch (type as RecordType) {
    case "USER_INPUT": {
      const content = text("content")!;
      const parsed = parseAntigravityUserRequest(content);
      if (!parsed)
        return { unknown: `${at} is not a USER_REQUEST in the observed form` };
      return { ...base, type: "USER_INPUT", ...parsed };
    }
    case "PLANNER_RESPONSE": {
      const calls = (field("tool_calls") as unknown[] | undefined) ?? [];
      if (
        !calls.every(
          (call) =>
            isObject(call) &&
            Object.keys(call).length === 2 &&
            Object.hasOwn(call, "name") &&
            typeof call.name === "string" &&
            Object.hasOwn(call, "args") &&
            isObject(call.args),
        )
      )
        return { unknown: `${at} has unexpected tool_calls` };
      const optional = (key: "model" | "content" | "thinking" | "error") =>
        text(key) ? { [key]: text(key) } : {};
      return {
        ...base,
        type: "PLANNER_RESPONSE",
        calls: calls as ToolCall[],
        ...optional("model"),
        ...optional("content"),
        ...optional("thinking"),
        ...optional("error"),
        ...(status === "CANCELED" ? { canceled: true as const } : {}),
        ...stepUsage(field),
      };
    }
    case "GENERIC": {
      const exitCode = field("exit_code");
      return {
        ...base,
        type: "GENERIC",
        status: status as AntigravityResultStatus,
        content: text("content")!,
        ...(typeof exitCode === "number" ? { exitCode } : {}),
      };
    }
    case "SYSTEM_MESSAGE": {
      const content = text("content")!;
      if (
        !content.startsWith(SYSTEM_OPEN) ||
        !content.endsWith(SYSTEM_CLOSE) ||
        content.length < SYSTEM_OPEN.length + SYSTEM_CLOSE.length
      )
        return {
          unknown: `${at} is not a SYSTEM_MESSAGE in the observed form`,
        };
      return {
        ...base,
        type: "SYSTEM_MESSAGE",
        content: content.slice(SYSTEM_OPEN.length, -SYSTEM_CLOSE.length),
      };
    }
    case "CHECKPOINT":
      return { ...base, type: "CHECKPOINT", content: text("content")! };
    default:
      return { ...base, type: "ERROR_MESSAGE", error: text("error")! };
  }
}

/** The message ID of a log step, or of one part of it. */
export function antigravityStepMessageId(
  conversationId: string,
  step: number,
  part?: "thinking" | "text" | "error",
): string {
  return `${conversationId}:step-${step}${part ? `:${part}` : ""}`;
}

/** Call `index` (zero-based) of the planner record at `step`. */
export function antigravityStepToolId(
  conversationId: string,
  step: number,
  index: number,
): string {
  return `${conversationId}:step-${step}:tool-${index}`;
}

/** A record, or a tool group's results together, held in full up to this. */
export const ANTIGRAVITY_LOG_RECORD_BYTES = 16 * 1024 * 1024;
/** Bytes read for a record's head. */
export const ANTIGRAVITY_LOG_HEAD_BYTES = 512;

export interface AntigravityLogHead {
  step: number;
  type: string;
  source: string;
  status: string;
  /** Absent when an error too long for the head comes first. */
  createdAt?: string;
  error?: string;
  /** Why the line is not a record YA reads; it holds its place. */
  unreadable?: string;
}

/**
 * Optional `error` and `exit_code` members follow `status` in either order,
 * then `created_at`; `error_code` (1.6.1) directly follows `error`. A long
 * error can push the timestamp past the head.
 */
const HEAD =
  /^\{"step_index":(0|[1-9]\d{0,15}),"source":"([A-Z_]{1,32})","type":"([A-Z_]{1,32})","status":"([A-Z_]{1,32})"(?=[,}])(?:,"exit_code":(-?(?:0|[1-9]\d{0,15}))(?=[,}]))?(?:,"error":"((?:[^"\\]|\\.){0,256})"(?:,"error_code":(-?(?:0|[1-9]\d{0,15}))(?=[,}]))?(?:,"exit_code":(-?(?:0|[1-9]\d{0,15}))(?=[,}]))?)?(?:,"created_at":"([^"\\]{1,64})"(?=[,}]))?/;

/** A record's leading fields, or undefined when they are not in that form. */
export function parseAntigravityLogHead(
  prefix: string,
): AntigravityLogHead | undefined {
  const match = HEAD.exec(prefix);
  if (!match) return undefined;
  const [
    ,
    stepIndex,
    source,
    type,
    status,
    exitBefore,
    errorText,
    errorCode,
    exitAfter,
    createdAt,
  ] = match;
  const step = Number(stepIndex);
  const shape = SHAPES.get(type!);
  const exitCode = exitBefore ?? exitAfter;
  // An invalid or repeated member can be left over by the optional matches.
  if (
    !shape ||
    shape.source !== source ||
    !shape.statuses.includes(status!) ||
    !Number.isSafeInteger(step) ||
    (exitBefore !== undefined && exitAfter !== undefined) ||
    prefix.startsWith(',"exit_code":', match[0].length) ||
    prefix.startsWith(',"error_code":', match[0].length) ||
    (errorCode !== undefined &&
      (!shape.keys.includes("error_code") ||
        !Number.isSafeInteger(Number(errorCode)))) ||
    (exitCode !== undefined &&
      (!shape.keys.includes("exit_code") ||
        !Number.isSafeInteger(Number(exitCode))))
  )
    return undefined;
  let error: string | undefined;
  if (errorText !== undefined)
    try {
      error = JSON.parse(`"${errorText}"`) as string;
    } catch {
      return undefined;
    }
  return {
    step,
    source,
    type: type!,
    status: status!,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * The leading fields of a line that is not a record YA reads, as far as
 * they are in the observed order. Only `step_index` is required.
 */
const UNREADABLE_HEAD =
  /^\{"step_index":(0|[1-9]\d{0,15}),(?:"source":"[^"\\]{0,64}",)?(?:"type":"([^"\\]{0,64})"[,}])?(?:"status":"[^"\\]{0,64}"[,}])?(?:"exit_code":-?(?:0|[1-9]\d{0,15})[,}])?(?:"error":"(?:[^"\\]|\\.){0,256}"[,}](?:"error_code":-?(?:0|[1-9]\d{0,15})[,}])?(?:"exit_code":-?(?:0|[1-9]\d{0,15})[,}])?)?(?:"created_at":"([^"\\]{1,64})"[,}])?/;

/**
 * An unreadable line as a record that holds its place, from its first bytes
 * (`prefix`), or undefined when not even its step can be read: every record
 * `agy` writes begins with its `step_index`, and the step is what places
 * the line among the others and names its message.
 */
export function antigravityUnreadableRecord(
  prefix: string,
  reason: string,
): AntigravityLogRecord | undefined {
  const match = UNREADABLE_HEAD.exec(prefix);
  const step = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(step)) return undefined;
  return {
    step,
    createdAt: match[3] ?? "",
    type: "UNREADABLE",
    generic: match[2] === "GENERIC",
    reason,
  };
}

/** How a system message's content begins in the log's own bytes. */
const SYSTEM_CONTENT = `"content":${JSON.stringify(SYSTEM_OPEN).slice(0, -1)}`;

/**
 * Whether a system message's head already shows a reminder (content that is
 * not an inbox delivery), which is never shown.
 */
export function antigravityHeadIsReminder(prefix: string): boolean {
  const at = prefix.indexOf(SYSTEM_CONTENT);
  return (
    at >= 0 && !prefix.startsWith(INBOX_MESSAGE, at + SYSTEM_CONTENT.length)
  );
}

const megabytes = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/**
 * A record too large to hold, shown from its head alone (`prefix` is the
 * head's text). Nothing after the head is read, so nothing after it is
 * checked; a time not in the head is left out. A planner's calls are
 * unknown: its placeholder covers the results after it. `group` marks a
 * result held back because its tool group's results are too large.
 */
export function antigravityPlaceholderRecord(
  head: AntigravityLogHead,
  prefix: string,
  bytes: number,
  group?: number,
): AntigravityLogRecord {
  const notice =
    group === undefined
      ? `This step is too large to show here (${megabytes(bytes)} MB).`
      : `This result is part of a tool step too large to show here (${megabytes(group)} MB of results).`;
  const createdAt = head.createdAt ?? "";
  const base = {
    step: head.step,
    createdAt,
    oversized: true as const,
  };
  switch (head.type) {
    case "USER_INPUT":
      return { ...base, type: "USER_INPUT", text: notice };
    case "PLANNER_RESPONSE":
      return {
        ...base,
        type: "PLANNER_RESPONSE",
        content: notice,
        calls: [],
        opaque: true,
        ...(head.error ? { error: head.error } : {}),
      };
    case "GENERIC":
      return {
        ...base,
        type: "GENERIC",
        status: head.status as AntigravityResultStatus,
        content: notice,
      };
    case "SYSTEM_MESSAGE":
      return antigravityHeadIsReminder(prefix)
        ? {
            step: head.step,
            createdAt,
            type: "SYSTEM_MESSAGE",
            content: "",
          }
        : { ...base, type: "SYSTEM_MESSAGE", content: notice };
    case "CHECKPOINT":
      return { ...base, type: "CHECKPOINT", content: notice };
    default:
      return { ...base, type: "ERROR_MESSAGE", error: head.error ?? notice };
  }
}

export type AntigravityLogProjectionResult =
  | { status: "known"; messages: Message[] }
  /** `error` is set only when the projection itself threw: a bug, which
   * callers still treat as unknown and tests must not see. */
  | { status: "unknown"; reason: string; error?: unknown };

interface OpenGroup {
  step: number;
  /** A planner shown as a placeholder: its calls, and so its results, are unknown. */
  opaque?: true;
  /**
   * The planner's model call failed after it began these calls (`agy`
   * 1.5.25 logs a stream cut off by a network outage so). `agy` runs none
   * of them; it retries the model call, so the next record need not be
   * their result.
   */
  failed?: true;
  /** Results seen, by call index. */
  seen: boolean[];
  /** Normalized `ask_question` inputs by call index, preserved across window splits. */
  askQuestions?: Array<AntigravityNormalizedAskQuestionInput | undefined>;
  /** Whether each call index is a `run_command` (normalized to `Bash`), preserved across window splits. */
  commandCalls?: boolean[];
  /** The calls' messages, when this window projected the planner record. */
  calls?: Message[];
}

/**
 * Projects records in order into `messages`. A window is a run of records
 * passed to `add`; records outside it go to `observe`, which updates the
 * tool-group state and checks without projecting:
 *
 * - Before a window that does not start the file, observe the records from
 *   the last record before it that is not `GENERIC`. That record owns any
 *   results at the window's start, or proves they have no owner.
 * - After the window, while `awaitingGroup` is true, observe the following
 *   records. A call's interrupted state is on its own message, so it is
 *   known only once a record past the group arrives or the log ends.
 *
 * Messages are a function of their step and these records, so every window
 * that projects a step produces the same IDs and content.
 */
export class AntigravityLogProjection {
  readonly messages: Message[] = [];
  /** Steps of the unreadable records this projection showed. */
  readonly unreadable: number[] = [];
  /** Fields YA does not know in the records it read, as `TYPE.field`. */
  readonly newFields = new Set<string>();
  records = 0;
  private previous?: number;
  private group?: OpenGroup;
  private readonly backgroundTaskResults = new Map<string, Message>();
  /** A projected planner error, dropped if the next record repeats it. */
  private plannerError?: { message: Message; text: string };
  private failure?: string;
  private error?: unknown;

  constructor(private readonly conversationId: string) {}

  /**
   * A planner record projected here has calls whose outcome is unknown, or
   * an error that the next record may report instead.
   */
  get awaitingGroup(): boolean {
    return !this.failure && (!!this.group?.calls || !!this.plannerError);
  }

  get unknown(): string | undefined {
    return this.failure;
  }

  add(record: AntigravityLogRecord): boolean {
    return this.guard(() => this.take(record, true));
  }

  observe(record: AntigravityLogRecord): boolean {
    return this.guard(() => this.take(record, false));
  }

  /** Parses and adds one line; an unterminated final line is not a record yet. */
  addLine(line: AntigravityLogLine): boolean {
    return this.guard(() => {
      if (!line.terminated) return true;
      // The head's bytes, as the log source reads them.
      const prefix = Buffer.from(line.text)
        .subarray(0, ANTIGRAVITY_LOG_HEAD_BYTES)
        .toString("latin1");
      const head =
        line.end - line.start > ANTIGRAVITY_LOG_RECORD_BYTES
          ? parseAntigravityLogHead(prefix)
          : undefined;
      const record =
        line.end - line.start > ANTIGRAVITY_LOG_RECORD_BYTES
          ? head
            ? antigravityPlaceholderRecord(head, prefix, line.end - line.start)
            : {
                unknown:
                  "a record too large to read does not begin as observed",
              }
          : line.invalidUtf8
            ? { unknown: "a line is not valid UTF-8" }
            : !line.text
              ? { unknown: "the log has an empty line" }
              : parseAntigravityLogRecord(line.text);
      if (!("unknown" in record)) return this.take(record, true);
      const unreadable =
        "error" in record
          ? undefined
          : antigravityUnreadableRecord(prefix, record.unknown);
      return unreadable
        ? this.take(unreadable, true)
        : this.fail(record.unknown);
    });
  }

  /**
   * Ends the projection. `ownerLive` applies when the log ended inside a
   * group: its missing results are still running under a live owner and are
   * interrupted once the conversation has stopped. The caller must not
   * report a spent read budget as the end of the log.
   */
  finish(options: { ownerLive: boolean }): AntigravityLogProjectionResult {
    if (!options.ownerLive || this.group?.failed)
      this.guard(() => {
        this.closeGroup();
        return true;
      });
    return this.failure
      ? {
          status: "unknown",
          reason: this.failure,
          ...(this.error === undefined ? {} : { error: this.error }),
        }
      : { status: "known", messages: this.messages };
  }

  /** Every entry point is total: a throw becomes an unknown log. */
  private guard(run: () => boolean): boolean {
    if (this.failure) return false;
    try {
      return run();
    } catch (error) {
      this.error = error;
      return this.fail(
        `the projection failed: ${error instanceof Error ? error.message : describe(error)}`,
      );
    }
  }

  private fail(reason: string): false {
    this.failure ??= reason;
    return false;
  }

  private closeGroup(): void {
    const group = this.group;
    this.group = undefined;
    group?.calls?.forEach((message, index) => {
      const [block] = message.message!.content as Array<{ id: string }>;
      if (!group.seen[index]) message.orphanedToolUseIds = [block!.id];
    });
  }

  private take(record: AntigravityLogRecord, project: boolean): boolean {
    this.records++;
    for (const field of record.newFields ?? []) this.newFields.add(field);
    const { step } = record;
    if (this.previous !== undefined && step <= this.previous)
      return this.fail(`step_index ${step} follows ${this.previous}`);
    this.previous = step;
    const group = this.group;
    if (group && !group.opaque && step > group.step + group.seen.length)
      this.closeGroup();
    if (
      record.type === "GENERIC" ||
      (record.type === "UNREADABLE" && record.generic)
    ) {
      const owner = this.group;
      if (!owner)
        return this.fail(
          `GENERIC at step ${step} has no owning planner record`,
        );
      // A result follows: a later record is not repeating the planner's error.
      this.plannerError = undefined;
      // Covered by its planner's placeholder.
      if (owner.opaque) return true;
      const index = step - owner.step - 1;
      owner.seen[index] = true;
      if (
        record.type === "GENERIC" &&
        record.status === "CANCELED" &&
        antigravityResultText(record.content) === CANCELED_CONTENT
      ) {
        // Never ran to a result: interrupted, as a call the log ends before.
        // A canceled record with any other content shows it, as an error.
        const call = owner.calls?.[index];
        if (call) {
          const [block] = call.message!.content as Array<{ id: string }>;
          call.orphanedToolUseIds = [block!.id];
        }
      } else if (project) {
        if (record.type === "UNREADABLE") this.unreadable.push(step);
        const id = antigravityStepToolId(
          this.conversationId,
          owner.step,
          index,
        );
        const content =
          record.type === "GENERIC"
            ? antigravityResultText(record.content)
            : `This result cannot be shown: YA cannot read its record in Antigravity's log (${record.reason}).`;
        const isError =
          record.type === "UNREADABLE" ||
          record.status === "ERROR" ||
          record.status === "INVALID" ||
          record.status === "CANCELED";
        const askQuestion = !isError ? owner.askQuestions?.[index] : undefined;
        const isCommand = owner.commandCalls?.[index] === true;
        const toolUseResult = askQuestion
          ? {
              questions: askQuestion.questions,
              answers: parseAntigravityAskQuestionAnswers(
                askQuestion.questions,
                content,
              ),
            }
          : isCommand &&
              record.type === "GENERIC" &&
              record.status !== "RUNNING"
            ? normalizeAntigravityCommandResult(content, record.exitCode)
            : undefined;
        const resultMessage = this.push({
          type: "user",
          uuid: `${id}:result`,
          timestamp: record.createdAt,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content,
                is_error: isError,
              },
            ],
          },
          ...(toolUseResult ? { toolUseResult } : {}),
        });
        if (record.type === "GENERIC" && record.status === "RUNNING") {
          const taskMatch = BACKGROUND_TASK_ID_RE.exec(content);
          if (taskMatch?.[1]) {
            this.backgroundTaskResults.set(taskMatch[1], resultMessage);
          }
        }
      }
      if (owner.seen.every(Boolean)) this.group = undefined;
      return true;
    }
    if (this.group?.opaque) this.group = undefined;
    // A failed planner's unanswered calls never ran: they are interrupted.
    if (this.group?.failed) this.closeGroup();
    if (this.group)
      return this.fail(
        `${record.type} at step ${step} is inside the calls of step ${this.group.step}`,
      );
    const plannerError = this.plannerError;
    this.plannerError = undefined;
    if (
      plannerError &&
      record.type === "ERROR_MESSAGE" &&
      record.error.includes(plannerError.text)
    ) {
      // The next step repeats the same failure, as a 1.5.14 cancel does.
      const index = this.messages.lastIndexOf(plannerError.message);
      if (index >= 0) this.messages.splice(index, 1);
    }
    // An unreadable record may have been a planner: whatever results follow
    // it are covered, as a planner placeholder's are.
    if (
      (record.type === "PLANNER_RESPONSE" && record.opaque) ||
      record.type === "UNREADABLE"
    )
      this.group = { step, seen: [], opaque: true };
    else if (record.type === "PLANNER_RESPONSE" && record.calls.length) {
      const askQuestions = record.calls.map((call) =>
        call.name === "ask_question"
          ? normalizeAntigravityAskQuestionInput(
              decodeAntigravityArgs(call.args),
            )
          : undefined,
      );
      const commandCalls = record.calls.map(
        (call) => call.name === "run_command",
      );
      this.group = {
        step,
        seen: record.calls.map(() => false),
        ...(askQuestions.some(Boolean) ? { askQuestions } : {}),
        ...(commandCalls.some(Boolean) ? { commandCalls } : {}),
        ...(record.error || record.canceled ? { failed: true as const } : {}),
        ...(project ? { calls: [] } : {}),
      };
    }
    if (project) this.project(record);
    return true;
  }

  private push(message: Message): Message {
    const full: Message = { ...message, session_id: this.conversationId };
    // A placeholder whose head held no time.
    if (!full.timestamp) delete full.timestamp;
    this.messages.push(full);
    return full;
  }

  private project(record: AntigravityLogRecord): void {
    const id = (part?: "thinking" | "text" | "error") =>
      antigravityStepMessageId(this.conversationId, record.step, part);
    const timestamp = record.createdAt;
    switch (record.type) {
      case "USER_INPUT":
        this.push({
          type: "user",
          uuid: id(),
          timestamp,
          message: {
            role: "user",
            content:
              record.clipped === undefined
                ? record.text
                : `${record.text}\n\n[agy logged only the beginning of this prompt; it left out the last ${record.clipped} bytes.]`,
          },
        });
        return;
      case "PLANNER_RESPONSE": {
        const assistant = (content: Message["message"]) => ({
          role: "assistant",
          ...(record.model ? { model: record.model } : {}),
          ...(record.usage ? { usage: record.usage } : {}),
          ...content,
        });
        if (record.thinking)
          this.push({
            type: "assistant",
            uuid: id("thinking"),
            timestamp,
            message: assistant({
              content: [{ type: "thinking", thinking: record.thinking }],
            }),
          });
        if (record.content)
          this.push({
            type: "assistant",
            uuid: id("text"),
            timestamp,
            message: assistant({ content: record.content }),
          });
        record.calls.forEach((call, index) => {
          const toolId = antigravityStepToolId(
            this.conversationId,
            record.step,
            index,
          );
          const normalized = normalizeAntigravityLogToolCall(
            call.name,
            call.args,
          );
          this.group?.calls?.push(
            this.push({
              type: "assistant",
              uuid: `${toolId}:call`,
              timestamp,
              message: assistant({
                content: [
                  {
                    type: "tool_use",
                    id: toolId,
                    name: normalized.name,
                    input: normalized.input,
                  },
                ],
              }),
            }),
          );
        });
        // A 1.5.14 cancel, or a 1.5.25 stream cut off by an outage, logs its
        // cause here and again in the very next step's ERROR_MESSAGE; only
        // that repetition drops this row.
        if (record.error) {
          const message = this.push({
            type: "error",
            uuid: id("error"),
            timestamp,
            error: record.error,
          });
          this.plannerError = { message, text: record.error };
        }
        return;
      }
      case "SYSTEM_MESSAGE": {
        // Reminders `agy` adds to the model's context are not shown, as the
        // live view and other providers' injected instructions are not. An
        // inbox delivery, such as a task's wake, explains the reply after it.
        if (!record.oversized && !record.content.startsWith(INBOX_MESSAGE))
          return;
        const inboxBody = extractAntigravityInboxContent(record.content);
        const terminalErrorMatch = inboxBody
          ? BACKGROUND_TASK_TERMINAL_ERROR_RE.exec(inboxBody)
          : null;
        if (terminalErrorMatch?.[1]) {
          const taskResult = this.backgroundTaskResults.get(
            terminalErrorMatch[1],
          );
          const blocks = taskResult?.message?.content;
          if (
            Array.isArray(blocks) &&
            blocks[0] &&
            typeof blocks[0] === "object" &&
            (blocks[0] as { type?: unknown }).type === "tool_result"
          ) {
            const block = blocks[0] as { content?: string; is_error?: boolean };
            block.is_error = true;
            if (typeof block.content === "string") {
              block.content = `${block.content}\n\n${inboxBody}`;
            }
          }
        }
        const preview = summarizeFirstLine(inboxBody, 120);
        this.push({
          type: "system",
          subtype: "informational",
          uuid: id(),
          timestamp,
          content: preview ?? "System message",
          details: [record.content],
        });
        return;
      }
      case "CHECKPOINT":
        this.push({
          type: "system",
          subtype: "compact_boundary",
          uuid: id(),
          timestamp,
          content: "Context compacted",
          compactSummaryText: record.content,
        });
        return;
      case "ERROR_MESSAGE":
        this.push({
          type: "error",
          uuid: id(),
          timestamp,
          error: record.error,
        });
        return;
      case "UNREADABLE":
        this.unreadable.push(record.step);
        this.push({
          type: "system",
          subtype: "informational",
          uuid: id(),
          timestamp,
          content:
            "This step cannot be shown: YA cannot read its record in Antigravity's log.",
          details: [`Why: ${record.reason}.`],
        });
        return;
      default:
        return;
    }
  }
}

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

function decodeAntigravityArgs(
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

/**
 * Projects a whole log from its lines: the census script's and the tests'
 * oracle, not the complete window. It holds each line whole and applies the
 * record limit but not the group rule, so a tool group over the limit shows
 * its results in full here (with the same message IDs).
 */
export async function projectAntigravityLog(
  lines: AsyncIterable<AntigravityLogLine>,
  options: { conversationId: string; ownerLive: boolean },
): Promise<AntigravityLogProjectionResult & { records: number }> {
  const projection = new AntigravityLogProjection(options.conversationId);
  for await (const line of lines) if (!projection.addLine(line)) break;
  return {
    ...projection.finish({ ownerLive: options.ownerLive }),
    records: projection.records,
  };
}
