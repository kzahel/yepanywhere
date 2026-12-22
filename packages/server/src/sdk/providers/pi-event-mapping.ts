/**
 * Pure mapping of pi RPC agent events to YA SDKMessages.
 *
 * IO-free: `pi.ts` owns the process, the RPC client and the turn loop; this
 * module only turns one pi `AgentSessionEvent` into zero or more SDKMessages
 * and keeps the per-session state that needs.
 *
 * The live shapes follow what `PiSessionReader` reads back from pi's session
 * file, so live and durable copies of one step agree:
 *
 * - `message_update` publishes the in-flight assistant message as one
 *   `_isStreaming` snapshot of its ordered thinking and text blocks. Streaming
 *   off (server `wantsLiveDeltas: false`, client `streamingEnabled: false`)
 *   withholds these, and the server's snapshot coalescer rate-limits them.
 * - `message_end` commits the same uuid without `_isStreaming`, built from
 *   pi's authoritative message: thinking, text, and tool calls as `tool_use`
 *   blocks in one combined assistant message, as the reader persists it.
 * - Tool output arrives as a streaming `tool_result` that the final result
 *   replaces in place under the same deterministic uuid.
 */

import {
  PiCompactionResultSchema,
  normalizePiTimestamp,
} from "@yep-anywhere/shared/pi-schema";
import type { ContentBlock, SDKMessage } from "../types.js";
import {
  attachPiResultDetailToToolInput,
  attachPiToolResultImages,
  normalizePiTool,
  normalizePiToolResult,
  piToolResultText,
  stringifyPiToolResult,
  type PiToolState,
} from "./pi-tools.js";

export interface SdkUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

type PiTextBlockKind = "thinking" | "text";

interface PiStreamBlock {
  kind: PiTextBlockKind;
  value: string;
}

/** A committed assistant message that owns emitted `tool_use` blocks. */
interface PiAssistantCommit {
  uuid: string;
  timestamp: string;
  content: ContentBlock[];
}

/** Per-session streaming state for pi's in-flight run. */
export interface PiStreamState {
  /** Stable uuid shared by the streaming snapshots and the commit. */
  currentAssistantId: string | null;
  /** Saved identity announced by YA's extension before compaction_end. */
  compactionEntry: { id: string; timestamp: string } | undefined;
  /**
   * Streamed thinking/text blocks of the in-flight message, by pi
   * `contentIndex`. Tool-call indexes stay empty: the commit supplies those.
   */
  blocks: Array<PiStreamBlock | undefined>;
  /**
   * Every model request of this YA turn, summed. One pi run makes a request per
   * tool round, plus any retry, and each is charged; the `result` reports the
   * total, as Claude's and OpenCode's do.
   */
  runUsage: SdkUsage | null;
  runCostUsd: number | null;
  /** Version-selected event that ends one YA provider turn. */
  terminalEvent: "agent_end" | "agent_settled";
  /**
   * What the model server said when this turn failed.
   *
   * pi reports a failed turn as an ordinary assistant `message_end` carrying
   * `stopReason: "error"` and an `errorMessage`, not as an event of its own.
   * Reading only the terminal event therefore ended the turn silently, which is
   * how an unusable thinking level looked like nothing happening at all.
   */
  turnError: string | null;
  /** Canonical tool inputs by pi toolCallId, updated by live partial/final events. */
  toolStates: Map<string, PiToolState>;
  /** The committed assistant message each already-emitted toolCallId sits in. */
  toolOwners: Map<string, PiAssistantCommit>;
}

export function createPiStreamState(
  terminalEvent: PiStreamState["terminalEvent"],
): PiStreamState {
  return {
    currentAssistantId: null,
    compactionEntry: undefined,
    blocks: [],
    runUsage: null,
    runCostUsd: null,
    terminalEvent,
    turnError: null,
    toolStates: new Map(),
    toolOwners: new Map(),
  };
}

/** Forget the in-flight assistant message, e.g. before a prompt is resent. */
export function resetPiAssistantStream(stream: PiStreamState): void {
  stream.currentAssistantId = null;
  stream.blocks = [];
}

