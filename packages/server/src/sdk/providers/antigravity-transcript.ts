import { randomUUID } from "node:crypto";
import { isRecord, type SlashCommand } from "@yep-anywhere/shared";
import {
  type AntigravityAskQuestionOutcome,
  type AntigravityNormalizedAskQuestionInput,
  isAntigravityAskQuestionUpdate,
  normalizeAntigravityAskQuestionInput,
  parseAntigravityAskQuestionAnswers,
} from "../../sessions/antigravity-ask-question.js";
import {
  normalizeAntigravityCommandResult,
  normalizeAntigravityToolCall,
  unwrapAntigravityToolOutput,
} from "../../sessions/antigravity-log-projection.js";
import {
  type AntigravitySubagentCall,
  formatSpawnAgentResult,
  isAntigravityInvokeSubagent,
  normalizeInvokeSubagentInput,
} from "../../sessions/antigravity-subagent-links.js";
import type { SDKMessage } from "../types.js";
import {
  ANTIGRAVITY_LIVE_CUT,
  ANTIGRAVITY_LIVE_CUT_NOTICE,
} from "./antigravity-live-projection.js";
import type { AntigravityUpdate } from "./antigravity-runtime.js";

export function antigravityCommandsChanged(
  sessionId: string,
  commands: SlashCommand[],
): SDKMessage {
  return {
    type: "system",
    subtype: "commands_changed",
    uuid: randomUUID(),
    session_id: sessionId,
    slash_command_inventory: commands,
  };
}

/** Calls a live transcript remembers. */
const LIVE_CALLS = 256;
/** A live text or thinking block keeps at most this much text, then a notice. */
const LIVE_TEXT_BYTES = 8 * 1024 * 1024;
function trimOldest<V>(map: Map<string, V>): void {
  while (map.size > LIVE_CALLS) map.delete(map.keys().next().value!);
}

function inferAntigravityNativeToolName(
  update: AntigravityUpdate,
  rawInput: Record<string, unknown>,
): string | undefined {
  if (typeof update.name === "string" && update.name.trim().length > 0) {
    return update.name.trim();
  }
  if (typeof rawInput.CommandLine === "string") return "run_command";
  if (typeof rawInput.Path === "string") {
    if (typeof rawInput.Target === "string") return "edit_file";
    if (typeof rawInput.Content === "string") return "write_file";
    if (
      update.kind === "read" ||
      (typeof update.title === "string" && update.title.startsWith("File "))
    ) {
      return "read_file";
    }
  }
  if (typeof rawInput.query === "string" && update.kind === "search") {
    return "search_web";
  }
  if (
    typeof rawInput.Recipient === "string" &&
    typeof rawInput.Message === "string"
  ) {
    return "send_message";
  }
  if (Array.isArray(rawInput.steps)) return "update_steps";
  return undefined;
}

type AntigravityTextKind =
  | "user_message_chunk"
  | "agent_message_chunk"
  | "agent_thought_chunk";

/** The text or thinking block being assembled. */
interface LiveTextBlock {
  kind: AntigravityTextKind;
  message: SDKMessage;
  value: string;
  /** UTF-8 bytes in `value`; a live block stops growing past the cap. */
  bytes: number;
  /** True after `settle()` emitted a non-streaming snapshot while keeping the block resumable. */
  settled?: boolean;
}

/**
 * Adds a chunk to a block; false when the block was already cut, so nothing
 * new shows. A block past the cap keeps its beginning and one notice.
 */
function appendLiveText(block: LiveTextBlock, added: string): boolean {
  const bytes = Buffer.byteLength(added, "utf8");
  if (block.bytes + bytes <= LIVE_TEXT_BYTES) {
    block.value += added;
    block.bytes += bytes;
    return true;
  }
  if (block.bytes > LIVE_TEXT_BYTES) return false;
  // The part of this chunk that fits, cut at a character boundary.
  const fits = Buffer.from(added, "utf8");
  let end = LIVE_TEXT_BYTES - block.bytes;
  while (end > 0 && (fits[end]! & 0xc0) === 0x80) end--;
  block.value += `${fits.subarray(0, end).toString("utf8")}${ANTIGRAVITY_LIVE_CUT_NOTICE}`;
  block.bytes = LIVE_TEXT_BYTES + 1;
  return true;
}

/** A native call as the normalized tool it is shown as. */
function describeToolCall(update: AntigravityUpdate): {
  name: string;
  input: unknown;
  subagent?: Record<string, unknown>;
  askQuestion?: AntigravityNormalizedAskQuestionInput;
} {
  const { rawInput } = update;
  if (isAntigravityInvokeSubagent(update)) {
    const subagent = normalizeInvokeSubagentInput(rawInput);
    return { name: "spawn_agent", input: subagent, subagent };
  }
  const askQuestion = isAntigravityAskQuestionUpdate(update)
    ? normalizeAntigravityAskQuestionInput(rawInput)
    : undefined;
  if (askQuestion)
    return { name: "AskUserQuestion", input: askQuestion, askQuestion };
  if (isRecord(rawInput)) {
    const nativeName = inferAntigravityNativeToolName(update, rawInput);
    if (nativeName) return normalizeAntigravityToolCall(nativeName, rawInput);
  }
  return { name: update.title || "Antigravity tool", input: rawInput ?? {} };
}

