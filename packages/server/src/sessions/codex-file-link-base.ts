import type { CodexSessionEntry } from "@yep-anywhere/shared";
import { isRecord } from "@yep-anywhere/shared";
import type { Message } from "../supervisor/types.js";

/**
 * Rollout facts that decide where an assistant message's relative file links
 * start. Rollouts rarely say so on the message itself, but every turn records
 * the working directory it ran in.
 */
export interface CodexFileLinkBaseState {
  sessionCwd?: string;
  turnCwd?: string;
  /** Messages written in an environment on another computer. */
  remoteMessageIds: Set<string>;
}

export function createCodexFileLinkBaseState(): CodexFileLinkBaseState {
  return { remoteMessageIds: new Set() };
}

export function cloneCodexFileLinkBaseState(
  state: CodexFileLinkBaseState,
): CodexFileLinkBaseState {
  return { ...state, remoteMessageIds: new Set(state.remoteMessageIds) };
}

/**
 * Codex names a message's file environment only when that environment is
 * remote, so its paths belong to another computer.
 */
export function isRemoteCodexFileEnvironment(value: unknown): boolean {
  return isRecord(value);
}

export function observeCodexFileLinkBase(
  state: CodexFileLinkBaseState,
  entry: CodexSessionEntry,
): void {
  if (entry.type === "session_meta") {
    // A fork repeats its parent's metadata after its own.
    state.sessionCwd ??= entry.payload.cwd;
  } else if (entry.type === "turn_context") {
    state.turnCwd = entry.payload.cwd ?? state.turnCwd;
  } else if (
    entry.type === "event_msg" &&
    entry.payload.type === "item_completed"
  ) {
    const item = entry.payload.item;
    if (
      isRecord(item) &&
      item.type === "AgentMessage" &&
      typeof item.id === "string" &&
      isRemoteCodexFileEnvironment(item.file_environment)
    ) {
      state.remoteMessageIds.add(item.id);
    }
  }
}

/** Record a link base only where it differs from the session's own directory. */
export function tagCodexFileLinkBase(
  message: Message,
  state: CodexFileLinkBaseState,
): void {
  if (message.type !== "assistant") return;
  if (message.uuid && state.remoteMessageIds.has(message.uuid)) {
    message.codexFileLinkBase = null;
  } else if (state.turnCwd && state.turnCwd !== state.sessionCwd) {
    message.codexFileLinkBase = state.turnCwd;
  }
}
