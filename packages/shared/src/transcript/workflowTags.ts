import { decodeCodeModeOutput } from "../code-mode-output.js";
import { isRecord } from "../plain-record.js";
import {
  AcliStreamDecoder,
  initialAcliFormat,
  acliRecordFragments,
  type AcliOutputFragment,
} from "../acli-output.js";
import { parseShellToolOutput } from "./shellToolOutput.js";
import type { Message } from "./message.js";
import type { RenderItem, ToolCallItem } from "./items.js";
import type {
  Cursor,
  Schema,
  Stage,
  ToolPolicy,
  WorkflowAnnotation,
  WorkflowMarker,
  WorkflowSchemaFiles,
  WorkflowToolContext,
} from "./workflowAnnotation.js";

export type {
  WorkflowAnnotation,
  WorkflowMarker,
  WorkflowSchemaFiles,
  WorkflowToolContext,
};

interface WorkflowScanState {
  cursor?: Cursor;
  activated?: Schema;
  declarations: Map<string, string>;
}

const ACTIVATION = "@@visualization-schema/1 ";
const WORKFLOW_START = "[workflow][start]";
const WORKFLOW_END = "[workflow][end]";
const NO_TAGS: ToolPolicy = { containsTags: false, closed: false };
const INLINE_POLICY: ToolPolicy = { containsTags: true, view: "spans" };
const SEPARATE: Stage["presentation"] = { collect: false, order: 0 };

function key(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && !/[[\]\r\n]/.test(value)
  );
}

