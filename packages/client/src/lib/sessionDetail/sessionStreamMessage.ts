import {
  findGoalCommand,
  isLiveToolOutputMessage,
  type ProviderName,
  type SlashCommand,
  TOOL_OUTPUT_PREVIEW_MESSAGE_TYPE,
  withKnownGoal,
} from "@yep-anywhere/shared";
import { isChildFrame } from "@yep-anywhere/shared/transcript/childFrame";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { getLiveToolOutputEnabled } from "../../hooks/useLiveToolOutputEnabled";
import type { Message, SessionMetadata } from "../../types";
import { logSessionUiTrace } from "../diagnostics/uiTrace";
import { getContextUsageFromTokenUsageMessage } from "../streamedContextUsage";
import {
  clearCompletedToolOutputPreviews,
  setToolOutputPreview,
} from "../toolOutputPreviews";
import {
  type StreamProgressSource,
  visibleStreamProgressSource,
} from "../visibleStreamProgress";
import {
  type DeferredMessage,
  extractUserMessageText,
  type PendingMessage,
  removeEchoedQueueMessage,
} from "./userTurnEcho";

/** A live stream event: its envelope type beside the event's own fields. */
export type SessionStreamEventData = {
  eventType: string;
  [key: string]: unknown;
};

/** What a provider message on the session stream reads and changes. */
export interface SessionStreamMessageContext {
  sessionId: string;
  sessionProvider: ProviderName | undefined;
  sessionModel: string | undefined;
  deliveredDeferredTempIdsRef: RefObject<Set<string>>;
  noteStreamActivity: (immediate?: boolean) => void;
  noteStreamProgressLiveness: (source: StreamProgressSource) => void;
  registerToolUseAgent: (toolUseId: string, agentId: string) => void;
  /** Takes partial content; true when it consumed the event. */
  handleStreamEvent: (data: Record<string, unknown>) => boolean;
  clearStreaming: () => void;
  clearStreamingPlaceholders: () => void;
  handleStreamMessageEvent: (incoming: Message) => void;
  removePendingMessage: (tempId: string) => void;
  setPendingMessages: Dispatch<SetStateAction<PendingMessage[]>>;
  setDeferredMessagesState: Dispatch<SetStateAction<DeferredMessage[]>>;
  setPromptSuggestion: Dispatch<SetStateAction<string | null>>;
  setSlashCommands: Dispatch<SetStateAction<SlashCommand[]>>;
  setSessionTools: Dispatch<SetStateAction<string[]>>;
  setMcpServers: Dispatch<SetStateAction<string[]>>;
  setIsCompacting: (value: boolean) => void;
  updateSession: (
    update: (prev: SessionMetadata | null) => SessionMetadata | null,
  ) => void;
}

function streamMessageId(sdkMessage: SessionStreamEventData): string {
  // Extract id - prefer uuid, fall back to id field, then generate
  const rawUuid = sdkMessage.uuid;
  const rawId = sdkMessage.id;
  return (
    (typeof rawUuid === "string" ? rawUuid : null) ??
    (typeof rawId === "string" ? rawId : null) ??
    `msg-${Date.now()}`
  );
}

/** Takes a live tool output preview, or drops it when the reader declined. */
function consumeToolOutputMessage(sdkMessage: SessionStreamEventData): boolean {
  // Live output of a running tool call: shown on its pending row only,
  // and dropped here when declined, since older servers ignore the
  // subscription's request not to send it.
  if (!getLiveToolOutputEnabled() && isLiveToolOutputMessage(sdkMessage)) {
    return true;
  }
  if (sdkMessage.type === TOOL_OUTPUT_PREVIEW_MESSAGE_TYPE) {
    if (
      typeof sdkMessage.tool_use_id === "string" &&
      typeof sdkMessage.content === "string"
    ) {
      setToolOutputPreview(sdkMessage.tool_use_id, sdkMessage.content);
    }
    return true;
  }
  return false;
}

