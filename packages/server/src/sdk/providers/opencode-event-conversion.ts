/**
 * Convert OpenCode's live SSE events and message POST responses into YA SDK
 * messages. The caller owns one OpenCodeStreamState per turn.
 */

import type {
  OpenCodeMessagePartDeltaEvent,
  OpenCodeMessagePartUpdatedEvent,
  OpenCodeMessageUpdatedEvent,
  OpenCodePart,
  OpenCodeSSEEvent,
} from "@yep-anywhere/shared";
import type { ContentBlock, SDKMessage } from "../types.js";
import {
  normalizeOpenCodeTool,
  normalizeOpenCodeToolResult,
} from "./opencode-tools.js";

export interface OpenCodeStreamState {
  messageRolesById: Map<string, "user" | "assistant">;
  partMessageIdsById: Map<string, string>;
  partTypesById: Map<string, string>;
  partTextById: Map<string, string>;
  // Text-like parts of each assistant message in arrival order. Live output
  // republishes the whole message under its durable id, because the client
  // replaces a same-id message rather than appending to it.
  textPartIdsByMessageId: Map<string, string[]>;
  completedMessageIds: Set<string>;
  // Messages whose text changed since they were last published, and whether
  // that publication was still streaming.
  changedMessageIds: Set<string>;
  publishedStreamingByMessageId: Map<string, boolean>;
  // Unified tool parts stream pending->running->completed; dedupe the tool_use
  // and tool_result emissions per callID so they appear exactly once.
  toolUseEmitted: Set<string>;
  toolResultEmitted: Set<string>;
  // A turn may contain many model/tool steps. step-finish is not terminal;
  // retain the latest usage for each part and report the aggregate once the
  // session.idle boundary ends the turn.
  stepUsageByPartId: Map<string, OpenCodeUsage>;
  sawAssistantContent: boolean;
  usedPostBodyFallback: boolean;
}

interface OpenCodeUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export function aggregateOpenCodeUsage(
  usageByPartId: ReadonlyMap<string, OpenCodeUsage>,
): OpenCodeUsage | undefined {
  if (usageByPartId.size === 0) return undefined;
  const aggregate: OpenCodeUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  for (const usage of usageByPartId.values()) {
    aggregate.input_tokens += usage.input_tokens;
    aggregate.output_tokens += usage.output_tokens;
    aggregate.cache_read_input_tokens += usage.cache_read_input_tokens;
    aggregate.cache_creation_input_tokens += usage.cache_creation_input_tokens;
  }
  return aggregate;
}

export interface OpenCodeMessageResponse {
  info?: {
    id?: string;
    sessionID?: string;
    role?: "user" | "assistant";
    modelID?: string;
    providerID?: string;
  };
  message?: {
    id?: string;
    sessionID?: string;
    role?: "user" | "assistant";
    modelID?: string;
    providerID?: string;
  };
  parts?: OpenCodePart[];
}

export function getOpenCodeEventSessionId(
  event: OpenCodeSSEEvent,
): string | undefined {
  switch (event.type) {
    case "session.status":
    case "session.idle":
    case "session.diff":
      return event.properties.sessionID;
    case "session.updated":
      return event.properties.info.id;
    case "message.updated":
      return event.properties.info.sessionID;
    case "message.part.updated":
      return event.properties.part.sessionID;
    case "message.part.delta":
      return event.properties.sessionID;
    case "permission.asked":
    case "question.asked":
      return event.properties.sessionID;
    default:
      return undefined;
  }
}

/**
 * Convert an OpenCode SSE event to an SDK message.
 */
export function convertSSEEventToSDKMessage(
  event: OpenCodeSSEEvent,
  sessionId: string,
  streamState: OpenCodeStreamState,
): SDKMessage[] {
  switch (event.type) {
    case "message.part.updated": {
      const partEvent = event as OpenCodeMessagePartUpdatedEvent;
      const part = partEvent.properties.part;
      const delta = partEvent.properties.delta;
      streamState.partMessageIdsById.set(part.id, part.messageID);
      streamState.partTypesById.set(part.id, part.type);

      return convertPartToSDKMessage(
        part,
        sessionId,
        delta,
        streamState,
        streamState.messageRolesById.get(part.messageID),
      );
    }

    case "message.part.delta": {
      const deltaEvent = event as OpenCodeMessagePartDeltaEvent;
      const messageId =
        deltaEvent.properties.messageID ??
        streamState.partMessageIdsById.get(deltaEvent.properties.partID);
      const partType = streamState.partTypesById.get(
        deltaEvent.properties.partID,
      );

      if (!messageId || !partType || deltaEvent.properties.field !== "text") {
        return [];
      }

      const message = convertTextLikePartToSDKMessage(
        {
          partId: deltaEvent.properties.partID,
          messageId,
          partType,
          delta: deltaEvent.properties.delta,
        },
        sessionId,
        streamState,
        streamState.messageRolesById.get(messageId),
      );
      return message ? [message] : [];
    }

    case "message.updated": {
      // Commit only once OpenCode completes the message. Between parts every
      // part seen so far has ended, and a commit there would be followed by
      // its delayed augmented copy after newer streamed text.
      const info = (event as OpenCodeMessageUpdatedEvent).properties.info;
      if (info.role !== "assistant" || !info.time?.completed) return [];
      return commitAssistantSnapshots([info.id], sessionId, streamState);
    }

    case "session.idle":
      // The turn boundary commits any message whose completion was missed.
      return commitAssistantSnapshots(
        [...streamState.textPartIdsByMessageId.keys()],
        sessionId,
        streamState,
      );

    case "session.status":
    case "session.updated":
    case "session.diff":
    case "server.connected":
      // These are status events, not content - skip
      return [];

    default:
      return [];
  }
}

