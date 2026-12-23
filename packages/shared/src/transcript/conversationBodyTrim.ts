import { isRecord } from "../plain-record.js";
import { conversationViewSurfaceReason } from "./conversationSurface.js";
import type { RenderItem, ToolCallItem } from "./items.js";
import { getMessageId, type ContentBlock, type Message } from "./message.js";
import { projectTranscriptMessages } from "./messageProjection.js";
import { isClaudeNarrationBlock } from "./narration.js";
import {
  createTranscriptProjectionMemo,
  type TranscriptProjectionMemo,
} from "./projectionMemo.js";
import {
  collectToolOutputFacts,
  extractDetachedPoll,
  runningLaunchIds,
} from "./shellFolding.js";
import {
  boundText,
  MIN_OMITTED_CHARS,
  reduceToolInput,
  reduceToolResult,
  type ShellPollReadings,
  shellPollReadings,
  toolResultReportsFailure,
} from "./toolBodyReduction.js";
import { canonicalizeToolName } from "./toolNames.js";
import { copyWithPrivateMetadata, withoutTrimFacts } from "./trimFacts.js";
import { KEPT_THINKING_CHARS, type TrimmedBodyMarker } from "./trimmedBody.js";

const WHOLE_THINKING_BLOCKS = 2;

/**
 * Plans, questions and goals, whichever provider spelling reaches the
 * transcript. The view folds some of them, but they are short supervision
 * state that later steps read, so all stay whole. Image tools are here because
 * their media exists only after the server has captured it, and Codex agent
 * launches because no later record says that the agent ended.
 */
const WHOLE_TOOLS = new Set([
  "askquestion",
  "askuser",
  "askuserquestion",
  "creategoal",
  "enterplanmode",
  "exitplanmode",
  "getgoal",
  "imageview",
  "question",
  "requestuserinput",
  "requestuserinputasync",
  "sendmessagetouserasync",
  "sendusermessageasync",
  "spawnagent",
  "taskcreate",
  "taskupdate",
  "todowrite",
  "updategoal",
  "updateplan",
  "updatesteps",
  "viewimage",
  "writetodos",
]);

/**
 * Codex's calls to a child it already launched. Their one line quotes the
 * target and reads the answer, which is JSON text that no cut leaves readable.
 * Matched by exact name: Claude's `SendMessage` is another tool.
 */
const WHOLE_AGENT_CONTROLS = new Set([
  "send_message",
  "followup_task",
  "wait_agent",
  "interrupt_agent",
  "stop_agent",
  "close_agent",
  "resume_agent",
  "list_agents",
]);

export interface TrimConversationBodiesOptions<T> {
  /**
   * Whether a message still carries media this module cannot see. The server
   * trims before it captures tool-result images, and its normalizers have then
   * already moved the bytes from the result into private symbol metadata. Data
   * URLs, image blocks, image tools and captured media are recognized here.
   */
  hasPendingMedia?: (message: T) => boolean;
  /**
   * Leave whole what a live stream may still deliver again: anything not known
   * to have finished this long before the window's newest message.
   */
  keepNewestMs?: number;
}

export interface TrimmedConversationBodies<T> {
  /** The input array itself when nothing changed. */
  messages: readonly T[];
  /** Canonical IDs of the messages carrying `_bodyTrimmed`. */
  trimmedMessageIds: ReadonlySet<string>;
}

function isWholeTool(toolName: string): boolean {
  return (
    WHOLE_TOOLS.has(toolName.toLowerCase().replace(/[^a-z]/g, "")) ||
    WHOLE_AGENT_CONTROLS.has(canonicalizeToolName(toolName))
  );
}

function contentBlocks(message: Message): ContentBlock[] {
  const content = message.message?.content ?? message.content;
  return Array.isArray(content) ? content : [];
}

function containsInlineMedia(value: unknown): boolean {
  if (typeof value === "string") return value.includes("data:image/");
  if (Array.isArray(value)) return value.some(containsInlineMedia);
  if (!isRecord(value)) return false;
  if (value.type === "image" || value.type === "input_image") return true;
  return Object.values(value).some(containsInlineMedia);
}

function mediaIsPending<T>(
  message: Message,
  source: T,
  hasPendingMedia: ((message: T) => boolean) | undefined,
): boolean {
  return (
    hasPendingMedia?.(source) === true ||
    containsInlineMedia(message.toolUseResult) ||
    containsInlineMedia(message.tool_use_result) ||
    contentBlocks(message).some(
      (block) =>
        block.type === "tool_result" && containsInlineMedia(block.content),
    )
  );
}

/**
 * The messages that were final `keepNewestMs` before the window's newest one.
 *
 * A provider can stamp a result with the start of its message, however long the
 * call ran, so a message's own time does not show when it was finished. A later
 * message with a later time does. Without that evidence it counts as recent.
 */