/** Takes a predicted next prompt, which is not transcript content. */
function consumePromptSuggestion(
  sdkMessage: SessionStreamEventData,
  { setPromptSuggestion }: SessionStreamMessageContext,
): void {
  const suggestion = sdkMessage.suggestion;
  if (typeof suggestion === "string" && suggestion.trim()) {
    setPromptSuggestion(suggestion);
  }
}

function applyInitMessage(
  sdkMessage: SessionStreamEventData,
  context: SessionStreamMessageContext,
): void {
  const { setSlashCommands, setSessionTools, setMcpServers } = context;
  if (Array.isArray(sdkMessage.slash_commands)) {
    const legacyNames = sdkMessage.slash_commands as string[];
    setSlashCommands((current) => {
      if (current.some((command) => command.invocation)) {
        return current;
      }
      return legacyNames.map((name) => ({
        name,
        description: "",
      }));
    });
  }
  if (Array.isArray(sdkMessage.tools)) {
    setSessionTools(sdkMessage.tools as string[]);
  }
  if (Array.isArray(sdkMessage.mcp_servers)) {
    setMcpServers(sdkMessage.mcp_servers as string[]);
  }
}

/** Applies a system message; true when it is not transcript content. */
function consumeSystemMessage(
  sdkMessage: SessionStreamEventData,
  context: SessionStreamMessageContext,
): boolean {
  const { sessionModel, sessionProvider, setIsCompacting, updateSession } =
    context;

  // Extract slash_commands, tools, and mcp_servers from init messages
  if (sdkMessage.subtype === "init") {
    applyInitMessage(sdkMessage, context);
  }

  // Handle synthetic token usage messages from provider-specific
  // notifications so context usage reflects actual provider state.
  if (sdkMessage.subtype === "token_usage") {
    const usage = getContextUsageFromTokenUsageMessage(
      sdkMessage,
      sessionModel,
      sessionProvider,
    );
    if (usage) {
      updateSession((prev) => (prev ? { ...prev, contextUsage: usage } : prev));
    }
    // Token usage messages are telemetry, not transcript content.
    return true;
  }

  // Handle status messages (compacting indicator)
  if (sdkMessage.subtype === "status") {
    const status = sdkMessage.status as "compacting" | null;
    setIsCompacting(status === "compacting");
    // Don't add status messages to the message list - they're transient
    return true;
  }

  // Clear compacting state when compact_boundary arrives (compaction complete)
  if (sdkMessage.subtype === "compact_boundary") {
    setIsCompacting(false);
    // Let the message be added to show the completed compaction indicator
  }
  return false;
}

/**
 * Resolves pending and queued rows whose turn the server echoed back.
 */
function resolveEchoedSends(
  sdkMessage: SessionStreamEventData,
  context: SessionStreamMessageContext,
): void {
  const {
    sessionId,
    deliveredDeferredTempIdsRef,
    removePendingMessage,
    setDeferredMessagesState,
    setPendingMessages,
    setPromptSuggestion,
  } = context;
  const msgType = sdkMessage.type;

  // Handle tempId for pending message resolution
  // When server echoes back tempId, remove from pending/deferred queues.
  // Deferred promotion should also be reflected by a deferred-queue event,
  // but this reconciles clients that miss that event across reconnects.
  const tempId = sdkMessage.tempId as string | undefined;
  // A delivered queued bundle echoes back every merged chunk's id; an
  // unbundled turn carries just the single tempId. Clearing by this id set
  // is what lets all chips of a time-marked merged turn resolve without
  // re-matching their original text.
  const echoedTempIds = Array.isArray(sdkMessage.tempIds)
    ? (sdkMessage.tempIds as string[]).filter(
        (id): id is string => typeof id === "string",
      )
    : tempId
      ? [tempId]
      : [];
  if (msgType === "system" && sdkMessage.subtype === "local_command") {
    for (const id of echoedTempIds) removePendingMessage(id);
  }
  if (msgType === "user") {
    setPromptSuggestion(null);
    const incomingText = extractUserMessageText(sdkMessage);
    logSessionUiTrace("user-echo", {
      sessionId,
      tempId: tempId ?? null,
      textLength: incomingText?.length ?? 0,
    });
    // Clear optimistic pending sends (the normal-send flow) by id, or by
    // content for providers that omit tempId on the user echo. Deferred
    // rows clear only by identity: matching text is not enough because an
    // identical prompt could still be queued.
    if (echoedTempIds.length) {
      for (const id of echoedTempIds) {
        removePendingMessage(id);
        deliveredDeferredTempIdsRef.current.add(id);
      }
      setDeferredMessagesState((prev) =>
        removeEchoedQueueMessage(prev, echoedTempIds),
      );
    } else if (incomingText) {
      setPendingMessages((prev) =>
        removeEchoedQueueMessage(prev, undefined, incomingText),
      );
    }
  }
}