function convertTextLikePartToSDKMessage(
  part: {
    partId: string;
    messageId: string;
    partType: string;
    fullText?: string;
    delta?: string;
  },
  sessionId: string,
  streamState: OpenCodeStreamState,
  messageRole: "user" | "assistant" | undefined,
): SDKMessage | null {
  if (messageRole === "user") {
    return null;
  }

  const previousText = streamState.partTextById.get(part.partId) ?? "";
  const nextText =
    part.delta !== undefined
      ? previousText + part.delta
      : (part.fullText ?? previousText);
  streamState.partTextById.set(part.partId, nextText);
  if (nextText !== previousText) {
    streamState.changedMessageIds.add(part.messageId);
  }

  const partIds = streamState.textPartIdsByMessageId.get(part.messageId);
  if (!partIds) {
    streamState.textPartIdsByMessageId.set(part.messageId, [part.partId]);
  } else if (!partIds.includes(part.partId)) {
    partIds.push(part.partId);
  }

  return buildAssistantSnapshotMessage(part.messageId, sessionId, streamState);
}

function commitAssistantSnapshots(
  messageIds: string[],
  sessionId: string,
  streamState: OpenCodeStreamState,
): SDKMessage[] {
  const committed: SDKMessage[] = [];
  for (const messageId of messageIds) {
    streamState.completedMessageIds.add(messageId);
    const message = buildAssistantSnapshotMessage(
      messageId,
      sessionId,
      streamState,
    );
    if (message) committed.push(message);
  }
  return committed;
}

/**
 * The message's text and reasoning so far, published under the OpenCode
 * message id (== the durable message.id) so the client replaces the same
 * row and a later durable read merges by id. Snapshots stay `_isStreaming`
 * until the message completes; the completed one commits it. Returns null
 * when the content and streaming state are unchanged.
 */
function buildAssistantSnapshotMessage(
  messageId: string,
  sessionId: string,
  streamState: OpenCodeStreamState,
): SDKMessage | null {
  const streaming = !streamState.completedMessageIds.has(messageId);
  if (
    !streamState.changedMessageIds.has(messageId) &&
    streamState.publishedStreamingByMessageId.get(messageId) === streaming
  ) {
    return null;
  }
  const partIds = streamState.textPartIdsByMessageId.get(messageId) ?? [];
  const blocks: ContentBlock[] = [];
  for (const partId of partIds) {
    const text = streamState.partTextById.get(partId);
    if (!text) continue;
    blocks.push(
      streamState.partTypesById.get(partId) === "reasoning"
        ? { type: "thinking", thinking: text }
        : { type: "text", text },
    );
  }
  if (blocks.length === 0) return null;
  streamState.changedMessageIds.delete(messageId);
  streamState.publishedStreamingByMessageId.set(messageId, streaming);

  const content =
    blocks.length === 1 && blocks[0]?.type === "text"
      ? (blocks[0].text ?? "")
      : blocks;

  return {
    type: "assistant",
    session_id: sessionId,
    uuid: messageId,
    ...(streaming ? { _isStreaming: true } : {}),
    message: {
      role: "assistant",
      content,
    },
  } as SDKMessage;
}

