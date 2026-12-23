import { decodeCodeModeOutput } from "../code-mode-output.js";
import { unwrapCodexCommandExecutionShell } from "../codex-tool-correlation.js";
import { asRecord, isRecord } from "../plain-record.js";
import { agentResultMetadataText } from "./agentResults.js";
import { getDisplayBashCommandFromInput } from "./bashCommand.js";
import { commandActivityTokens } from "./commandActivity.js";
import type { ToolCallItem } from "./items.js";
import { localAppUrls } from "./localAppUrls.js";
import type { ContentBlock } from "./message.js";
import type { TranscriptProjectionMemo } from "./projectionMemo.js";
import { rawPatchHeaderPath } from "./rawPatchPaths.js";
import { collectToolOutputFacts } from "./shellFolding.js";
import {
  getCommandResultMeta,
  parseShellToolOutput,
  shellResultText,
} from "./shellToolOutput.js";
import { canonicalizeToolName } from "./toolNames.js";
import { countGrepMatches, countOutputLines } from "./toolOutputCounts.js";
import type { TrimmedToolOutput } from "./trimmedToolOutput.js";

/** Text this short stays: it costs little and often is the fact itself. */
const MAX_KEPT_TEXT = 200;
/** Activity labels and tooltips bound their own text well below this. */
const MAX_LABEL_TEXT = 1000;
const MAX_PATH_TEXT = 4096;
/** Activity names are one clipped line, so only their start must match. */
const COMMAND_PREVIEW_CHARS = 300;
/** Fields a result with no known labels may keep before it is emptied. */
const MAX_UNKNOWN_TOOL_CHARS = 2000;
/** Below this, a body is not worth a hydration request. */
export const MIN_OMITTED_CHARS = 256;
/** Stands for omitted result text: still non-empty, never mistaken for it. */
export const OMITTED_TEXT = "…";

const PATH_FIELDS = new Set([
  "file_path",
  "filePath",
  "path",
  "absolutePath",
  "notebook_path",
  "cwd",
  "workdir",
]);
const RAW_PATCH_FIELDS = new Set(["_rawPatch", "rawPatch", "patch"]);
/** Input arrays that hold file text and that no label counts. */
const BODY_ARRAY_FIELDS = new Set(["edits", "_structuredPatch"]);

interface LabelFields {
  /** Input fields an activity label quotes. */
  input?: readonly string[];
  /** Result fields an activity label quotes. */
  result?: readonly string[];
  /** Result arrays whose length or members the view reads. */
  counted?: readonly string[];
}

const TASK_POLL: LabelFields = { counted: ["tasks"] };

/** Keyed by canonical tool name. Every tool here has a label or a fold. */
const LABEL_FIELDS: Readonly<Record<string, LabelFields>> = {
  Bash: { input: ["description"] },
  Read: {},
  Write: {},
  Edit: {},
  Glob: { input: ["pattern", "glob"] },
  Grep: { input: ["pattern", "glob"] },
  WebSearch: {
    input: ["query", "queries", "url", "pattern"],
    counted: ["results", "content"],
  },
  WebFetch: { input: ["url"] },
  Web: { input: ["q", "ref_id", "pattern"], counted: ["pages"] },
  Task: { input: ["description"] },
  spawn_agent: {
    input: ["description", "task", "objective", "message", "prompt"],
  },
  SendMessage: { input: ["to", "summary"] },
  Skill: { input: ["skill", "args"] },
  Exec: { input: ["cmd"] },
  WriteStdin: { input: ["chars", "command", "cmd"] },
  BashOutput: {},
  TaskOutput: TASK_POLL,
  task_output: TASK_POLL,
  get_command_or_subagent_output: TASK_POLL,
  KillShell: { result: ["message"] },
};

/** Tools whose default result label is a count of plain output lines. */
const LINE_COUNT_TOOLS = new Set(["Read", "Glob", "Grep"]);

interface Reduction {
  labels: ReadonlySet<string>;
  keepsArray: (field: string) => boolean;
  /** Replaces long unlabelled text; absent keeps its start instead. */
  omittedText?: string;
  readsRawPatch?: boolean;
  omittedChars: number;
  keptChars: number;
}

function fieldLabels(toolName: string): LabelFields | undefined {
  const canonical = canonicalizeToolName(toolName);
  return Object.hasOwn(LABEL_FIELDS, canonical)
    ? LABEL_FIELDS[canonical]
    : undefined;
}

