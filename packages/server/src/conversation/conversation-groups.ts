import { createHash } from "node:crypto";
import {
  MAX_FAILURE_EXIT_CODE,
  MAX_FAILURE_MESSAGE_LENGTH,
  MAX_ID_LENGTH,
  MAX_MEDIA_DESCRIPTION_LENGTH,
  MAX_MESSAGE_CONTENT_ITEMS,
  MAX_TEXT_LENGTH,
  MAX_TOOL_NAME_LENGTH,
  MAX_UNKNOWN_KIND_LENGTH,
  MIN_FAILURE_EXIT_CODE,
  TimestampSchema,
  type Content,
  type ConversationMessage,
  type ActivityState,
} from "@yep-anywhere/shared/conversation-snapshot";
import type {
  Message,
  ContentBlock,
} from "@yep-anywhere/shared/transcript/message";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type {
  RenderItem,
  SystemItem,
  TaskNotificationItem,
  TextItem,
  ToolCallItem,
  UserPromptItem,
} from "@yep-anywhere/shared/transcript/items";
import { getCommandResultMeta } from "@yep-anywhere/shared/transcript/shellToolOutput";

function boundedText(text: string, count: number): string {
  // Avoid splitting surrogate pairs, and avoid allocating the unbounded tail.
  let end = 0;
  for (const character of text) {
    if (count-- <= 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

function derivedId(prefix: string, source: string): string {
  const id = `${prefix}:${source}`;
  return Array.from(id).length <= MAX_ID_LENGTH
    ? id
    : `${prefix}:sha256:${createHash("sha256").update(source).digest("hex")}`;
}

function timestamp(message: Message | undefined): string | null {
  const value = message?.timestamp;
  if (!value || !TimestampSchema.safeParse(value).success) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value
    ? value
    : null;
}

interface Group {
  message: ConversationMessage;
  pendingTools: string[];
  dropped: boolean;
  droppedFailure: boolean;
  byteLimited: boolean;
  active: boolean;
  terminal: boolean;
  unavailable: boolean;
  activity: { tools: number; failed: number } | null;
}

function group(id: string, role: "user" | "agent", date: string | null): Group {
  return {
    message: {
      id,
      role,
      createdAt: date,
      state: "complete",
      truncated: false,
      content: [],
    },
    pendingTools: [],
    dropped: false,
    droppedFailure: false,
    byteLimited: false,
    active: false,
    terminal: false,
    unavailable: false,
    activity: null,
  };
}

function append(target: Group, content: Content): void {
  // Reserve the last row for an honest omission notice. Never silently discard
  // a late failure after the content-count ceiling is reached.
  if (target.message.content.length >= MAX_MESSAGE_CONTENT_ITEMS - 1) {
    // A row ceiling is not byte pressure: the message reports `truncated` and
    // carries the omission notice, and coverage stays honest without claiming
    // a payload limit the request never approached.
    target.dropped = true;
    target.droppedFailure ||= content.kind === "failure";
    target.message.truncated = true;
    return;
  }
  target.message.content.push(content);
}

function flushActivity(target: Group): void {
  const activity = target.activity;
  if (!activity) return;
  append(target, {
    kind: "activity",
    summary: `${activity.tools} tool call${activity.tools === 1 ? "" : "s"}`,
    toolCount: activity.tools,
    failedToolCount: activity.failed,
  });
  target.activity = null;
}

function text(
  target: Group,
  value: string,
  format: "plain" | "markdown",
): void {
  flushActivity(target);
  const bounded = boundedText(value, MAX_TEXT_LENGTH);
  target.message.truncated ||= bounded !== value;
  target.byteLimited ||= bounded !== value;
  if (bounded) append(target, { kind: "text", format, text: bounded });
}

function failureText(target: Group, value: string): string {
  const bounded = boundedText(value, MAX_FAILURE_MESSAGE_LENGTH);
  target.message.truncated ||= bounded !== value;
  target.byteLimited ||= bounded !== value;
  return bounded;
}

function unsupported(target: Group, sourceType: string): void {
  flushActivity(target);
  target.message.truncated = true;
  target.unavailable = true;
  append(target, {
    kind: "unknown",
    originalKind: "unsupported-content",
    raw: {
      kind: "unsupported-content",
      sourceType: boundedText(sourceType, MAX_UNKNOWN_KIND_LENGTH),
      message: "Open the full client for this content",
    },
  });
}

function blocks(
  target: Group,
  content: string | ContentBlock[],
  sourceId: string,
): void {
  if (typeof content === "string") {
    text(target, content, "plain");
    return;
  }
  content.forEach((block, index) => {
    if (block.type === "text" && typeof block.text === "string")
      text(target, block.text, "plain");
    else if (["image", "input_image", "document"].includes(block.type)) {
      flushActivity(target);
      append(target, {
        kind: "media",
        mediaId: derivedId("unavailable", `${sourceId}:${index}`),
        description: "Media requires the full client",
        availability: "unavailable",
      });
    } else unsupported(target, block.type);
  });
}

function tool(target: Group, item: ToolCallItem): void {
  target.terminal = false;
  target.message.state = item.status === "aborted" ? "interrupted" : "complete";
  target.activity ??= { tools: 0, failed: 0 };
  target.activity.tools++;
  if (item.status === "error") target.activity.failed++;
  if (item.status === "pending") target.pendingTools.push(item.toolName);
  if (item.status === "aborted") target.message.state = "interrupted";
  if (item.status === "error" || item.status === "incomplete") {
    // Keep failures at their original position, not at the end of a whole reply.
    flushActivity(target);
    const output =
      item.status === "incomplete"
        ? "Tool result unavailable"
        : item.toolResult?.content.trim() || "Tool failed";
    const message = failureText(target, output);
    target.message.truncated ||= item.status === "incomplete";
    target.unavailable ||= item.status === "incomplete";
    const exit = getCommandResultMeta(item.toolResult?.structured).exitCode;
    append(target, {
      kind: "failure",
      toolName: boundedText(item.toolName, MAX_TOOL_NAME_LENGTH) || "Tool",
      message,
      exitCode:
        Number.isInteger(exit) &&
        exit! >= MIN_FAILURE_EXIT_CODE &&
        exit! <= MAX_FAILURE_EXIT_CODE
          ? exit!
          : null,
    });
  }
  for (const media of item.toolResult?.media ?? []) {
    flushActivity(target);
    const available =
      media.state === "stored" &&
      media.id.length > 0 &&
      boundedText(media.id, MAX_ID_LENGTH) === media.id;
    append(target, {
      kind: "media",
      mediaId: available ? media.id : derivedId("unavailable", item.id),
      description: boundedText(
        media.filename || "Tool result media",
        MAX_MEDIA_DESCRIPTION_LENGTH,
      ),
      availability: available ? "available" : "unavailable",
    });
  }
  if (
    ["UpdatePlan", "TodoWrite", "TaskCreate", "TaskUpdate"].includes(
      item.toolName,
    ) ||
    item.workflow?.markers.length
  )
    unsupported(target, item.toolName);
}

export interface GroupedConversation {
  messages: ConversationMessage[];
  unavailableMessageIds: ReadonlySet<string>;
  byteLimitedMessageIds: ReadonlySet<string>;
}

/**
 * A source observation the compiler deliberately does not emit: a finished
 * turn, or a block with no row. Its place is its source and block position.
 */
interface UncompiledObservation {
  position: number;
  blockIndex: number;
  source: Message;
  block?: ContentBlock;
  terminal?: boolean;
}

function completesTurn(source: Message): boolean {
  return (
    source.type === "system" &&
    (source.subtype === "turn_complete" ||
      (source.subtype === "stop_hook_summary" &&
        source.preventedContinuation === false))
  );
}

function compilesToRow(block: ContentBlock): boolean {
  switch (block.type) {
    case "text":
      return typeof block.text === "string";
    case "tool_use":
      return Boolean(block.id && block.name);
    default:
      return ["thinking", "redacted_thinking"].includes(block.type);
  }
}

/** Observations in source order, ready to merge with the compiled rows. */
function uncompiledObservations(
  sources: Message[],
  unmatchedResults: ReadonlySet<string>,
): UncompiledObservation[] {
  const observations: UncompiledObservation[] = [];
  sources.forEach((source, position) => {
    if (completesTurn(source))
      observations.push({
        position,
        blockIndex: Infinity,
        source,
        terminal: true,
      });
    if (unmatchedResults.has(getMessageId(source)))
      observations.push({
        position,
        blockIndex: 0,
        source,
        block: { type: "tool-result-without-invocation" },
      });
    const content = source.message?.content ?? source.content;
    if (
      source.type === "assistant" &&
      !source.isSubagent &&
      Array.isArray(content)
    )
      content.forEach((block, blockIndex) => {
        if (!compilesToRow(block))
          observations.push({ position, blockIndex, source, block });
      });
  });
  return observations;
}

/** Position of a row's block inside its source message's content. */
function rowBlockIndex(item: RenderItem, source: Message): number {
  if (item.type === "text" || item.type === "thinking")
    return item.sourceBlockIndex;
  const content = source.message?.content ?? source.content;
  return item.type === "tool_call" && Array.isArray(content)
    ? content.findIndex((block) => block.id === item.id)
    : 0;
}

/** Rows that say nothing a reader needs in either participant's message. */
function isSilentRow(item: RenderItem): boolean {
  switch (item.type) {
    // Scope boundaries are represented by coverage; setup is not a user input.
    case "session_setup":
      return true;
    case "system":
      return item.subtype === "compact_boundary";
    case "task_notification":
      return !["failed", "error"].includes(item.status?.toLowerCase() ?? "");
    default:
      return false;
  }
}

function agentText(target: Group, item: TextItem, source: Message): void {
  text(target, item.text, "markdown");
  target.message.state =
    item.abortedMidStream || source.isAbortedMidStream
      ? "interrupted"
      : "complete";
  target.active = item.isStreaming === true || source._isStreaming === true;
  target.terminal = false;
}

function systemRow(target: Group, item: SystemItem): void {
  if (!["error", "warning", "turn_aborted"].includes(item.subtype)) {
    text(target, item.content, "plain");
    return;
  }
  flushActivity(target);
  append(target, {
    kind: "failure",
    toolName: "Agent",
    message: failureText(target, item.content) || "Agent interrupted",
    exitCode: null,
  });
  if (item.subtype === "turn_aborted" || item.subtype === "error") {
    target.message.state = "interrupted";
    target.active = false;
  }
}

function failedTask(target: Group, item: TaskNotificationItem): void {
  flushActivity(target);
  append(target, {
    kind: "failure",
    toolName: "Task",
    message: failureText(target, item.summary ?? item.raw) || "Task failed",
    exitCode: null,
  });
}

/** Alternating user and agent groups, with at most one agent reply open. */
class ConversationTurns {
  readonly groups: Group[] = [];
  private userId: string | null;
  private readonly prefixIncomplete: boolean;
  private agent: Group | undefined;

  constructor(leadingUserId: string | null, prefixIncomplete: boolean) {
    this.userId = leadingUserId;
    this.prefixIncomplete = prefixIncomplete;
  }

  addRow(item: RenderItem, source: Message): void {
    if (item.type === "user_prompt") {
      this.startUser(item, source);
      return;
    }
    if (isSilentRow(item)) return;
    const target = this.ensureAgent(source);
    if (item.type === "thinking") {
      target.active ||= item.status === "streaming";
      return;
    }
    target.message.createdAt ??= timestamp(source);
    switch (item.type) {
      case "text":
        agentText(target, item, source);
        break;
      case "tool_call":
        tool(target, item);
        break;
      case "system":
        systemRow(target, item);
        break;
      case "task_notification":
        failedTask(target, item);
        break;
      default:
        unsupported(target, item.type);
    }
  }

  addObservation({
    source,
    block,
    blockIndex,
    terminal,
  }: UncompiledObservation): void {
    if (terminal) {
      if (this.agent) {
        this.agent.terminal = true;
        this.agent.active = false;
      }
      return;
    }
    const target = this.ensureAgent(source);
    target.message.createdAt ??= timestamp(source);
    if (block && ["image", "input_image", "document"].includes(block.type))
      blocks(target, [block], `${getMessageId(source)}:${blockIndex}`);
    else unsupported(target, block?.type ?? "unknown");
  }

  /** `runningSource` anchors a reply that runs without any row yet. */
  finish(runningSource: Message | undefined): void {
    if (!this.agent && this.userId && runningSource)
      this.ensureAgent(runningSource);
    this.closeAgent(false);
  }

  private startUser(item: UserPromptItem, source: Message): void {
    this.closeAgent(true);
    this.userId = item.id;
    const prompt = group(item.id, "user", timestamp(source));
    blocks(prompt, item.content, item.id);
    this.groups.push(prompt);
  }

  private ensureAgent(source: Message): Group {
    if (this.agent) return this.agent;
    const id = getMessageId(source);
    if (!id) throw new Error("Visible content has no stable source ID");
    const agent = group(
      derivedId(this.userId ? "agent" : "orphan", this.userId ?? id),
      "agent",
      null,
    );
    // An unanchored agent response must never claim complete history.
    agent.message.truncated =
      !this.userId || (this.groups.length === 0 && this.prefixIncomplete);
    agent.unavailable = !this.userId;
    this.agent = agent;
    this.groups.push(agent);
    return agent;
  }

  private closeAgent(supersededByUser: boolean): void {
    const agent = this.agent;
    this.agent = undefined;
    if (!agent) return;
    flushActivity(agent);
    if (supersededByUser && agent.active && !agent.terminal) {
      agent.message.state = "interrupted";
      agent.active = false;
    }
  }
}

/** The state a reply settles on once every row is in. */
function settleAgent(target: Group, running: boolean): void {
  if (
    target.message.state !== "interrupted" &&
    !target.terminal &&
    (target.active || running)
  )
    target.message.state = "growing";
  if (target.message.state !== "growing" && target.pendingTools.length) {
    target.message.truncated = true;
    target.unavailable = true;
    append(target, {
      kind: "failure",
      toolName: "Tool",
      message: `${target.pendingTools.length} tool result(s) unavailable`,
      exitCode: null,
    });
  }
}

/** Neither an empty message nor a dropped row goes unreported. */
function noteAbsentContent(target: Group): void {
  if (!target.message.content.length)
    append(target, {
      kind: "activity",
      summary:
        target.message.state === "growing" ? "Working" : "No visible response",
      toolCount: 0,
      failedToolCount: 0,
    });
  if (target.dropped)
    target.message.content.push(
      target.droppedFailure
        ? {
            kind: "failure",
            toolName: "Transcript",
            message: "Additional content, including failures, omitted",
            exitCode: null,
          }
        : {
            kind: "text",
            format: "plain",
            text: "Additional content omitted",
          },
    );
}

/** A data projection over existing semantic rows. No renderer or store. */
export function groupConversation(
  items: RenderItem[],
  sources: Message[],
  activity: ActivityState,
  leadingUserId: string | null,
  prefixIncomplete: boolean,
  unmatchedResults: ReadonlySet<string>,
): GroupedConversation {
  const running = activity === "working" || activity === "waiting";
  const turns = new ConversationTurns(leadingUserId, prefixIncomplete);
  const positions = new Map(
    sources.map((source, index) => [getMessageId(source), index]),
  );
  const observations = uncompiledObservations(sources, unmatchedResults);
  let next = 0;
  for (const item of items) {
    if (item.isSubagent) continue;
    const source = item.sourceMessages[0];
    if (!source) throw new Error("Semantic row has no source");
    const position = positions.get(getMessageId(source)) ?? -1;
    const blockIndex = rowBlockIndex(item, source);
    for (; next < observations.length; next++) {
      const observation = observations[next]!;
      const precedesRow =
        observation.position < position ||
        (observation.position === position &&
          observation.blockIndex < blockIndex);
      if (!precedesRow) break;
      turns.addObservation(observation);
    }
    turns.addRow(item, source);
  }
  for (const observation of observations.slice(next))
    turns.addObservation(observation);
  turns.finish(running ? sources.at(-1) : undefined);

  const { groups } = turns;
  for (const [index, target] of groups.entries()) {
    if (target.message.role === "agent")
      settleAgent(target, running && index === groups.length - 1);
    noteAbsentContent(target);
  }
  return {
    messages: groups.map((entry) => entry.message),
    unavailableMessageIds: messageIds(groups, (entry) => entry.unavailable),
    byteLimitedMessageIds: messageIds(groups, (entry) => entry.byteLimited),
  };
}

function messageIds(
  groups: Group[],
  matches: (entry: Group) => boolean,
): ReadonlySet<string> {
  return new Set(groups.filter(matches).map((entry) => entry.message.id));
}