function subagentCallFromInput(
  toolUseId: string,
  input: Record<string, unknown>,
): AntigravitySubagentCall {
  return {
    toolUseId,
    ...(typeof input.description === "string"
      ? { role: input.description }
      : {}),
    ...(typeof input.subagent_type === "string"
      ? { typeName: input.subagent_type }
      : {}),
    ...(typeof input.prompt === "string" ? { prompt: input.prompt } : {}),
  };
}

function toolOutputText(output: unknown, isCommand: boolean): string {
  if (isCommand) return unwrapAntigravityToolOutput(output);
  return typeof output === "string" ? output : JSON.stringify(output);
}

/**
 * One live turn's ACP updates as normalized messages. It keeps none: its
 * owner's projection holds what readers serve (bounded there), so only the
 * open text block and the turn's recent calls stay.
 */
export class AntigravityTranscript {
  private count = 0;
  private text?: LiveTextBlock;
  // Its most recent calls (a passive transcript lasts until the next prompt).
  private tools = new Map<string, SDKMessage>();
  private subagents = new Map<string, AntigravitySubagentCall>();
  private askQuestions = new Map<
    string,
    AntigravityNormalizedAskQuestionInput
  >();
  private commandCalls = new Set<string>();
  private hasTrailingAssistantText = false;

  /** Message IDs are `<prefix>:<n>`, numbered in arrival order. */
  constructor(
    private readonly sessionId: string,
    private readonly prefix = sessionId,
    private readonly askQuestionOutcomes?: Map<
      string,
      AntigravityAskQuestionOutcome
    >,
  ) {}

  private stamp(): { timestamp: string } {
    return { timestamp: new Date().toISOString() };
  }

  /** Whether a text or thinking block is open, still published as streaming. */
  get streaming(): boolean {
    return this.text !== undefined && !this.text.settled;
  }

  /**
   * Commits the open text block without closing it: emits the same id without
   * `_isStreaming`, while keeping the block resumable if more chunks of the
   * same kind arrive after a mid-reply pause.
   */
  settle(): SDKMessage | undefined {
    if (!this.text || this.text.settled) return undefined;
    this.text.settled = true;
    return this.copy(this.text);
  }

  /** Whether the turn emitted assistant text after any tool calls or steers. */
  get endedWithAssistantText(): boolean {
    return this.hasTrailingAssistantText;
  }

  /** Reset trailing assistant-text tracking when a new steer starts mid-turn. */
  resetTrailingAssistantText(): void {
    this.hasTrailingAssistantText = false;
  }

  /** Commits the open text block: the same id without `_isStreaming`. */
  close(): SDKMessage | undefined {
    const text = this.text;
    this.text = undefined;
    return text && !text.settled ? this.copy(text) : undefined;
  }
  /** A copy of the block being assembled, marked when it was cut. */
  private copy(text: LiveTextBlock): SDKMessage {
    return {
      ...structuredClone(text.message),
      ...(text.bytes > LIVE_TEXT_BYTES ? { [ANTIGRAVITY_LIVE_CUT]: true } : {}),
    };
  }

  /** Normalized `spawn_agent` calls observed in this transcript, in order. */
  listSubagentCalls(): AntigravitySubagentCall[] {
    return [...this.subagents.values()];
  }

  /** Look up a previously observed `invoke_subagent` call by ACP `toolCallId`. */
  getSubagentCall(toolCallId: string): AntigravitySubagentCall | undefined {
    return this.subagents.get(toolCallId);
  }

