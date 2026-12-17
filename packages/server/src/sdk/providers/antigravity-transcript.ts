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

/**
 * One live turn's ACP updates as normalized messages. It keeps none: its
 * owner's projection holds what readers serve (bounded there), so only the
 * open text block and the turn's recent calls stay.
 */
export class AntigravityTranscript {
  private count = 0;
  private text?: {
    kind: string;
    message: SDKMessage;
    value: string;
    /** UTF-8 bytes in `value`; a live block stops growing past the cap. */
    bytes: number;
    /** True after `settle()` emitted a non-streaming snapshot while keeping the block resumable. */
    settled?: boolean;
  };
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
  private copy(text: NonNullable<typeof this.text>): SDKMessage {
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
      if (kind === "agent_message_chunk" && content.text.length > 0) {
        this.hasTrailingAssistantText = true;
      }
      const out: SDKMessage[] = [];
      if (this.text?.kind !== kind) {
        const committed = this.close();
        if (committed) out.push(committed);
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
      }
      const added = Buffer.byteLength(content.text, "utf8");
      // A block past the cap keeps its beginning and one notice.
      if (this.text!.bytes + added > LIVE_TEXT_BYTES) {
        // Already cut: nothing new to show.
        if (this.text!.bytes > LIVE_TEXT_BYTES) return out;
        // The part of this chunk that fits, cut at a character boundary.
        const fits = Buffer.from(content.text, "utf8");
        let end = LIVE_TEXT_BYTES - this.text!.bytes;
        while (end > 0 && (fits[end]! & 0xc0) === 0x80) end--;
        this.text!.value +=
          `${fits.subarray(0, end).toString("utf8")}${ANTIGRAVITY_LIVE_CUT_NOTICE}`;
        this.text!.bytes = LIVE_TEXT_BYTES + 1;
      } else {
        this.text!.value += content.text;
        this.text!.bytes += added;
      }
      this.text!.settled = false;
      this.text!.message.message!.content =
        kind === "agent_thought_chunk"
          ? [{ type: "thinking", thinking: this.text!.value }]
          : this.text!.value;
      out.push({ ...this.copy(this.text!), _isStreaming: true });
      return out;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return [];
    this.hasTrailingAssistantText = false;
    const committed = this.close();
    const out = committed ? [committed] : [];
    const id = update.toolCallId;
    if (!id) return out;
    if (kind === "tool_call") {
      const isSubagent = isAntigravityInvokeSubagent(update);
      const askQuestionInput =
        !isSubagent && isAntigravityAskQuestionUpdate(update)
          ? normalizeAntigravityAskQuestionInput(update.rawInput)
          : undefined;
      let message = this.tools.get(id);
      if (!message) {
        const subagentInput = isSubagent
          ? normalizeInvokeSubagentInput(update.rawInput)
          : undefined;
        const rawInputRecord = isRecord(update.rawInput)
          ? update.rawInput
          : undefined;
        const nativeName =
          !isSubagent && !askQuestionInput && rawInputRecord
            ? inferAntigravityNativeToolName(update, rawInputRecord)
            : undefined;
        const normalizedTool =
          nativeName && rawInputRecord
            ? normalizeAntigravityToolCall(nativeName, rawInputRecord)
            : undefined;
        const toolName = isSubagent
          ? "spawn_agent"
          : askQuestionInput
            ? "AskUserQuestion"
            : normalizedTool
              ? normalizedTool.name
              : update.title || "Antigravity tool";
        const normalizedInput =
          subagentInput ??
          askQuestionInput ??
          normalizedTool?.input ??
          update.rawInput ??
          {};
        if (subagentInput) {
          this.subagents.set(id, {
            toolUseId: id,
            ...(typeof subagentInput.description === "string"
              ? { role: subagentInput.description }
              : {}),
            ...(typeof subagentInput.subagent_type === "string"
              ? { typeName: subagentInput.subagent_type }
              : {}),
            ...(typeof subagentInput.prompt === "string"
              ? { prompt: subagentInput.prompt }
              : {}),
          });
        }
        if (askQuestionInput) {
          this.askQuestions.set(id, askQuestionInput);
          trimOldest(this.askQuestions);
        }
        if (toolName === "Bash") {
          this.commandCalls.add(id);
          while (this.commandCalls.size > LIVE_CALLS) {
            this.commandCalls.delete(this.commandCalls.values().next().value!);
          }
        }
        message = {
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
                name: toolName,
                input: normalizedInput,
              },
            ],
          },
        };
        this.count++;
        this.tools.set(id, message);
        trimOldest(this.tools);
        trimOldest(this.subagents);
      }
      out.push(structuredClone(message));
      return out;
    }
    if (update.status !== "completed" && update.status !== "failed") return out;
    const output = update.rawOutput ?? update.content ?? "";
    const isCommand = this.commandCalls.has(id);
    const rawContent = isCommand
      ? unwrapAntigravityToolOutput(output)
      : typeof output === "string"
        ? output
        : JSON.stringify(output);
    const subagent = this.subagents.get(id);
    if (subagent) {
      subagent.completed = update.status === "completed";
      subagent.failed = update.status === "failed";
    }
    const askQuestion = this.askQuestions.get(id);
    const askOutcome = this.askQuestionOutcomes?.get(id);
    if (askOutcome) this.askQuestionOutcomes?.delete(id);
    const content =
      askQuestion && update.status === "completed" && askOutcome
        ? askOutcome.formattedText
        : rawContent;
    const toolUseResult =
      askQuestion && update.status === "completed"
        ? {
            questions: askQuestion.questions,
            answers:
              askOutcome?.answers ??
              parseAntigravityAskQuestionAnswers(
                askQuestion.questions,
                content,
              ),
          }
        : isCommand
          ? normalizeAntigravityCommandResult(output)
          : undefined;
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
            is_error: update.status === "failed",
          },
        ],
      },
      ...(toolUseResult ? { toolUseResult } : {}),
    };
    this.count++;
    out.push(message);
    return out;
  }
}