function prefix(line: string): string | undefined {
  return /^(?:\[[^[\]\r\n]+\])+/.exec(line)?.[0];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function policy(value: unknown, inherited: ToolPolicy): ToolPolicy | undefined {
  if (value === undefined) return inherited;
  if (
    !isRecord(value) ||
    (value.containsTags !== undefined &&
      typeof value.containsTags !== "boolean") ||
    (value.closed !== undefined && typeof value.closed !== "boolean")
  )
    return;
  if (
    value.view !== undefined &&
    value.view !== "spans" &&
    value.view !== "matching-lines"
  )
    return;
  if (
    value.whitelist !== undefined &&
    (!Array.isArray(value.whitelist) ||
      !value.whitelist.every(
        (path) => typeof path === "string" && prefix(path) === path,
      ))
  )
    return;
  return {
    containsTags: value.containsTags ?? false,
    closed: value.closed ?? false,
    view: value.view,
    whitelist: value.whitelist as string[] | undefined,
  };
}

function presentation(value: unknown): Stage["presentation"] | undefined {
  if (value === undefined) return SEPARATE;
  if (
    !isRecord(value) ||
    (value.collect !== undefined && typeof value.collect !== "boolean") ||
    (value.order !== undefined &&
      (typeof value.order !== "number" || !Number.isFinite(value.order)))
  )
    return;
  return { collect: value.collect ?? false, order: value.order ?? 0 };
}

function parseSchema(value: unknown): Schema | undefined {
  if (
    !isRecord(value) ||
    value.type !== "tagged-stages/1" ||
    typeof value.id !== "string" ||
    !value.id ||
    /\s/.test(value.id) ||
    !key(value.key) ||
    value.key === "workflow" ||
    typeof value.title !== "string" ||
    !Array.isArray(value.stages)
  )
    return;
  const rootPolicy = policy(value.toolOutput, NO_TAGS);
  const rootPresentation = presentation(value.presentation);
  if (!rootPolicy || !rootPresentation) return;
  const stages = new Map<string, Stage>();
  const root = `[${value.key}]`;
  stages.set(root, {
    title: value.title,
    policy: rootPolicy,
    presentation: rootPresentation,
  });
  function children(
    values: unknown[],
    parent: string,
    inherited: Stage,
    depth: number,
  ): boolean {
    if (depth > 32 || stages.size + values.length > 512) return false;
    for (const child of values) {
      if (
        !isRecord(child) ||
        !key(child.key) ||
        (child.title !== undefined && typeof child.title !== "string") ||
        (child.children !== undefined && !Array.isArray(child.children))
      )
        return false;
      const path = `${parent}[${child.key}]`;
      const childPolicy = policy(child.toolOutput, inherited.policy);
      const childPresentation = presentation(child.presentation);
      if (
        stages.has(path) ||
        stages.size >= 512 ||
        !childPolicy ||
        !childPresentation
      )
        return false;
      const stage = {
        title: `${inherited.title} › ${child.title ?? child.key}`,
        policy: childPolicy,
        presentation: childPresentation,
      };
      stages.set(path, stage);
      if (
        Array.isArray(child.children) &&
        !children(child.children, path, stage, depth + 1)
      )
        return false;
    }
    return true;
  }
  if (!children(value.stages, root, stages.get(root)!, 1)) return;
  return { id: value.id, title: value.title, root, stages };
}

function inlineSchema(operand: string): Schema | undefined {
  const value = parseJson(operand);
  if (!Array.isArray(value)) return;
  const paths: string[] = [];
  for (const entry of value) {
    const atoms = typeof entry === "string" ? [entry] : entry;
    if (!Array.isArray(atoms) || !atoms.length || !atoms.every(key)) return;
    paths.push(atoms.map((atom) => `[${atom}]`).join(""));
  }
  return {
    id: "",
    title: "",
    root: "",
    stages: new Map(),
    inline: new Set(paths),
  };
}

export function workflowSchemaReference(operand: string) {
  if (!/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(operand)) return;
  const fragment = operand.indexOf("#");
  return {
    path: fragment < 0 ? operand : operand.slice(0, fragment),
    id: fragment < 0 ? undefined : operand.slice(fragment + 1),
  };
}

// Interpret either a JSON file or a document containing fenced declarations.
// The browser's file resolver supplies bytes separately from transcript text.
export function readWorkflowSchema(
  text: string,
  operand: string,
): Schema | undefined {
  const reference = workflowSchemaReference(operand);
  if (!reference) return;
  const { id } = reference;
  const json = parseJson(text);
  if (isRecord(json)) {
    const schema = parseSchema(json);
    return schema && (id === undefined || schema.id === id)
      ? schema
      : undefined;
  }
  const declarations: Schema[] = [];
  for (const match of text.matchAll(/^```json\s*\r?\n([\s\S]*?)^```\s*$/gm)) {
    const value = parseJson(match[1] ?? "");
    if (!isRecord(value) || (id === undefined ? !value.type : value.id !== id))
      continue;
    const schema = parseSchema(value);
    if (!schema) return;
    declarations.push(schema);
  }
  return declarations.length === 1 ? declarations[0] : undefined;
}

function stage(cursor: Cursor): Stage {
  return (
    cursor.schema.stages.get(cursor.path) ?? {
      title: cursor.path.replace(/\]\[/g, " › ").replace(/^\[|\]$/g, ""),
      policy: cursor.schema.inline ? INLINE_POLICY : NO_TAGS,
      presentation: SEPARATE,
    }
  );
}

function pathTitle(schema: Schema, path: string): string {
  let current = "";
  let title = "";
  for (const atom of path.slice(1, -1).split("][")) {
    current += `[${atom}]`;
    title =
      schema.stages.get(current)?.title ??
      `${title ? `${title} › ` : ""}${atom}`;
  }
  return title;
}

function matchesTool(path: string, cursor: Cursor): boolean {
  if (cursor.schema.inline) return cursor.schema.inline.has(path);
  const effective = stage(cursor).policy;
  return (
    effective.containsTags &&
    (!effective.closed ||
      cursor.schema.stages.has(`${cursor.path}${path}`) ||
      effective.whitelist?.includes(path) === true)
  );
}

function toolOutputParts(item: ToolCallItem): string[] {
  const result = item.toolResult?.structured;
  if (item.toolName === "Exec") {
    const decoded = decodeCodeModeOutput(result ?? item.toolResult?.content);
    if (decoded) {
      const parts = decoded.parts
        .filter((part) => part.kind !== "script-status")
        .map((part) => part.text);
      return parts.length ? parts : [""];
    }
  }
  if (
    item.toolName === "Read" &&
    isRecord(result) &&
    result.type === "text" &&
    isRecord(result.file) &&
    typeof result.file.content === "string"
  ) {
    return [result.file.content];
  }
  const shell = ["bash", "exec_command", "shell_command"].includes(
    item.toolName.toLowerCase(),
  );
  if (
    isRecord(result) &&
    (typeof result.stdout === "string" || typeof result.stderr === "string")
  )
    return [
      typeof result.stdout === "string"
        ? result.stdout
        : shell
          ? ""
          : (item.toolResult?.content ?? ""),
      typeof result.stderr === "string" ? result.stderr : "",
    ];
  if (shell) {
    const text = item.toolResult?.content ?? "";
    const parsed = parseShellToolOutput(text, {
      bareExitCodeIsEnvelope: item.toolResult?.isError,
    });
    return [parsed.hasEnvelope ? parsed.output : text];
  }
  return [item.toolResult?.content ?? ""];
}

interface TextRange {
  start: number;
  end: number;
}

/** One line of scanned text; `end` includes its newline. */
interface ScannedLine extends TextRange {
  text: string;
}

/** Tracks Markdown code fences, separately for each interleaved source. */
class FenceTracker {
  private fence: string | undefined;
  private context = "data";
  private readonly suspended = new Map<string, string | undefined>();

  /** Resume the fence state of the source that owns the following lines. */
  enter(context: string | undefined): void {
    if (context === undefined || context === this.context) return;
    this.suspended.set(this.context, this.fence);
    this.context = context;
    this.fence = this.suspended.get(context);
  }

  /** Consume a line; true when it is a fence delimiter or lies inside one. */
  consume(line: string): boolean {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const { fence } = this;
    if (!delimiter) return fence !== undefined;
    if (!fence) this.fence = delimiter;
    else if (
      delimiter[0] === fence[0] &&
      delimiter.length >= fence.length &&
      /^ {0,3}(?:`+|~+)\s*$/.test(line)
    )
      this.fence = undefined;
    return true;
  }
}

/** Tests ascending positions against ordered ranges in one forward pass. */
function rangeMembership(
  ranges: readonly TextRange[] | undefined,
): (position: number) => boolean {
  let index = 0;
  return (position) => {
    while (ranges?.[index] && ranges[index]!.end <= position) index++;
    const range = ranges?.[index];
    return range !== undefined && range.start <= position;
  };
}

/** One text's scan. Lines run in order; each may move the cursor. */
interface WorkflowScan {
  readonly text: string;
  /** The cursor the text started under. */
  readonly initial: Cursor | undefined;
  /** Tool output is scoped to its call; assistant text moves the session. */
  readonly tool: boolean;
  readonly state: WorkflowScanState;
  readonly schemaFiles: WorkflowSchemaFiles | undefined;
  readonly annotation: WorkflowAnnotation;
  readonly visibleRanges: TextRange[];
  local: Cursor | undefined;
}

function showLine(scan: WorkflowScan, { start, end }: TextRange): void {
  const previous = scan.visibleRanges.at(-1);
  if (previous && previous.end >= start) previous.end = end;
  else scan.visibleRanges.push({ start, end });
}

function addMarker(
  scan: WorkflowScan,
  line: ScannedLine,
  marker: Omit<WorkflowMarker, "start" | "end">,
): void {
  if (scan.tool) showLine(scan, line);
  const { prefix: matched, title, kind, path, schemaRef } = marker;
  scan.annotation.markers.push({
    start: line.start,
    end: line.start + matched.length,
    prefix: matched,
    title,
    kind,
    ...(path ? { path } : {}),
    ...(schemaRef === undefined ? {} : { schemaRef }),
  });
}

/** The schema an activation names, and whether the text itself declares it. */
function resolveActivation(
  scan: WorkflowScan,
  operand: string,
): { schema?: Schema; embedded: boolean } {
  if (operand.startsWith("["))
    return { schema: inlineSchema(operand), embedded: false };
  if (!workflowSchemaReference(operand)) return { embedded: false };
  const declared = scan.tool
    ? readWorkflowSchema(scan.text, operand)
    : undefined;
  if (declared) return { schema: declared, embedded: true };
  const file = scan.schemaFiles?.[operand] ?? "";
  return { schema: readWorkflowSchema(file, operand), embedded: false };
}

/** Record a schema's stages; false when its id already names other stages. */
function declareSchema(state: WorkflowScanState, schema: Schema): boolean {
  const signature = schema.inline
    ? undefined
    : JSON.stringify([...schema.stages]);
  const previous = state.declarations.get(schema.id);
  if (previous !== undefined && previous !== signature) return false;
  if (signature) state.declarations.set(schema.id, signature);
  return true;
}

function scanActivation(scan: WorkflowScan, line: ScannedLine): void {
  const { state, tool } = scan;
  const operand = line.text.slice(ACTIVATION.length).trim();
  const isReference = workflowSchemaReference(operand) !== undefined;
  const { schema, embedded } = resolveActivation(scan, operand);
  if (!schema || !declareSchema(state, schema)) {
    addMarker(scan, line, {
      kind: "unresolved",
      prefix: line.text,
      title: operand,
      schemaRef: isReference ? operand : undefined,
    });
    return;
  }
  scan.local = schema.inline ? { schema, path: "" } : undefined;
  // A nested script owns its following output, not the caller's cursor.
  // Unscoped schema reads still activate subsequent assistant activity.
  if (!tool || !scan.initial) {
    state.activated = schema;
    state.cursor = scan.local;
  }
  if (tool && schema.inline) scan.annotation.view = "spans";
  addMarker(scan, line, {
    kind: "activation",
    prefix: line.text,
    title: schema.title,
    schemaRef: isReference && !embedded ? operand : undefined,
  });
}

function scanWorkflowStart(scan: WorkflowScan, line: ScannedLine): void {
  const { state } = scan;
  const match = /^\[workflow\]\[start\] id=(\S+) schema=(\S+)\s*$/.exec(
    line.text,
  );
  const { activated } = state;
  if (
    !match ||
    !activated ||
    activated.inline ||
    activated.id !== match[2] ||
    state.cursor
  )
    return;
  state.cursor = {
    schema: activated,
    path: activated.root,
    instance: match[1],
  };
  scan.local = state.cursor;
  addMarker(scan, line, {
    kind: "start",
    prefix: WORKFLOW_START,
    title: activated.title,
  });
}

function scanWorkflowEnd(scan: WorkflowScan, line: ScannedLine): void {
  const { state } = scan;
  const match =
    /^\[workflow\]\[end\] id=(\S+) status=(completed|blocked|failed)(?:\s|$)/.exec(
      line.text,
    );
  if (!match || !state.cursor || state.cursor.instance !== match[1]) return;
  addMarker(scan, line, {
    kind: "end",
    prefix: WORKFLOW_END,
    title: `${state.cursor.schema.title} · ${match[2]}`,
  });
  state.cursor = undefined;
  scan.local = undefined;
}

function scanStage(
  scan: WorkflowScan,
  line: ScannedLine,
  path: string,
  local: Cursor,
): void {
  const { tool, initial, state } = scan;
  const matched = tool
    ? matchesTool(path, local)
    : (local.schema.inline?.has(path) ?? local.schema.stages.has(path));
  if (!matched) return;
  const parent = initial?.path;
  const fullPath = tool ? `${parent ?? ""}${path}` : path;
  const title =
    tool && initial && initial.schema !== local.schema && parent
      ? `${stage(initial).title} › ${pathTitle(local.schema, path)}`
      : pathTitle(local.schema, fullPath);
  addMarker(scan, line, {
    kind: "stage",
    prefix: path,
    title,
    path: fullPath,
  });
  if (!tool) {
    state.cursor = { ...local, path };
    scan.local = state.cursor;
  }
}

/** Interpret one line that a fence does not hide from this kind of text. */
function scanTagLine(scan: WorkflowScan, line: ScannedLine): void {
  const path = prefix(line.text);
  if (!path) return;
  const { local } = scan;
  const ownsLifecycle = !scan.tool && !local?.schema.inline;
  if (ownsLifecycle && path === WORKFLOW_START) scanWorkflowStart(scan, line);
  else if (ownsLifecycle && path === WORKFLOW_END) scanWorkflowEnd(scan, line);
  else if (local) scanStage(scan, line, path, local);
}

function initialAnnotation(
  initial: Cursor | undefined,
  tool: boolean,
): WorkflowAnnotation {
  const annotation: WorkflowAnnotation = { markers: [] };
  if (!initial) return annotation;
  const { title, policy: toolPolicy } = stage(initial);
  if (initial.path) annotation.parent = { path: initial.path, title };
  if (tool && toolPolicy.containsTags)
    annotation.view = toolPolicy.view ?? "spans";
  return annotation;
}

function scanWorkflowText(
  text: string,
  initial: Cursor | undefined,
  tool: boolean,
  streaming: boolean,
  state: WorkflowScanState,
  schemaFiles?: WorkflowSchemaFiles,
  fenceContexts?: ReadonlyMap<number, string>,
  opaqueRanges?: readonly TextRange[],
): WorkflowAnnotation {
  const annotation = initialAnnotation(initial, tool);
  const scan: WorkflowScan = {
    text,
    initial,
    tool,
    state,
    schemaFiles,
    annotation,
    visibleRanges: [],
    local: initial,
  };
  const fences = new FenceTracker();
  const isOpaque = rangeMembership(opaqueRanges);
  let offset = 0;
  for (const raw of text.split("\n")) {
    const start = offset;
    fences.enter(fenceContexts?.get(start));
    offset += raw.length + 1;
    const line: ScannedLine = {
      text: raw.replace(/\r$/, ""),
      start,
      end: Math.min(offset, text.length),
    };
    if (tool && annotation.view !== "matching-lines") showLine(scan, line);
    // An unterminated last line may still be growing.
    if (streaming && offset > text.length) break;
    if (isOpaque(start)) continue;
    const fenced = fences.consume(line.text);
    if (!fenced && line.text.startsWith(ACTIVATION)) scanActivation(scan, line);
    else if (tool || !fenced) scanTagLine(scan, line);
  }
  if (tool && annotation.view) annotation.visibleRanges = scan.visibleRanges;
  return annotation;
}

function captureToolContext(
  initial: Cursor | undefined,
  state: WorkflowScanState,
  schemaFiles?: WorkflowSchemaFiles,
): WorkflowToolContext {
  return {
    initial: initial
      ? {
          ...initial,
          schema: {
            ...initial.schema,
            stages: [...initial.schema.stages],
            inline: initial.schema.inline
              ? [...initial.schema.inline]
              : undefined,
          },
        }
      : undefined,
    schemaFiles,
    declarations: [...state.declarations],
  };
}

function appendAnnotation(
  target: WorkflowAnnotation,
  source: WorkflowAnnotation,
  text: string,
) {
  const previous = target.outputText ?? "";
  const separator = previous && text ? "\n" : "";
  const offset = previous.length + separator.length;
  target.outputText = previous + separator + text;
  target.outputBoundaries ??= [];
  target.outputBoundaries.push(
    ...(source.outputBoundaries ?? [0]).map((start) => start + offset),
  );
  target.parent ??= source.parent;
  target.view ??= source.view;
  target.markers.push(
    ...source.markers.map((marker) => ({
      ...marker,
      start: marker.start + offset,
      end: marker.end + offset,
    })),
  );
  target.visibleRanges ??= [];
  target.visibleRanges.push(
    ...(source.visibleRanges ?? [{ start: 0, end: text.length }]).map(
      (range) => ({ start: range.start + offset, end: range.end + offset }),
    ),
  );
}

export function joinWorkflowOutputs(
  parts: readonly WorkflowAnnotation[],
): WorkflowAnnotation {
  const result: WorkflowAnnotation = { markers: [], outputText: "" };
  for (const part of parts)
    appendAnnotation(result, part, part.outputText ?? "");
  return result;
}

/** Match decoded prose/data once, then map only within those source fragments. */
export function projectWorkflowFragments(
  streams: readonly (readonly AcliOutputFragment[])[],
  context: WorkflowToolContext,
  state: WorkflowScanState = { declarations: new Map(context.declarations) },
) {
  const initial: Cursor | undefined = context.initial
    ? {
        ...context.initial,
        schema: {
          ...context.initial.schema,
          stages: new Map(context.initial.schema.stages),
          inline: context.initial.schema.inline
            ? new Set(context.initial.schema.inline)
            : undefined,
        },
      }
    : undefined;
  const data: WorkflowAnnotation = { markers: [], outputText: "" };
  const combined: WorkflowAnnotation = { markers: [], outputText: "" };
  const commentary: Record<string, WorkflowAnnotation> = {};
  for (const fragments of streams) {
    let text = "";
    let previousKind: AcliOutputFragment["kind"] | undefined;
    const fenceContexts = new Map<number, string>();
    const spans = fragments.map((fragment) => {
      if (
        text &&
        !text.endsWith("\n") &&
        (fragment.kind === "commentary" || previousKind === "commentary")
      )
        text += "\n";
      const start = text.length;
      fenceContexts.set(start, fragment.kind === "data" ? "data" : fragment.id);
      text += fragment.text;
      previousKind = fragment.kind;
      return { fragment, start, end: text.length };
    });
    const annotation = scanWorkflowText(
      text,
      initial,
      true,
      false,
      state,
      context.schemaFiles,
      fenceContexts,
      spans.filter((span) => span.fragment.opaque),
    );
    appendAnnotation(combined, annotation, text);
    const streamData: WorkflowAnnotation = {
      markers: [],
      outputText: "",
      parent: annotation.parent,
      view: annotation.view,
      visibleRanges: [],
    };
    let currentStage: WorkflowMarker | undefined;
    let dataStage: WorkflowMarker | undefined;
    let markerIndex = 0;
    let rangeIndex = 0;
    const ranges = annotation.visibleRanges ?? [{ start: 0, end: text.length }];
    for (const { fragment, start, end } of spans) {
      const markers: WorkflowMarker[] = [];
      while (
        annotation.markers[markerIndex] &&
        annotation.markers[markerIndex]!.start < end
      ) {
        const marker = annotation.markers[markerIndex++]!;
        if (marker.start >= start) markers.push(marker);
      }
      const visibleRanges: Array<{ start: number; end: number }> = [];
      while (ranges[rangeIndex] && ranges[rangeIndex]!.end <= start)
        rangeIndex++;
      for (
        let index = rangeIndex;
        ranges[index] && ranges[index]!.start < end;
        index++
      ) {
        const range = ranges[index]!;
        const left = Math.max(start, range.start),
          right = Math.min(end, range.end);
        if (left < right)
          visibleRanges.push({ start: left - start, end: right - start });
      }
      const local: WorkflowAnnotation = {
        markers: markers.map((marker) => ({
          ...marker,
          start: marker.start - start,
          end: marker.end - start,
        })),
        parent: currentStage?.path
          ? { path: currentStage.path, title: currentStage.title }
          : annotation.parent,
        view: annotation.view,
        visibleRanges,
      };
      if (fragment.kind === "commentary") commentary[fragment.id] = local;
      else {
        const offset = streamData.outputText!.length;
        if (
          annotation.view === "spans" &&
          currentStage &&
          currentStage !== dataStage &&
          !markers.some((marker) => marker.start === start)
        )
          streamData.markers.push({
            ...currentStage,
            prefix: "",
            start: offset,
            end: offset,
          });
        streamData.markers.push(
          ...local.markers.map((marker) => ({
            ...marker,
            start: marker.start + offset,
            end: marker.end + offset,
          })),
        );
        streamData.visibleRanges!.push(
          ...local.visibleRanges!.map((range) => ({
            start: range.start + offset,
            end: range.end + offset,
          })),
        );
        streamData.outputText += fragment.text;
      }
      for (const marker of markers) {
        if (marker.kind === "stage") currentStage = marker;
        else if (marker.kind === "activation") currentStage = undefined;
      }
      if (fragment.kind === "data") dataStage = currentStage;
    }
    appendAnnotation(data, streamData, streamData.outputText!);
  }
  return { data, combined, commentary };
}

/** Visible Markdown segments; boundaries render separately from trusted HTML. */
export function workflowCommentarySegments(
  text: string,
  annotation: WorkflowAnnotation,
) {
  const segments: Array<{ text: string; marker?: WorkflowMarker }> = [];
  for (const range of annotation.visibleRanges ?? [
    { start: 0, end: text.length },
  ]) {
    let offset = range.start;
    let marker: WorkflowMarker | undefined;
    for (const next of annotation.markers) {
      if (next.start < range.start || next.start >= range.end) continue;
      if (offset < next.start || marker)
        segments.push({ text: text.slice(offset, next.start), marker });
      marker = next;
      offset = next.end;
    }
    if (offset < range.end || marker)
      segments.push({ text: text.slice(offset, range.end), marker });
  }
  return segments;
}

interface WorkflowEvent {
  item: RenderItem;
  /** False when the item appears, true when its tool result arrives. */
  result: boolean;
}

/** The message that delivered a tool call's latest result, if loaded. */
function toolResultSource(item: ToolCallItem): Message | undefined {
  return [...item.sourceMessages].reverse().find((message) => {
    const content = message.message?.content ?? message.content;
    return (
      Array.isArray(content) &&
      content.some(
        (block) =>
          block.type === "tool_result" && block.tool_use_id === item.id,
      )
    );
  });
}

/** Attribute each item, and each tool result, to the message that brought it. */
function workflowEventsByMessage(
  items: RenderItem[],
): Map<Message, WorkflowEvent[]> {
  const events = new Map<Message, WorkflowEvent[]>();
  const add = (message: Message | undefined, event: WorkflowEvent) => {
    if (!message) return;
    const entries = events.get(message) ?? [];
    entries.push(event);
    events.set(message, entries);
  };
  for (const item of items) {
    if (item.isSubagent) continue;
    add(item.sourceMessages[0], { item, result: false });
    if (item.type === "tool_call" && item.toolResult)
      add(toolResultSource(item), { item, result: true });
  }
  return events;
}

/** Annotate output whose parts carry ACLI records; undefined for plain text. */
function annotateAcliResult(
  item: ToolCallItem,
  parts: readonly string[],
  cursor: Cursor | undefined,
  state: WorkflowScanState,
  schemaFiles: WorkflowSchemaFiles | undefined,
): WorkflowAnnotation | undefined {
  const complete = item.status !== "pending";
  const formats = parts.map((part) => initialAcliFormat(part, complete));
  if (!formats.some(Boolean)) return;
  const context = captureToolContext(cursor, state, schemaFiles);
  const isExec = item.toolName === "Exec";
  const jsonDeclared = !isExec && formats.includes("json");
  const streams = parts.map((part, index) =>
    new AcliStreamDecoder("unknown")
      .appendSnapshot(
        part,
        complete,
        isExec ? formats[index] === "json" : index === 0 && jsonDeclared,
      )
      .flatMap(({ id, record }) =>
        acliRecordFragments(`${index}:${id}`, record),
      ),
  );
  const projection = projectWorkflowFragments(streams, context, state);
  return { ...projection.combined, toolContext: context };
}

function annotatePlainResult(
  item: ToolCallItem,
  parts: readonly string[],
  cursor: Cursor | undefined,
  state: WorkflowScanState,
  schemaFiles: WorkflowSchemaFiles | undefined,
): WorkflowAnnotation {
  const text = parts.join("\n");
  const outputBoundaries: number[] = [];
  const annotation: WorkflowAnnotation = { markers: [], outputBoundaries };
  const visibleRanges: TextRange[] = [];
  let offset = 0;
  for (const part of parts) {
    outputBoundaries.push(offset);
    // Each result owns its fences and local activation. Joining
    // first would let one command reinterpret a sibling's stdout.
    const current = scanWorkflowText(
      part,
      cursor,
      true,
      item.status === "pending",
      state,
      schemaFiles,
    );
    annotation.parent = current.parent;
    if (current.view) annotation.view = current.view;
    annotation.markers.push(
      ...current.markers.map((marker) => ({
        ...marker,
        start: marker.start + offset,
        end: marker.end + offset,
      })),
    );
    for (const range of current.visibleRanges ?? [
      { start: 0, end: part.length },
    ]) {
      visibleRanges.push({
        start: range.start + offset,
        end: range.end + offset,
      });
    }
    if (offset + part.length < text.length)
      visibleRanges.push({
        start: offset + part.length,
        end: offset + part.length + 1,
      });
    offset += part.length + 1;
  }
  if (annotation.view) annotation.visibleRanges = visibleRanges;
  if (annotation.view && text !== item.toolResult?.content)
    annotation.outputText = text;
  return annotation;
}

/** Preserve invocation-time context while visiting results in arrival order. */
export function annotateWorkflowTags(
  messages: Message[],
  items: RenderItem[],
  schemaFiles?: WorkflowSchemaFiles,
): RenderItem[] {
  const events = workflowEventsByMessage(items);
  const annotations = new Map<RenderItem, WorkflowAnnotation>();
  const calls = new Map<ToolCallItem, { cursor?: Cursor; turn: number }>();
  let turn = 0;
  const state: WorkflowScanState = { declarations: new Map() };

  function invokeTool(item: ToolCallItem) {
    const { cursor } = state;
    calls.set(item, { cursor, turn });
    if (cursor?.path)
      annotations.set(item, {
        markers: [],
        parent: { path: cursor.path, title: stage(cursor).title },
      });
  }

  function receiveResult(item: ToolCallItem) {
    const call = calls.get(item);
    if (call?.turn !== turn || !item.toolResult) return;
    const parts = toolOutputParts(item);
    annotations.set(
      item,
      annotateAcliResult(item, parts, call.cursor, state, schemaFiles) ??
        annotatePlainResult(item, parts, call.cursor, state, schemaFiles),
    );
  }

  function visit({ item, result }: WorkflowEvent) {
    if (
      item.type === "user_prompt" ||
      (item.type === "system" && item.subtype === "compact_boundary")
    ) {
      turn++;
      state.cursor = undefined;
      state.activated = undefined;
      state.declarations = new Map();
    } else if (item.type === "text") {
      const streaming = item.isStreaming === true;
      annotations.set(
        item,
        scanWorkflowText(
          item.text,
          state.cursor,
          false,
          streaming,
          state,
          schemaFiles,
        ),
      );
    } else if (item.type === "tool_call") {
      if (result) receiveResult(item);
      else invokeTool(item);
    }
  }

  for (const message of messages) {
    for (const event of events.get(message) ?? []) visit(event);
  }
  return items.map((item) => {
    const workflow = annotations.get(item);
    return workflow &&
      (workflow.markers.length ||
        workflow.parent ||
        workflow.view ||
        workflow.toolContext)
      ? { ...item, workflow }
      : item;
  });
}
