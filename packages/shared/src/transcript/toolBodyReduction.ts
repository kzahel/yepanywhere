import { decodeCodeModeOutput } from "../code-mode-output.js";
import { asRecord, isRecord } from "../plain-record.js";
import { agentResultMetadataText } from "./agentResults.js";
import { getDisplayBashCommandFromInput } from "./bashCommand.js";
import { compactCommandActivityPreview } from "./commandActivity.js";
import type { ToolCallItem } from "./items.js";
import { localAppUrls } from "./localAppUrls.js";
import type { ContentBlock } from "./message.js";
import type { TranscriptProjectionMemo } from "./projectionMemo.js";
import { rawPatchHeaderPath } from "./rawPatchPaths.js";
import { collectToolOutputFacts } from "./shellFolding.js";
import {
  readShellPoll,
  ShellPollResultSchema,
  type ShellPollReading,
} from "./shellPollResult.js";
import {
  getCommandResultMeta,
  parseShellToolOutput,
} from "./shellToolOutput.js";
import { readSkillCommand } from "./skillRead.js";
import { canonicalizeToolName } from "./toolNames.js";
import { countGrepMatches, countOutputLines } from "./toolOutputCounts.js";
import type { TrimmedToolOutput } from "./trimmedToolOutput.js";

/** Text this short stays: it costs little and often is the fact itself. */
const MAX_KEPT_TEXT = 200;
/** Labels that bound a command or typed input keep far less than this. */
const MAX_COMMAND_TEXT = 1000;
/** Tooltips quote less than this of a command. */
const COMMAND_TOOLTIP_CHARS = 300;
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
  /** Input fields an activity label or its tooltip quotes in full. */
  input?: readonly string[];
  /** Input fields whose start is enough for the label. */
  boundedInput?: readonly string[];
  /** Result fields an activity label quotes in full. */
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
  WebFetch: { input: ["url"], result: ["codeText"] },
  Web: {
    input: ["q", "ref_id", "pattern"],
    result: ["url"],
    counted: ["pages"],
  },
  Task: { input: ["description"] },
  SendMessage: { input: ["to", "summary"] },
  Skill: { input: ["skill", "args"], result: ["commandName"] },
  Exec: { boundedInput: ["cmd"] },
  WriteStdin: { input: ["command", "cmd"], boundedInput: ["chars"] },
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
  boundedLabels?: ReadonlySet<string>;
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
  if (PATH_FIELDS.has(field)) {
    // A path cut short would name a different file.
  } else if (state.readsRawPatch && RAW_PATCH_FIELDS.has(field)) {
    kept = text
      .split("\n")
      .filter((line) => rawPatchHeaderPath(line))
      .join("\n");
  } else if (state.labels.has(field)) {
    // Quoted in full.
  } else if (state.boundedLabels?.has(field)) {
    if (text.length > MAX_COMMAND_TEXT) {
      const cut = boundText(text, MAX_COMMAND_TEXT);
      if (readsSameSkill(text, cut)) kept = cut;
    }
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
  if (command.length <= MAX_COMMAND_TEXT) return command;
  const reduced = boundText(command, MAX_COMMAND_TEXT);
  const full = getDisplayBashCommandFromInput({ command });
  const cut = getDisplayBashCommandFromInput({ command: reduced });
  if (
    full.slice(0, COMMAND_TOOLTIP_CHARS) !== cut.slice(0, COMMAND_TOOLTIP_CHARS)
  )
    return command;
  // A row clips its preview by width alone, so all of it must match. It ends
  // with the command's first real step; later steps and their output can go.
  return compactCommandActivityPreview(full) ===
    compactCommandActivityPreview(cut)
    ? reduced
    : command;
}

/** A script's label names the skill its command reads. */
function readsSameSkill(command: string, cut: string): boolean {
  const full = readSkillCommand(command.trim());
  const kept = readSkillCommand(cut.trim());
  return full?.name === kept?.name && full?.onlyRead === kept?.onlyRead;
}

export interface ReducedToolInput {
  input: unknown;
  omittedChars: number;
}

/**
 * The input of a completed routine call without its bodies. `linksPolls` keeps
 * a command whole because a later poll's row can quote it.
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
    boundedLabels: new Set(fields?.boundedInput),
    // Labels count and quote members of known tools' input arrays.
    keepsArray: (field) => !!fields && !BODY_ARRAY_FIELDS.has(field),
    // Labels skip empty text. With no label to mislead, a start helps.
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
  if (state.omittedChars < MIN_OMITTED_CHARS) return { input, omittedChars: 0 };
  return { input: next, omittedChars: state.omittedChars };
}

/** Both copies of a poll's output, each scanned once. */
export interface ShellPollReadings {
  /** The copy the row reads, absent when the row cannot read it. */
  shown?: ShellPollReading;
  content: ShellPollReading;
}