/** Applies one provider message from the session stream. */
export function applySessionStreamMessage(
  sdkMessage: SessionStreamEventData,
  context: SessionStreamMessageContext,
): void {
  // The message event contains the SDK message directly
  // Pass through all fields without stripping
  const id = streamMessageId(sdkMessage);

  // Extract type and role
  const msgType =
    typeof sdkMessage.type === "string" ? sdkMessage.type : undefined;
  const msgRole = sdkMessage.role as Message["role"] | undefined;
  const isLiveStreamingUpdate =
    msgType === "stream_event" || sdkMessage._isStreaming === true;
  const progressSource = isLiveStreamingUpdate
    ? visibleStreamProgressSource(sdkMessage)
    : null;

  // Track stream activity for engagement/freshness UI. Queue state,
  // status, and full user/assistant messages stay immediate; live
  // token/delta freshness is coalesced.
  context.noteStreamActivity(!isLiveStreamingUpdate);

  if (progressSource) context.noteStreamProgressLiveness(progressSource);

  // A child's own frames belong to its page. Stop them before they touch
  // the parent's transcript, streaming row or pre-load buffer.
  if (isChildFrame(sdkMessage)) {
    const { parentToolUseId, agentId } = sdkMessage;
    if (typeof parentToolUseId === "string" && typeof agentId === "string")
      context.registerToolUseAgent(parentToolUseId, agentId);
    if (msgType === "user") clearCompletedToolOutputPreviews(sdkMessage);
    return;
  }

  // Handle stream_event messages (partial content from streaming API)
  // Delegate to useStreamingContent hook
  if (msgType === "stream_event") {
    if (context.handleStreamEvent(sdkMessage)) {
      return; // Event was handled, don't process as regular message
    }
  }

  if (consumeToolOutputMessage(sdkMessage)) return;
  if (msgType === "user") clearCompletedToolOutputPreviews(sdkMessage);

  if (msgType === "prompt_suggestion") {
    consumePromptSuggestion(sdkMessage, context);
    return;
  }

  // For assistant messages, clear streaming state and remove ALL streaming placeholders
  if (msgType === "assistant") {
    context.clearStreaming();
    context.clearStreamingPlaceholders();
  }

  // Build message object, preserving all SDK fields
  const incoming: Message = {
    ...(sdkMessage as Partial<Message>),
    id,
    type: msgType,
    // Ensure role is set for user/assistant types
    role:
      msgRole ??
      (msgType === "user" || msgType === "assistant" ? msgType : undefined),
  };

  // Remove eventType from the message (it's stream envelope, not message data)
  (incoming as { eventType?: string }).eventType = undefined;

  if (Array.isArray(sdkMessage.slash_command_inventory)) {
    const inventory = sdkMessage.slash_command_inventory as SlashCommand[];
    // A live inventory reported before the provider states its goal
    // (process start, skills refresh) must not erase the known goal.
    context.setSlashCommands(
      (current) =>
        withKnownGoal(inventory, findGoalCommand(current)) ?? inventory,
    );
  }

  if (msgType === "system" && consumeSystemMessage(sdkMessage, context)) return;

  resolveEchoedSends(sdkMessage, context);

  context.handleStreamMessageEvent(incoming);
}