function settledMessages(
  messages: readonly Message[],
  keepNewestMs: number | undefined,
): (message: Message) => boolean {
  if (keepNewestMs === undefined) return () => true;
  const settled = new Set<Message>();
  let latestSettledMs = Number.NEGATIVE_INFINITY;
  let cutoffMs: number | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Message;
    const writtenMs = Date.parse(message.timestamp ?? "");
    if (Number.isNaN(writtenMs)) continue;
    cutoffMs ??= writtenMs - keepNewestMs;
    if (writtenMs < latestSettledMs) settled.add(message);
    if (writtenMs <= cutoffMs)
      latestSettledMs = Math.max(latestSettledMs, writtenMs);
  }
  return (message) => settled.has(message);
}

interface TrimmedCall {
  item: ToolCallItem;
  poll?: ShellPollReadings;
  linksPolls: boolean;
}

interface TrimPlan {
  memo: TranscriptProjectionMemo;
  tools: Map<string, TrimmedCall>;
  thinking: Map<Message, Set<number>>;
}

function isRoutineCompletedCall(
  item: RenderItem,
  resultCounts: ReadonlyMap<string, number>,
  wholeToolIds: ReadonlySet<string>,
): item is ToolCallItem {
  return (
    item.type === "tool_call" &&
    item.status === "complete" &&
    item.toolResult !== undefined &&
    // Repeated results decide the status in order, so each must stay readable.
    resultCounts.get(item.id) === 1 &&
    !wholeToolIds.has(item.id) &&
    !item.mcpApp &&
    !isWholeTool(item.toolName) &&
    conversationViewSurfaceReason(item) === "activity"
  );
}

/**
 * Thinking a preview card may still show stays whole. A reader can expand any
 * set of rewound groups, so the newest blocks are kept within each group.
 */
function planThinking(items: readonly RenderItem[]): TrimPlan["thinking"] {
  const keptByGroup = new Map<unknown, number>();
  const thinking: TrimPlan["thinking"] = new Map();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.type !== "thinking") continue;
    const message = item.sourceMessages[0];
    if (!message || item.status !== "complete") continue;
    // A placeholder the client hides must not use up a preview.
    if (item.thinking === "Thinking...") continue;
    const group = message.rewoundGroupId;
    const kept = keptByGroup.get(group) ?? 0;
    if (kept < WHOLE_THINKING_BLOCKS) {
      keptByGroup.set(group, kept + 1);
      continue;
    }
    const blocks = thinking.get(message);
    if (blocks) blocks.add(item.sourceBlockIndex);
    else thinking.set(message, new Set([item.sourceBlockIndex]));
  }
  return thinking;
}

function planTrim<T>(
  messages: Message[],
  sources: readonly T[],
  hasPendingMedia: ((message: T) => boolean) | undefined,
  isSettled: (message: Message) => boolean,
): TrimPlan {
  const memo = createTranscriptProjectionMemo();
  // Pairing, status and failure come from the projection the view itself uses.
  const items = projectTranscriptMessages(
    messages,
    undefined,
    { onUnmatchedToolResult() {} },
    memo,
  );
  const resultCounts = new Map<string, number>();
  const contents = new Map<string, ContentBlock["content"]>();
  const wholeToolIds = new Set<string>();
  const secondCopies = new Map<string, unknown>();
  messages.forEach((message, index) => {
    const ids = contentBlocks(message).flatMap((block) => {
      if (block.type !== "tool_result" || !block.tool_use_id) return [];
      contents.set(block.tool_use_id, block.content);
      return [block.tool_use_id];
    });
    if (ids.length === 0) return;
    for (const id of ids) resultCounts.set(id, (resultCounts.get(id) ?? 0) + 1);
    // The projection reads the other spelling; either may report a failure.
    if (message.toolUseResult != null && message.tool_use_result != null)
      for (const id of ids) secondCopies.set(id, message.tool_use_result);
    if (
      !isSettled(message) ||
      mediaIsPending(message, sources[index] as T, hasPendingMedia)
    )
      for (const id of ids) wholeToolIds.add(id);
  });

  // Work still running is supervision state, whatever its launch call printed.
  const running = runningLaunchIds(items, memo);
  const tools: TrimPlan["tools"] = new Map();
  for (const item of items) {
    if (!isRoutineCompletedCall(item, resultCounts, wholeToolIds)) continue;
    if (running.has(item.id)) continue;
    if (
      toolResultReportsFailure(
        [item.toolResult?.structured, secondCopies.get(item.id)],
        contents.get(item.id),
      )
    )
      continue;
    const poll = shellPollReadings(item);
    // Its row is later shown with the outcome of the wait that finished it,
    // which may be a failure.
    if (extractDetachedPoll(item, memo)) continue;
    const { linksPolls } = collectToolOutputFacts(item, memo);
    tools.set(item.id, { item, poll, linksPolls });
  }
  return { memo, tools, thinking: planThinking(items) };
}

interface MessageChanges {
  blocks: Map<ContentBlock, ContentBlock>;
  fields: Record<string, unknown>;
}