export function shellPollReadings(
  item: ToolCallItem,
): ShellPollReadings | undefined {
  if (canonicalizeToolName(item.toolName) !== "WriteStdin") return undefined;
  const { content = "", structured } = item.toolResult ?? {};
  const contentReading = readShellPoll(content);
  if (structured === undefined || structured === null)
    return { shown: contentReading, content: contentReading };
  const shown = ShellPollResultSchema.safeParse(structured);
  return {
    ...(shown.success ? { shown: readShellPoll(shown.data) } : {}),
    content: contentReading,
  };
}

/** The result itself and every task it reports on. */
function resultReports(structured: unknown): Record<string, unknown>[] {
  const record = asRecord(structured);
  const tasks: unknown[] = Array.isArray(record?.tasks) ? record.tasks : [];
  return [record, record?.task, ...tasks].filter(isRecord);
}

function textReportsNonzeroExit(value: unknown): boolean {
  const parts =
    decodeCodeModeOutput(value)?.parts ??
    (typeof value === "string" ? [{ kind: "text" as const, text: value }] : []);
  return parts.some((part) =>
    part.kind === "command-output"
      ? !!part.exitCode
      : !!parseShellToolOutput(part.text, { bareExitCodeIsEnvelope: true })
          .exitCode,
  );
}

/**
 * Whether any copy of the result, or any task it reports on, has a nonzero
 * exit. A zero elsewhere proves nothing: the copies can disagree.
 */
function reportsNonzeroExit(
  structured: unknown,
  content: ContentBlock["content"],
): boolean {
  const reports = resultReports(structured);
  return (
    reports.some((report) =>
      [
        getCommandResultMeta(report).exitCode,
        report.exitCode,
        report.exit_code,
      ].some((code) => typeof code === "number" && code !== 0),
    ) ||
    [
      ...new Set([
        content,
        structured,
        ...reports.flatMap(({ stdout, content: text, output }) => [
          stdout,
          text,
          output,
        ]),
      ]),
    ].some(textReportsNonzeroExit)
  );
}

/** Failure a provider reports only inside the result, not as `is_error`. */
export function toolResultReportsFailure(
  structuredCopies: readonly unknown[],
  content: ContentBlock["content"],
): boolean {
  return structuredCopies.some(
    (structured) =>
      resultReports(structured).some(
        ({ interrupted, success, status }) =>
          interrupted === true ||
          success === false ||
          status === "failed" ||
          status === "error" ||
          status === "timeout",
      ) || reportsNonzeroExit(structured, content),
  );
}

/**
 * Each distinct URL where it first and last appears. Spellings of one app share
 * a link, which takes its place from the first and its label from the last.
 */
function firstAndLast(urls: readonly string[]): string[] {
  const last = new Map(urls.map((url, index) => [url, index]));
  const seen = new Set<string>();
  return urls.filter((url, index) => {
    const isFirst = !seen.has(url);
    seen.add(url);
    return isFirst || last.get(url) === index;
  });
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
  poll?: ShellPollReadings,
): ReducedToolResult | null {
  const canonical = canonicalizeToolName(item.toolName);
  const fields = fieldLabels(item.toolName);

  const structured = item.toolResult?.structured;
  const facts: TrimmedToolOutput = collectToolOutputFacts(item, memo).facts;

  if (poll) {
    // "No output" and "still running" are read from the text itself.
    const isBlank = (reading: ShellPollReading) =>
      !reading.parsed.output.trim();
    if (typeof block.content === "string" && isBlank(poll.content)) return null;
    if (poll.shown && !isBlank(poll.shown)) {
      const { parsed } = poll.shown;
      facts.lineCount = countOutputLines(parsed.output);
      // The row can quote it whole, so a run-on line is not worth carrying.
      if ((parsed.wallTime?.length ?? 0) > MAX_KEPT_TEXT) return null;
      if (parsed.wallTime) facts.wallTime = parsed.wallTime;
    } else if (poll.shown && structured !== undefined) return null;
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

  const appUrls = firstAndLast(localAppUrls(block.content));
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
    content = [{ type: "text", text: OMITTED_TEXT }];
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
