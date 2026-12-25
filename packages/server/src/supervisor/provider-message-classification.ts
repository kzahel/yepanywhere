import type { SDKMessage } from "../sdk/types.js";

export type ClaudeSessionState = "idle" | "running" | "requires_action";

/**
 * IMPORTANT: Never filter out messages by type before emitting to SSE!
 *
 * Tool results are user-type messages containing tool_result content blocks.
 * If you filter out user messages, tool calls will appear stuck in "pending"
 * state until the page is refreshed (when JSONL is fetched from disk).
 *
 * The client-side mergeMessages handles deduplication by UUID, so duplicate
 * emissions are safe and expected (queueMessage emits user messages, and
 * the iterator also yields them).
 *
 * @returns true - always emit the message
 */
export function shouldEmitMessage(_message: SDKMessage): boolean {
  // Always emit. DO NOT add filtering here!
  // See docstring above for why this is critical.
  return true;
}

/** Control-plane updates are observable, but do not make a transcript unread. */
export function isProviderContentMessage(message: SDKMessage): boolean {
  if (message.type === "system") {
    switch (message.subtype) {
      case "init":
      case "commands_changed":
      case "config_ack":
      case "session_state_changed":
      case "token_usage":
        return false;
    }
  }
  return true;
}

export function getClaudeSessionStateChange(
  message: SDKMessage,
): ClaudeSessionState | null {
  if (
    message.type !== "system" ||
    message.subtype !== "session_state_changed"
  ) {
    return null;
  }
  const state = message.state;
  return state === "idle" || state === "running" || state === "requires_action"
    ? state
    : null;
}

export function getSdkMessageSubtype(message: SDKMessage): string | undefined {
  return typeof message.subtype === "string" ? message.subtype : undefined;
}

// Top-level SDK message types that represent real turn content. Each one is part
// of a model/tool turn that is guaranteed to eventually reach a `result`, so
// waking on them can never pin the process `in-turn` forever.
const WAKE_WORK_MESSAGE_TYPES = new Set<string>([
  "assistant",
  "user",
  "stream_event",
]);

// `system` message subtypes that represent live Claude-owned background work
// which can wake the session later. Mirrors the task lifecycle tracked for
// reap-retention in ClaudeProviderRetentionTracker.observeMessage.
const WAKE_WORK_SYSTEM_SUBTYPES = new Set<string>([
  "task_started",
  "task_progress",
  "task_updated",
  "task_notification",
]);

/**
 * Decide whether a post-idle provider message should promote a coarse-idle owned
 * process back to `in-turn` (see promoteIdleForProviderWork and doc
 * tactical/015-claude-background-task-idle-reap.md).
 *
 * This is an allowlist (default-deny) on purpose. The original blacklist ("wake
 * on everything except result / session_state_changed / init") woke the process
 * on any message the SDK introduced that we did not model. That included
 * `prompt_suggestion` — a post-turn, predicted-next-prompt message that is never
 * followed by a `result` — so finished sessions got pinned as "thinking" forever
 * and were never idle-reaped. To add a wake trigger, name it here.
 *
 * Reap-safety is owned separately by ClaudeProviderRetentionTracker; this
 * predicate only governs the cosmetic `in-turn` activity flip. So an unmodeled
 * future message type degrades safely to "no wake" rather than "stuck", and a
 * genuine background task still shows as live via the retention overlay
 * (verified-waiting-provider) regardless of this flip.
 */
export function isProviderWorkWakeMessage(message: SDKMessage): boolean {
  // Replayed history and native state notifications do not start a turn.
  if (message.isReplay || message._passiveProviderUpdate) return false;
  if (getClaudeSessionStateChange(message)) return false;
  if (message.type === "system") {
    const subtype = getSdkMessageSubtype(message);
    return subtype !== undefined && WAKE_WORK_SYSTEM_SUBTYPES.has(subtype);
  }
  return WAKE_WORK_MESSAGE_TYPES.has(message.type);
}