/** Forget everything scoped to one YA turn; usage stays until its result. */
export function resetPiTurnStream(stream: PiStreamState): void {
  resetPiAssistantStream(stream);
  stream.toolStates.clear();
  stream.toolOwners.clear();
}

/** Stable per-message id for streamed assistant content. */
export function mintAssistantId(): string {
  return `pi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function piToolUseUuid(toolCallId: string): string {
  return `pi-tool-${toolCallId}`;
}

export function piToolResultUuid(toolCallId: string): string {
  return `pi-tool-result-${toolCallId}`;
}

export function mapPiUsage(usage: unknown): {
  usage: SdkUsage;
  costUsd: number | null;
} | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
  };
  return {
    usage: {
      input_tokens: u.input ?? 0,
      output_tokens: u.output ?? 0,
      cache_read_input_tokens: u.cacheRead ?? 0,
      cache_creation_input_tokens: u.cacheWrite ?? 0,
    },
    costUsd: typeof u.cost?.total === "number" ? u.cost.total : null,
  };
}

type PiEvent = { type: string; [key: string]: unknown };

interface PiAssistantMessageEvent {
  type?: string;
  contentIndex?: unknown;
  delta?: unknown;
  content?: unknown;
}

interface PiAgentMessage {
  role?: unknown;
  yaMessageId?: unknown;
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  usage?: unknown;
}

function assistantId(message: PiAgentMessage | undefined): string | undefined {
  const id = message?.yaMessageId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function streamEventKind(type: string | undefined): {
  kind: PiTextBlockKind;
  phase: "start" | "delta" | "end";
} | null {
  const match = /^(thinking|text)_(start|delta|end)$/u.exec(type ?? "");
  if (!match) return null;
  return {
    kind: match[1] as PiTextBlockKind,
    phase: match[2] as "start" | "delta" | "end",
  };
}

/**
 * The block an assistant-message event addresses. pi names it by
 * `contentIndex`; an event without one continues the latest block of its
 * kind, or opens a new one after the rest.
 */
function streamBlockFor(
  stream: PiStreamState,
  kind: PiTextBlockKind,
  contentIndex: unknown,
  opening: boolean,
): PiStreamBlock {
  if (
    typeof contentIndex === "number" &&
    Number.isInteger(contentIndex) &&
    contentIndex >= 0
  ) {
    const existing = stream.blocks[contentIndex];
    if (existing?.kind === kind && !opening) return existing;
    const block: PiStreamBlock = { kind, value: "" };
    stream.blocks[contentIndex] = block;
    return block;
  }
  const last = stream.blocks.at(-1);
  if (last?.kind === kind && !opening) return last;
  const block: PiStreamBlock = { kind, value: "" };
  stream.blocks.push(block);
  return block;
}

function streamContentBlocks(stream: PiStreamState): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const block of stream.blocks) {
    if (!block?.value) continue;
    blocks.push(
      block.kind === "thinking"
        ? { type: "thinking", thinking: block.value }
        : { type: "text", text: block.value },
    );
  }
  return blocks;
}

function commitTimestamp(now: () => number): string {
  return new Date(now()).toISOString();
}

export function piTruncationNotice(stopReason: unknown) {
  if (stopReason === "length") {
    return {
      type: "text",
      text: "Response truncated at the output token limit.",
    } as const;
  }
}

export function piUserImageBlock(data: string, mimeType: string) {
  return {
    type: "image",
    source: { type: "base64", media_type: mimeType, data },
  } as const;
}

function hasVisibleBlock(content: ContentBlock[]): boolean {
  return content.some((block) =>
    block.type === "thinking"
      ? Boolean(block.thinking)
      : block.type === "text"
        ? Boolean(block.text)
        : block.type === "tool_use",
  );
}

function firstToolUse(
  content: ContentBlock[],
): { id: string; name: string; input: unknown } | undefined {
  const tool = content.find((block) => block.type === "tool_use");
  return tool
    ? { id: tool.id ?? "", name: tool.name ?? "", input: tool.input }
    : undefined;
}

function assistantCommitMessage(
  sessionId: string,
  commit: PiAssistantCommit,
): SDKMessage {
  const toolUse = firstToolUse(commit.content);
  return {
    type: "assistant",
    session_id: sessionId,
    uuid: commit.uuid,
    timestamp: commit.timestamp,
    role: "assistant",
    message: { role: "assistant", content: commit.content },
    ...(toolUse ? { toolUse } : {}),
  } as SDKMessage;
}

/**
 * pi's authoritative assistant content, block for block as
 * `PiSessionReader.mapNode` reads it from the session file.
 */
function committedContentBlocks(
  content: unknown,
  stream: PiStreamState,
): ContentBlock[] | null {
  if (!Array.isArray(content)) return null;
  const blocks: ContentBlock[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as {
      type?: unknown;
      thinking?: unknown;
      text?: unknown;
      id?: unknown;
      name?: unknown;
      arguments?: unknown;
    };
    if (b.type === "thinking" && typeof b.thinking === "string") {
      blocks.push({ type: "thinking", thinking: b.thinking });
    } else if (b.type === "text" && typeof b.text === "string") {
      blocks.push({ type: "text", text: b.text });
    } else if (b.type === "toolCall") {
      const id = String(b.id ?? "");
      const { name, input } = normalizePiTool(
        String(b.name ?? "tool"),
        b.arguments ?? {},
      );
      // The state's copy may gain result detail later; the emitted block
      // changes only by being re-emitted.
      stream.toolStates.set(id, { name, input: { ...input } });
      blocks.push({ type: "tool_use", id, name, input });
    }
  }
  return blocks;
}

function toolUseMessage(
  sessionId: string,
  id: string,
  name: string,
  input: Record<string, unknown>,
): SDKMessage {
  return {
    type: "assistant",
    session_id: sessionId,
    uuid: piToolUseUuid(id),
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  } as SDKMessage;
}

function toolResultMessage(
  sessionId: string,
  id: string,
  structured: unknown,
  content: string,
  isError: boolean,
  streaming: boolean,
): SDKMessage {
  return {
    type: "user",
    session_id: sessionId,
    uuid: id ? piToolResultUuid(id) : `pi-tool-result-${mintAssistantId()}`,
    ...(streaming ? { _isStreaming: true } : {}),
    ...(structured !== undefined ? { toolUseResult: structured } : {}),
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
  } as SDKMessage;
}

function mapMessageUpdate(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  const ame = event.assistantMessageEvent as
    | PiAssistantMessageEvent
    | undefined;
  const kind = streamEventKind(ame?.type);
  if (!ame || !kind) return [];
  if (kind.phase === "delta" && (typeof ame.delta !== "string" || !ame.delta))
    return [];
  stream.currentAssistantId ??= mintAssistantId();
  const block = streamBlockFor(
    stream,
    kind.kind,
    ame.contentIndex,
    kind.phase === "start",
  );
  const before = block.value;
  if (kind.phase === "delta") block.value += ame.delta as string;
  // An end carries the block's authoritative text; deltas only rebuild it.
  else if (kind.phase === "end" && typeof ame.content === "string")
    block.value = ame.content;
  if (block.value === before) return [];
  const content = streamContentBlocks(stream);
  if (content.length === 0) return [];
  // YA replaces same-uuid assistant messages rather than appending, so each
  // snapshot carries the message's whole content so far.
  return [
    {
      type: "assistant",
      session_id: sessionId,
      uuid: stream.currentAssistantId,
      _isStreaming: true,
      message: { role: "assistant", content },
    } as SDKMessage,
  ];
}

function mapMessageEnd(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
  now: () => number,
): SDKMessage[] {
  const message = event.message as PiAgentMessage | undefined;
  if (message?.role !== undefined && message.role !== "assistant") return [];
  if (message?.stopReason === "error") {
    stream.turnError =
      typeof message.errorMessage === "string" && message.errorMessage
        ? message.errorMessage
        : "pi reported a failed turn";
  }
  const uuid =
    assistantId(message) ?? stream.currentAssistantId ?? mintAssistantId();
  const content =
    committedContentBlocks(message?.content, stream) ??
    streamContentBlocks(stream);
  resetPiAssistantStream(stream);
  const notice = piTruncationNotice(message?.stopReason);
  if (notice) content.push(notice);
  if (!hasVisibleBlock(content)) return [];
  // Pi stamps `message.timestamp` at message_start, but writes the JSONL
  // entry's `timestamp` at message_end. Stamp the commit at message_end so
  // live and durable timestamps stay within milliseconds on long turns.
  const commit: PiAssistantCommit = {
    uuid,
    timestamp: commitTimestamp(now),
    content,
  };
  for (const block of content) {
    if (block.type === "tool_use" && block.id !== undefined) {
      stream.toolOwners.set(block.id, commit);
    }
  }
  return [assistantCommitMessage(sessionId, commit)];
}

function mapTurnEnd(event: PiEvent, stream: PiStreamState): SDKMessage[] {
  const message = event.message as PiAgentMessage | undefined;
  const mapped = mapPiUsage(message?.usage);
  if (!mapped) return [];
  const run = stream.runUsage;
  stream.runUsage = run
    ? {
        input_tokens: run.input_tokens + mapped.usage.input_tokens,
        output_tokens: run.output_tokens + mapped.usage.output_tokens,
        cache_read_input_tokens:
          run.cache_read_input_tokens + mapped.usage.cache_read_input_tokens,
        cache_creation_input_tokens:
          run.cache_creation_input_tokens +
          mapped.usage.cache_creation_input_tokens,
      }
    : mapped.usage;
  if (mapped.costUsd !== null) {
    stream.runCostUsd = (stream.runCostUsd ?? 0) + mapped.costUsd;
  }
  return [];
}

function mapToolExecutionStart(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  const id = String(event.toolCallId ?? "");
  const { name, input } = normalizePiTool(
    String(event.toolName ?? "tool"),
    event.args ?? {},
  );
  stream.toolStates.set(id, { name, input: { ...input } });
  // A call its committed assistant message already showed is not repeated.
  if (stream.toolOwners.has(id)) return [];
  return [toolUseMessage(sessionId, id, name, input)];
}

function mapToolExecutionUpdate(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  const id = String(event.toolCallId ?? "");
  const state = stream.toolStates.get(id);
  if (state?.name !== "Bash") return [];
  // Pi sends an empty update before Bash writes anything. The JSON fallback
  // for a final tool result would show the protocol envelope as live stdout.
  const text = piToolResultText(event.partialResult);
  if (!text) return [];
  return [
    toolResultMessage(
      sessionId,
      id,
      normalizePiToolResult(state.name, text),
      text,
      false,
      true,
    ),
  ];
}

function mapToolExecutionEnd(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  const id = String(event.toolCallId ?? "");
  const state =
    stream.toolStates.get(id) ??
    normalizePiTool(String(event.toolName ?? "tool"), event.args ?? {});
  const isError = event.isError === true;
  const hadPatch = Boolean(state.input._rawPatch);
  attachPiResultDetailToToolInput(state.name, state.input, event.result);
  const structured = normalizePiToolResult(
    state.name,
    event.result,
    state.input,
    isError,
  );
  const result = toolResultMessage(
    sessionId,
    id,
    structured,
    stringifyPiToolResult(event.result),
    isError,
    false,
  );
  attachPiToolResultImages(result, event.result);
  const messages: SDKMessage[] = [result];
  if (!hadPatch && state.input._rawPatch) {
    // The result's patch lets the Edit diff render; re-emit the call that
    // carries it under its own uuid, as the reader's shared input shows it.
    const owner = stream.toolOwners.get(id);
    if (owner) {
      owner.content = owner.content.map((block) =>
        block.type === "tool_use" && block.id === id
          ? { ...block, input: { ...state.input } }
          : block,
      );
      messages.unshift(assistantCommitMessage(sessionId, owner));
    } else {
      messages.unshift(
        toolUseMessage(sessionId, id, state.name, { ...state.input }),
      );
    }
  }
  stream.toolStates.delete(id);
  stream.toolOwners.delete(id);
  return messages;
}

export function piCompactionBoundary(
  uuid: string,
  timestamp: string | undefined,
  summary: string,
  tokensBefore: number,
  trigger = "unknown",
) {
  return {
    type: "system",
    subtype: "compact_boundary",
    uuid,
    timestamp,
    content: "Context compacted",
    compactSummaryText: summary,
    compactMetadata: { trigger, preTokens: tokensBefore },
  };
}

function compactionStatus(
  sessionId: string,
  status: "compacting" | null,
): SDKMessage {
  return {
    type: "system",
    subtype: "status",
    uuid: "pi-compaction-status",
    session_id: sessionId,
    status,
    _passiveProviderUpdate: true,
  };
}

function readCompactionEntry(event: PiEvent): PiStreamState["compactionEntry"] {
  const entry = event.entry as
    | {
        type?: unknown;
        customType?: unknown;
        data?: { id?: unknown; timestamp?: unknown };
      }
    | undefined;
  if (
    entry?.type !== "custom" ||
    entry.customType !== "yep-anywhere.compaction"
  ) {
    return undefined;
  }
  const id = entry.data?.id;
  const rawTimestamp = entry.data?.timestamp;
  const timestamp =
    typeof rawTimestamp === "string"
      ? normalizePiTimestamp(rawTimestamp)
      : undefined;
  return typeof id === "string" && id && timestamp
    ? { id, timestamp }
    : undefined;
}

function mapCompactionEnd(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  const entry = stream.compactionEntry;
  stream.compactionEntry = undefined;
  const status = compactionStatus(sessionId, null);
  if (!entry || event.aborted === true) return [status];
  const result = PiCompactionResultSchema.safeParse(event.result);
  if (!result.success) return [status];
  return [
    status,
    {
      ...piCompactionBoundary(
        entry.id,
        entry.timestamp,
        result.data.summary,
        result.data.tokensBefore,
        event.reason === "manual" ? "manual" : "auto",
      ),
      session_id: sessionId,
    },
  ];
}

function mapTerminalEvent(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
): SDKMessage[] {
  if (event.type !== stream.terminalEvent) return [];
  const result: SDKMessage = {
    type: "result",
    session_id: sessionId,
    ...(stream.turnError ? { error: stream.turnError } : {}),
  } as SDKMessage;
  stream.turnError = null;
  if (stream.runUsage) {
    result.usage = stream.runUsage;
  }
  if (stream.runCostUsd !== null) {
    result.total_cost_usd = stream.runCostUsd;
  }
  stream.runUsage = null;
  stream.runCostUsd = null;
  return [result];
}

/**
 * Map one pi AgentSessionEvent to zero or more YA SDKMessages.
 *
 * `agent_settled` becomes a `result` carrying the run's summed usage — the
 * drain loop's turn boundary. `agent_end` only ends one low-level run and may
 * precede automatic retry, compaction, or queued continuation; pi before
 * 0.80.4 has no `agent_settled`, and there `agent_end` is the boundary.
 */
export function mapPiEvent(
  event: PiEvent,
  sessionId: string,
  stream: PiStreamState,
  now: () => number = Date.now,
): SDKMessage[] {
  switch (event.type) {
    case "message_start": {
      const message = event.message as PiAgentMessage | undefined;
      if (message?.role === "assistant") {
        resetPiAssistantStream(stream);
        stream.currentAssistantId = assistantId(message) ?? mintAssistantId();
      }
      return [];
    }
    case "message_update":
      return mapMessageUpdate(event, sessionId, stream);
    case "message_end":
      return mapMessageEnd(event, sessionId, stream, now);
    case "turn_end":
      return mapTurnEnd(event, stream);
    case "tool_execution_start":
      return mapToolExecutionStart(event, sessionId, stream);
    case "tool_execution_update":
      return mapToolExecutionUpdate(event, sessionId, stream);
    case "tool_execution_end":
      return mapToolExecutionEnd(event, sessionId, stream);
    case "entry_appended":
      stream.compactionEntry =
        readCompactionEntry(event) ?? stream.compactionEntry;
      return [];
    case "compaction_start":
      stream.compactionEntry = undefined;
      return [compactionStatus(sessionId, "compacting")];
    case "compaction_end":
      return mapCompactionEnd(event, sessionId, stream);
    case "agent_end":
    case "agent_settled":
      return mapTerminalEvent(event, sessionId, stream);
    default:
      return [];
  }
}