function trimToolResult(
  message: Message,
  block: ContentBlock,
  plan: TrimPlan,
  isOnlyResult: boolean,
  changes: MessageChanges,
): void {
  const call = plan.tools.get(block.tool_use_id ?? "");
  const reduced =
    call && reduceToolResult(call.item, block, plan.memo, call.poll);
  if (!reduced) return;
  // The projection gives a structured result to every result in its message,
  // so a shared one stays whole.
  const fields: Record<string, unknown> = {};
  if (isOnlyResult) {
    for (const field of ["toolUseResult", "tool_use_result"]) {
      const value = message[field];
      if (value === undefined || value === null) continue;
      const next = reduced.reduceStructured(value);
      if (next !== value) fields[field] = next;
    }
  }
  if (reduced.omittedChars() < MIN_OMITTED_CHARS) return;
  Object.assign(changes.fields, fields);
  const { _projectPathLinks: _links, ...rest } = block;
  changes.blocks.set(block, {
    ...rest,
    content: reduced.content,
    ...(Object.keys(reduced.facts).length > 0
      ? { _trimmedOutput: reduced.facts }
      : {}),
  });
}

function trimThinking(
  message: Message,
  block: ContentBlock,
  index: number,
  plan: TrimPlan,
  changes: MessageChanges,
): void {
  if (message._isStreaming || isClaudeNarrationBlock(message, block, index))
    return;
  const text = block.thinking ?? "";
  const isOld = plan.thinking.get(message)?.has(index) === true;
  // Providers that withhold thinking still send its signature, which no view
  // reads; a block with visible text is trimmed only when it is old.
  if (!isOld && text.trim()) return;
  const thinking =
    isOld && text.length > KEPT_THINKING_CHARS
      ? boundText(text.trimStart(), KEPT_THINKING_CHARS)
      : text;
  const omitted =
    text.length - thinking.length + (block.signature?.length ?? 0);
  if (omitted < MIN_OMITTED_CHARS) return;
  const { signature: _signature, ...rest } = block;
  changes.blocks.set(block, {
    ...rest,
    thinking,
    ...(thinking === text ? {} : { _thinkingCut: true as const }),
  });
}

function planMessage(message: Message, plan: TrimPlan): MessageChanges {
  const changes: MessageChanges = { blocks: new Map(), fields: {} };
  const blocks = contentBlocks(message);
  const resultCount = blocks.filter(
    (block) => block.type === "tool_result",
  ).length;
  blocks.forEach((block, index) => {
    if (block.type === "tool_result") {
      trimToolResult(message, block, plan, resultCount === 1, changes);
    } else if (block.type === "thinking") {
      trimThinking(message, block, index, plan, changes);
    } else if (block.type === "tool_use" && block.id) {
      const call = plan.tools.get(block.id);
      if (!call) return;
      const { input, omittedChars } = reduceToolInput(
        call.item.toolName,
        block.input,
        call.linksPolls,
      );
      if (omittedChars === 0) return;
      changes.blocks.set(block, { ...block, input });
      if (message.toolUse?.id === block.id)
        changes.fields.toolUse = { ...message.toolUse, input };
    }
  });
  return changes;
}

function applyChanges(message: Message, changes: MessageChanges): Message {
  const replace = (content: unknown): unknown =>
    Array.isArray(content)
      ? content.map((block, index) => {
          const own = changes.blocks.get(block);
          if (own) return own;
          // A top-level convenience copy can hold equal, distinct blocks.
          const canonical = contentBlocks(message)[index];
          return (
            (canonical &&
              canonical.type === block?.type &&
              changes.blocks.get(canonical)) ||
            block
          );
        })
      : content;
  const marker: TrimmedBodyMarker = { _bodyTrimmed: true };
  const nested = message.message?.content;
  const nestedNext = replace(nested);
  return copyWithPrivateMetadata(message, {
    ...changes.fields,
    ...(Array.isArray(nested)
      ? { message: { ...message.message, content: nestedNext } }
      : {}),
    ...(Array.isArray(message.content)
      ? {
          content:
            message.content === nested ? nestedNext : replace(message.content),
        }
      : {}),
    ...marker,
  });
}

/**
 * Remove the tool bodies and old thinking that Conversation View hides from a
 * normalized message window, keeping every message and block in place with the
 * facts the view reads. Input is never mutated, and an unaffected message is
 * returned as the same object.
 *
 * Run it on the whole window: a call is trimmed only with its result present.
 * The window is complete, so any marker or fact already in it is the
 * provider's own data and is dropped.
 */
export function trimConversationBodies<T extends object>(
  window: readonly T[],
  options: TrimConversationBodiesOptions<T> = {},
): TrimmedConversationBodies<T> {
  const received = window as readonly object[] as Message[];
  const messages = received.map(withoutTrimFacts);
  const isSettled = settledMessages(messages, options.keepNewestMs);
  const plan = planTrim(messages, window, options.hasPendingMedia, isSettled);
  const trimmedMessageIds = new Set<string>();
  const next = messages.map((message) => {
    // Without an ID the complete message could never be requested.
    const id = getMessageId(message);
    if (!id || !isSettled(message)) return message;
    const changes = planMessage(message, plan);
    if (changes.blocks.size === 0) return message;
    trimmedMessageIds.add(id);
    return applyChanges(message, changes);
  });
  return {
    messages: next.some((message, index) => message !== received[index])
      ? (next as object[] as T[])
      : window,
    trimmedMessageIds,
  };
}