export function convertOpenCodeMessageResponseToSDKMessages(
  response: OpenCodeMessageResponse | null,
  sessionId: string,
): SDKMessage[] {
  const info = response?.info ?? response?.message;
  if (info?.role !== "assistant" || !Array.isArray(response?.parts)) {
    return [];
  }

  const contentBlocks: ContentBlock[] = [];
  for (const part of response.parts) {
    if (part.type === "reasoning" && part.text) {
      contentBlocks.push({ type: "thinking", thinking: part.text });
    } else if (part.type === "text" && part.text) {
      contentBlocks.push({ type: "text", text: part.text });
    }
  }

  if (contentBlocks.length === 0) return [];

  const content =
    contentBlocks.length === 1 && contentBlocks[0]?.type === "text"
      ? (contentBlocks[0].text ?? "")
      : contentBlocks;

  return [
    {
      type: "assistant",
      session_id: sessionId,
      uuid: info.id,
      message: {
        role: "assistant",
        model:
          info.providerID && info.modelID
            ? `${info.providerID}/${info.modelID}`
            : info.modelID,
        content,
      },
    } as SDKMessage,
  ];
}

/**
 * Convert an OpenCode part to an SDK message.
 */
function convertPartToSDKMessage(
  part: OpenCodePart,
  sessionId: string,
  delta: string | undefined,
  streamState: OpenCodeStreamState,
  messageRole: "user" | "assistant" | undefined,
): SDKMessage[] {
  switch (part.type) {
    case "text":
    case "reasoning": {
      const message = convertTextLikePartToSDKMessage(
        {
          partId: part.id,
          messageId: part.messageID,
          partType: part.type,
          fullText: part.text,
          delta,
        },
        sessionId,
        streamState,
        messageRole,
      );
      return message ? [message] : [];
    }

    case "step-start":
      // Start of a processing step - no content to emit
      return [];

    case "step-finish": {
      // End of one model/tool step, not the end of the user turn.
      if (part.tokens) {
        streamState.stepUsageByPartId.set(part.id, {
          input_tokens: part.tokens.input ?? 0,
          output_tokens: part.tokens.output ?? 0,
          cache_read_input_tokens: part.tokens.cache?.read ?? 0,
          cache_creation_input_tokens: part.tokens.cache?.write ?? 0,
        });
      }
      return [];
    }

    // Unified tool part (opencode 1.16+): one type:"tool" part streams
    // pending -> running -> completed/error. Emit the tool_use once the call
    // is underway, then the tool_result once it settles, deduped by callID.
    case "tool":
      return convertUnifiedToolPart(part, sessionId, streamState);

    case "tool-use": {
      // Legacy split tool invocation (older opencode)
      const normalized = normalizeOpenCodeTool(part.tool, part.input);
      return [
        {
          type: "assistant",
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: part.id,
                name: normalized.name,
                input: normalized.input,
              },
            ],
          },
        } as SDKMessage,
      ];
    }

    case "tool-result": {
      // Legacy split tool result (older opencode)
      return [
        {
          type: "user",
          session_id: sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: part.id,
                content: part.error ?? String(part.output ?? ""),
              },
            ],
          },
        } as SDKMessage,
      ];
    }

    default:
      return [];
  }
}

/**
 * Convert a unified `type:"tool"` part into YA tool_use/tool_result messages.
 *
 * The same part is delivered repeatedly as its `state.status` advances
 * (pending -> running -> completed/error) and `state.input`/`state.output`
 * fill in. Emit the tool_use once the call is underway (running or settled)
 * and the tool_result once it settles, each deduped by callID so a streamed
 * tool appears exactly once. A fast tool whose first update is already
 * completed yields both messages at once.
 */
function convertUnifiedToolPart(
  part: OpenCodePart,
  sessionId: string,
  streamState: OpenCodeStreamState,
): SDKMessage[] {
  const callId = part.callID;
  if (!callId) return [];

  const status = part.state?.status;
  const settled = status === "completed" || status === "error";
  const underway = status === "running" || settled;
  const messages: SDKMessage[] = [];

  if (underway && !streamState.toolUseEmitted.has(callId)) {
    streamState.toolUseEmitted.add(callId);
    const normalized = normalizeOpenCodeTool(part.tool, part.state?.input);
    messages.push({
      type: "assistant",
      session_id: sessionId,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: callId,
            name: normalized.name,
            input: normalized.input,
          },
        ],
      },
    } as SDKMessage);
  }

  if (settled && !streamState.toolResultEmitted.has(callId)) {
    streamState.toolResultEmitted.add(callId);
    const error = part.state?.error;
    const output = part.state?.output;
    const content =
      error ??
      (typeof output === "string" ? output : JSON.stringify(output ?? ""));
    const toolUseResult = normalizeOpenCodeToolResult(
      part.tool,
      part.state?.attachments,
    );
    messages.push({
      type: "user",
      session_id: sessionId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: callId,
            content,
            is_error: status === "error" || Boolean(error),
          },
        ],
      },
      ...(toolUseResult !== undefined ? { toolUseResult } : {}),
    } as SDKMessage);
  }

  return messages;
}