export function boundText(text: string, maxLength: number): string {
  // Never split a surrogate pair.
  const last = text.charCodeAt(maxLength - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength;
  return `${text.slice(0, end)}${OMITTED_TEXT}`;
}

function textSize(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object") return 4;
  let size = 0;
  for (const nested of Object.values(value)) size += 4 + textSize(nested);
  return size;
}

function reduceText(text: string, field: string, state: Reduction): string {
  let kept = text;
  if (PATH_FIELDS.has(field) && text.length <= MAX_PATH_TEXT) {
    // A path cut short would name a different file.
  } else if (state.readsRawPatch && RAW_PATCH_FIELDS.has(field)) {
    kept = text
      .split("\n")
      .filter((line) => rawPatchHeaderPath(line))
      .join("\n");
  } else if (state.labels.has(field)) {
    if (text.length > MAX_LABEL_TEXT) kept = boundText(text, MAX_LABEL_TEXT);
  } else if (text.length > MAX_KEPT_TEXT) {
    kept = state.omittedText ?? boundText(text, MAX_KEPT_TEXT);
  }
  state.omittedChars += text.length - kept.length;
  state.keptChars += kept.length;
  return kept;
}

/** Same shape with long text removed, so display contracts parse it alike. */
function reduceValue(
  value: unknown,
  field: string,
  state: Reduction,
  isRoot = false,
): unknown {
  if (typeof value === "string") return reduceText(value, field, state);
  if (Array.isArray(value)) {
    if (!isRoot && !state.keepsArray(field)) {
      if (value.length === 0) return value;
      state.omittedChars += textSize(value);
      return [];
    }
    let changed = false;
    const next = value.map((item) => {
      const reduced = reduceValue(item, field, state);
      changed ||= reduced !== item;
      return reduced;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;
  let next: Record<string, unknown> | undefined;
  for (const key of Object.keys(value)) {
    state.keptChars += key.length;
    const reduced = reduceValue(value[key], key, state);
    if (reduced === value[key]) continue;
    next ??= { ...value };
    next[key] = reduced;
  }
  return next ?? value;
}

/**
 * Shorten a command only when its activity name and tooltip still read the
 * same: a launcher wrapper, a long setup prefix or an open quote can move the
 * part they quote beyond the cut.
 */
function reduceCommand(command: string): string {
  if (command.length <= MAX_LABEL_TEXT) return command;
  // Codex's live and saved copies are paired after removing this wrapper,
  // which a cut would leave unterminated.
  if (unwrapCodexCommandExecutionShell(command) !== null) return command;
  const reduced = boundText(command, MAX_LABEL_TEXT);
  const full = getDisplayBashCommandFromInput({ command });
  const cut = getDisplayBashCommandFromInput({ command: reduced });
  if (
    full.slice(0, COMMAND_PREVIEW_CHARS) !== cut.slice(0, COMMAND_PREVIEW_CHARS)
  )
    return command;
  const fullTokens = commandActivityTokens(full);
  const cutTokens = commandActivityTokens(cut);
  const fullPreview = fullTokens.join(" ");
  const cutPreview = cutTokens.join(" ");
  if (
    fullPreview.slice(0, COMMAND_PREVIEW_CHARS) !==
    cutPreview.slice(0, COMMAND_PREVIEW_CHARS)
  )
    return command;
  // A quoted path is shown by its basename, which a cut would change.
  const cutQuotedPath = fullTokens.some(
    (token) => /^["'](?:\/|\.\.?\/)/.test(token) && !cutTokens.includes(token),
  );
  return cutQuotedPath ? command : reduced;
}

/** Whether any text is left that tells this call from another. */
function identifiesCall(input: unknown): boolean {
  if (typeof input === "string") return input.trim() !== "";
  if (!input || typeof input !== "object") return false;
  return Object.values(input).some(identifiesCall);
}

export interface ReducedToolInput {
  input: unknown;
  omittedChars: number;
}

/**
 * The input of a completed routine call without its bodies. `linksPolls` keeps
 * a command whole because a later poll's row can quote it. Something that
 * identifies the call always remains: a client pairs the live and saved copies
 * of a Codex call, whose IDs can differ, by their input.
 */
export function reduceToolInput(
  toolName: string,
  input: unknown,
  linksPolls: boolean,
): ReducedToolInput {
  const canonical = canonicalizeToolName(toolName);
  const fields = fieldLabels(toolName);
  const isBash = canonical === "Bash";
  const state: Reduction = {
    labels: new Set(fields?.input),
    // Labels count and quote members of known tools' input arrays.
    keepsArray: (field) => !!fields && !BODY_ARRAY_FIELDS.has(field),
    // Labels skip empty text. With no label to mislead, a start identifies.
    omittedText: fields ? "" : undefined,
    readsRawPatch: canonical === "Edit",
    omittedChars: 0,
    keptChars: 0,
  };
  let source = input;
  const restored: Record<string, string> = {};
  if (isBash && isRecord(input)) {
    const withoutCommands: Record<string, unknown> = { ...input };
    for (const field of ["command", "cmd"]) {
      const command = input[field];
      if (typeof command !== "string") continue;
      const kept = linksPolls ? command : reduceCommand(command);
      restored[field] = kept;
      withoutCommands[field] = "";
      state.omittedChars += command.length - kept.length;
    }
    source = withoutCommands;
  }
  const field =
    canonical === "Edit" && typeof input === "string" ? "_rawPatch" : "";
  const reduced = reduceValue(source, field, state, true);
  const next =
    isBash && isRecord(reduced) ? { ...reduced, ...restored } : reduced;
  if (state.omittedChars < MIN_OMITTED_CHARS || !identifiesCall(next))
    return { input, omittedChars: 0 };
  return { input: next, omittedChars: state.omittedChars };
}

/** Failure a provider reports only inside the result, not as `is_error`. */
export function toolResultReportsFailure(item: ToolCallItem): boolean {
  const { content = "", structured } = item.toolResult ?? {};
  const record = asRecord(structured);
  if (record) {
    if (record.interrupted === true || record.success === false) return true;
    const statuses = [record.status, asRecord(record.task)?.status];
    if (
      statuses.some(
        (status) =>
          status === "failed" || status === "error" || status === "timeout",
      )
    )
      return true;
  }
  const { exitCode } = getCommandResultMeta(structured);
  if (exitCode !== undefined) return exitCode !== 0;
  const canonical = canonicalizeToolName(item.toolName);
  if (canonical === "WriteStdin" || canonical === "Exec") {
    const decoded = decodeCodeModeOutput(structured ?? content);
    if (decoded)
      return decoded.parts.some(
        (part) => part.kind === "command-output" && !!part.exitCode,
      );
  }
  if (canonical !== "WriteStdin" && canonical !== "Bash") return false;
  return !!parseShellToolOutput(content).exitCode;
}

export interface ReducedToolResult {
  content: ContentBlock["content"];
  facts: TrimmedToolOutput;
  reduceStructured: (structured: unknown) => unknown;
  omittedChars: () => number;
}

/**
 * Plan the reduction of a completed routine result, or null to keep it whole.
 * Facts describe the complete result even where only one copy is reduced.
 */
export function reduceToolResult(
  item: ToolCallItem,
  block: ContentBlock,
  memo?: TranscriptProjectionMemo,
): ReducedToolResult | null {
  const canonical = canonicalizeToolName(item.toolName);
  const fields = fieldLabels(item.toolName);
  // An agent launch acknowledgement is short and its text is parsed as data.
  if (canonical === "spawn_agent") return null;

  const structured = item.toolResult?.structured;
  const facts: TrimmedToolOutput = collectToolOutputFacts(item, memo).facts;

  if (canonical === "WriteStdin") {
    const parsed = parseShellToolOutput(
      shellResultText(structured ?? block.content),
    );
    // "No output" and "still running" are read from the text itself.
    if (!parsed.output.trim()) return null;
    if (
      typeof block.content === "string" &&
      !parseShellToolOutput(block.content).output.trim()
    )
      return null;
    facts.lineCount = countOutputLines(parsed.output);
    if (parsed.wallTime) facts.wallTime = parsed.wallTime;
  } else if (
    LINE_COUNT_TOOLS.has(canonical) &&
    typeof block.content === "string"
  ) {
    facts.lineCount = countOutputLines(block.content);
  }
  const search = canonical === "Grep" ? asRecord(structured) : null;
  if (search?.mode === "content") {
    facts.matchCount =
      (Array.isArray(search.matches) ? search.matches.length : 0) ||
      countGrepMatches(
        typeof search.content === "string" ? search.content : undefined,
      );
  }

  const appUrls = [...new Set(localAppUrls(block.content))];
  if (appUrls.length > 0) facts.appUrls = appUrls;

  const counted = new Set(fields?.counted);
  const state: Reduction = {
    labels: new Set(fields?.result),
    keepsArray: (field) => counted.has(field),
    omittedText: OMITTED_TEXT,
    // An access log of distinct URLs can carry most of its body as links.
    omittedChars: -textSize(appUrls),
    keptChars: 0,
  };

  let content = block.content;
  if (Array.isArray(content)) {
    state.omittedChars += textSize(content);
    content = [];
  } else {
    content = reduceValue(content, "content", state) as typeof content;
  }
  if (canonical === "Task" && content !== block.content) {
    // Without a structured result the projection reads usage from the text.
    const metadata = agentResultMetadataText(block);
    if (metadata)
      content = Array.isArray(content)
        ? [{ type: "text", text: metadata }]
        : metadata;
  }

  return {
    content,
    facts,
    reduceStructured(value) {
      const keptBefore = state.keptChars;
      const reduced = reduceValue(value, "", state, true);
      const kept = state.keptChars - keptBefore;
      if (fields || kept <= MAX_UNKNOWN_TOOL_CHARS) return reduced;
      state.omittedChars += kept;
      return {};
    },
    omittedChars: () => state.omittedChars,
  };
}
