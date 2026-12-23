import type { RenderItem, ToolCallItem } from "./items.js";
import { toolDeclaresCommentary } from "./toolCommentarySource.js";
import { canonicalizeToolName } from "./toolNames.js";

export function isMediaToolCall(item: ToolCallItem): boolean {
  return (item.toolResult?.media?.length ?? 0) > 0;
}

/**
 * Why Conversation view retains or condenses a render item.
 *
 * - `activity`: routine work folded into the per-turn summary.
 * - `error`: retained because it is a failure, not because it is conversation.
 * - `importance`: retained conversation content (prompts, prose, media, plans).
 */
export type ConversationViewSurfaceReason = "activity" | "error" | "importance";

export function conversationViewSurfaceReason(
  item: RenderItem,
  { mcpAppViews = false }: { mcpAppViews?: boolean } = {},
): ConversationViewSurfaceReason {
  if (item.type === "thinking" || item.type === "conversation_activity") {
    return "activity";
  }
  if (item.type === "task_notification") {
    const status = item.status?.toLowerCase();
    return status === "failed" || status === "error" ? "error" : "activity";
  }
  if (item.type === "system") {
    return item.subtype === "subagent_activity" ? "activity" : "importance";
  }
  if (item.type !== "tool_call") {
    return "importance";
  }
  if (item.status === "error" || item.status === "incomplete") {
    return "error";
  }
  // A plan update is conversation, and so is a question the agent stopped to
  // put to the user: the options offered and the answer chosen are the user's
  // own decision, not routine work to fold away.
  const canonicalTool = canonicalizeToolName(item.toolName);
  if (canonicalTool === "UpdatePlan" || canonicalTool === "AskUserQuestion") {
    return "importance";
  }
  // A call whose view the reader can open is output meant for them; folded
  // away, its Show app view button would be unreachable.
  if (
    isMediaToolCall(item) ||
    toolDeclaresCommentary(item) ||
    (item.workflow?.markers.length ?? 0) > 0 ||
    (mcpAppViews && item.mcpApp)
  ) {
    return "importance";
  }
  return "activity";
}

/**
 * Errors and incomplete calls retain their ordinary renderer: Conversation
 * view may compress routine work, but it must not erase actionable failure
 * state. Media calls also retain their media-only renderer so images stay
 * associated with the assistant turn.
 */
export function isConversationViewActivity(item: RenderItem): boolean {
  return conversationViewSurfaceReason(item) === "activity";
}