  /**
   * Attach or update a verified `agent_id` on a `spawn_agent` `tool_result`
   * in place (reusing `${toolCallId}:result`, so the owner's projection
   * replaces the result row rather than adding one). Never overwrites a
   * failed invocation.
   */
  enrichSubagentResult(
    toolCallId: string,
    childId: string,
    nickname?: string,
  ): SDKMessage | undefined {
    const call = this.subagents.get(toolCallId);
    if (!call || call.failed) return undefined;
    const message: SDKMessage = {
      type: "user",
      uuid: `${toolCallId}:result`,
      session_id: this.sessionId,
      ...this.stamp(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolCallId,
            content: formatSpawnAgentResult(childId, nickname ?? call.role),
            is_error: false,
          },
        ],
      },
    };
    this.count++;
    return structuredClone(message);
  }

  /**
   * Live messages for one native update, in order. A text or thinking block
   * publishes `_isStreaming` snapshots and is committed when another block
   * starts or the caller closes it.
   */
  accept(update: AntigravityUpdate): SDKMessage[] {
    const kind = update.sessionUpdate;
    if (
      kind === "user_message_chunk" ||
      kind === "agent_message_chunk" ||
      kind === "agent_thought_chunk"
    ) {
      const content = update.content;
      if (
        !content ||
        Array.isArray(content) ||
        content.type !== "text" ||
        typeof content.text !== "string"
      )
        return [];
      return this.acceptText(kind, content.text);
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return [];
    this.hasTrailingAssistantText = false;
    const committed = this.close();
    const out = committed ? [committed] : [];
    const id = update.toolCallId;
    if (!id) return out;
    if (kind === "tool_call") out.push(this.acceptToolCall(id, update));
    else if (update.status === "completed" || update.status === "failed")
      out.push(this.acceptToolResult(id, update));
    return out;
  }

  private acceptText(kind: AntigravityTextKind, added: string): SDKMessage[] {
    if (kind === "agent_message_chunk" && added.length > 0) {
      this.hasTrailingAssistantText = true;
    }
    const out: SDKMessage[] = [];
    let text = this.text;
    if (text?.kind !== kind) {
      const committed = this.close();
      if (committed) out.push(committed);
      text = this.openText(kind);
    }
    if (!appendLiveText(text, added)) return out;
    text.settled = false;
    text.message.message!.content =
      kind === "agent_thought_chunk"
        ? [{ type: "thinking", thinking: text.value }]
        : text.value;
    out.push({ ...this.copy(text), _isStreaming: true });
    return out;
  }

  private openText(kind: AntigravityTextKind): LiveTextBlock {
    const role = kind === "user_message_chunk" ? "user" : "assistant";
    const message: SDKMessage = {
      type: role,
      uuid: `${this.prefix}:${this.count}`,
      session_id: this.sessionId,
      ...this.stamp(),
      message: {
        role,
        content:
          kind === "agent_thought_chunk"
            ? [{ type: "thinking", thinking: "" }]
            : "",
      },
    };
    this.count++;
    this.text = { kind, message, value: "", bytes: 0 };
    return this.text;
  }

  /** The call's row; a repeated call keeps the row of its first update. */
  private acceptToolCall(id: string, update: AntigravityUpdate): SDKMessage {
    const known = this.tools.get(id);
    if (known) return structuredClone(known);
    const call = describeToolCall(update);
    if (call.subagent)
      this.subagents.set(id, subagentCallFromInput(id, call.subagent));
    if (call.askQuestion) {
      this.askQuestions.set(id, call.askQuestion);
      trimOldest(this.askQuestions);
    }
    if (call.name === "Bash") {
      this.commandCalls.add(id);
      while (this.commandCalls.size > LIVE_CALLS) {
        this.commandCalls.delete(this.commandCalls.values().next().value!);
      }
    }
    const message: SDKMessage = {
      type: "assistant",
      uuid: `${id}:call`,
      session_id: this.sessionId,
      ...this.stamp(),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id,
            name: call.name,
            input: call.input,
          },
        ],
      },
    };
    this.count++;
    this.tools.set(id, message);
    trimOldest(this.tools);
    trimOldest(this.subagents);
    return structuredClone(message);
  }

  /** The result row of a call that completed or failed. */
  private acceptToolResult(id: string, update: AntigravityUpdate): SDKMessage {
    const completed = update.status === "completed";
    const failed = update.status === "failed";
    const output = update.rawOutput ?? update.content ?? "";
    const isCommand = this.commandCalls.has(id);
    const rawContent = toolOutputText(output, isCommand);
    const subagent = this.subagents.get(id);
    if (subagent) {
      subagent.completed = completed;
      subagent.failed = failed;
    }
    const askQuestion = this.askQuestions.get(id);
    const askOutcome = this.askQuestionOutcomes?.get(id);
    if (askOutcome) this.askQuestionOutcomes?.delete(id);
    const answered = completed ? askQuestion : undefined;
    const content =
      answered && askOutcome ? askOutcome.formattedText : rawContent;
    let toolUseResult: SDKMessage["toolUseResult"];
    if (answered) {
      toolUseResult = {
        questions: answered.questions,
        answers:
          askOutcome?.answers ??
          parseAntigravityAskQuestionAnswers(answered.questions, content),
      };
    } else if (isCommand) {
      toolUseResult = normalizeAntigravityCommandResult(output);
    }
    const message: SDKMessage = {
      type: "user",
      uuid: `${id}:result`,
      session_id: this.sessionId,
      ...this.stamp(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content,
            is_error: failed,
          },
        ],
      },
      ...(toolUseResult ? { toolUseResult } : {}),
    };
    this.count++;
    return message;
  }
}
