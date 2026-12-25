import { randomUUID } from "node:crypto";
import type {
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import type { getLogger } from "../../logging/logger.js";
import { attachToolResultMediaCandidates } from "../../media/inlineImageData.js";
import type { SDKMessage } from "../types.js";
import type { GrokCommandInventory } from "./grok-acp-slash-commands.js";
import {
  type NormalizedGrokToolState,
  buildGrokStructuredToolResult,
  formatGrokToolResultContent,
  grokToolResultMediaCandidate,
  hasGrokToolUseMetadata,
  isTerminalGrokToolUpdate,
  normalizeGrokToolUpdate,
} from "./grok-tool-normalization.js";

export type GrokLiveToolState = NormalizedGrokToolState & {
  resultEmitted: boolean;
};

/**
 * Convert ACP SessionUpdate to SDKMessage (Phase 1 normalization for Grok events).
 * Handles: agent_thought_chunk (thinking), agent_message_chunk, tool_call/tool_call_update,
 * plan. See the Grok 15-agent-mode.md table.
 */
export function convertUpdateToSDKMessage(
  update: SessionUpdate,
  sessionId: string,
  toolStates: Map<string, GrokLiveToolState>,
  commandInventory: GrokCommandInventory,
  eventUuid: string | undefined,
  log: ReturnType<typeof getLogger>,
): SDKMessage | null {
  const updateType = update.sessionUpdate;

  switch (updateType) {
    case "agent_message_chunk": {
      // Streaming text chunks are primarily buffered + emitted from yieldUpdates.
      // This path is a fallback for non-buffered cases.
      if ("content" in update) {
        const contentBlock = update.content;
        if (
          contentBlock &&
          typeof contentBlock === "object" &&
          "type" in contentBlock &&
          contentBlock.type === "text" &&
          "text" in contentBlock
        ) {
          return {
            type: "assistant",
            uuid: eventUuid,
            session_id: sessionId,
            message: {
              role: "assistant",
              content: contentBlock.text as string,
            },
          } as SDKMessage;
        }
      }
      return null;
    }
    case "agent_thought_chunk": {
      // Streaming thoughts are accumulated in yieldUpdates (thinkingBuffer) to avoid
      // emitting a brand-new tiny thinking block per token/chunk (the root cause of the
      // repeated "Thinking ▸ <word>" symptom). We return null here so the buffered
      // growing block is the only one the client sees.
      return null;
    }

    case "tool_call": {
      const toolUpdate = update as ToolCall & { sessionUpdate: "tool_call" };
      return buildToolUseMessage(toolUpdate, sessionId, toolStates);
    }

    case "tool_call_update": {
      const toolResultUpdate = update as ToolCallUpdate & {
        sessionUpdate: "tool_call_update";
        error?: string;
      };
      if (isTerminalGrokToolUpdate(toolResultUpdate)) {
        const toolCallId = toolResultUpdate.toolCallId ?? "";
        const previous = toolStates.get(toolCallId);
        const normalized = normalizeGrokToolUpdate(toolResultUpdate, previous);
        const state: GrokLiveToolState = {
          ...normalized,
          resultEmitted: previous?.resultEmitted ?? false,
        };
        toolStates.set(toolCallId, state);
        if (state.resultEmitted) return null;
        state.resultEmitted = true;

        const message = {
          type: "user",
          uuid: toolCallId ? `${toolCallId}:result` : undefined,
          session_id: sessionId,
          toolUseResult: buildGrokStructuredToolResult(toolResultUpdate, state),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolCallId,
                is_error:
                  toolResultUpdate.status === "failed" ||
                  !!toolResultUpdate.error,
                content: formatGrokToolResultContent(toolResultUpdate, state),
              },
            ],
          },
        } as SDKMessage;
        const mediaCandidate = grokToolResultMediaCandidate(toolResultUpdate);
        if (mediaCandidate) {
          attachToolResultMediaCandidates(message, [mediaCandidate]);
        }
        return message;
      }
      if (hasGrokToolUseMetadata(toolResultUpdate)) {
        return buildToolUseMessage(toolResultUpdate, sessionId, toolStates);
      }
      return null;
    }

    case "plan": {
      const entries = update.entries ?? [];
      if (entries.length > 0) {
        return {
          type: "assistant",
          uuid: eventUuid,
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: entries
                  .map((entry) => `${entry.status}: ${entry.content}`)
                  .join("\n"),
              },
            ],
          },
        } as SDKMessage;
      }
      return null;
    }

    case "available_commands_update":
      return {
        type: "system",
        subtype: "commands_changed",
        session_id: sessionId,
        slash_commands: commandInventory.commands.map(
          (command) => command.name,
        ),
        slash_command_inventory: commandInventory.commands,
      } as SDKMessage;

    default:
      log.trace(
        { updateType, update },
        "Unhandled Grok ACP update type (Phase 1 placeholder - extend in later phase)",
      );
      return null;
  }
}

function buildToolUseMessage(
  toolUpdate: ToolCall | ToolCallUpdate,
  sessionId: string,
  toolStates: Map<string, GrokLiveToolState>,
): SDKMessage {
  const toolCallId = toolUpdate.toolCallId ?? randomUUID();
  const previous = toolStates.get(toolCallId);
  const normalized = normalizeGrokToolUpdate(toolUpdate, previous);
  const state: GrokLiveToolState = {
    ...normalized,
    resultEmitted: previous?.resultEmitted ?? false,
  };
  toolStates.set(toolCallId, state);
  return {
    type: "assistant",
    uuid: toolCallId,
    session_id: sessionId,
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: toolCallId,
          name: state.name,
          input: state.input,
        },
      ],
    },
  } as SDKMessage;
}
