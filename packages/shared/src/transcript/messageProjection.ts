import {
  projectToolResultOnce,
  type TranscriptProjectionMemo,
} from "./projectionMemo.js";
import {
  isInjectedContinuationPrompt,
  isSyntheticNoResponseTurn,
} from "../claude-sdk-schema/guards.js";
import { isPostCompactReplayText } from "../postCompactReplay.js";
import { INSTRUCTION_RESTORATION_PREAMBLE } from "../instructionRestoration.js";
import type { ContentBlock, Message } from "./message.js";
import type {
  RenderItem,
  SystemItem,
  TextItem,
  ThinkingItem,
  ToolCallItem,
  ToolResultData,
} from "./items.js";
import {
  formatCommandTurn,
  isCompactionLocalCommandOutput,
  isLocalCommandCaveatOnly,
  parseCommandTurn,
  parseLocalCommandStdout,
} from "./commandTurn.js";
import { getMessageId } from "./message.js";
import {
  isTaskNotificationMessage,
  parseTaskNotification,
} from "./parseTaskNotification.js";
import { isClaudeTurnCompanion } from "./claudeTurnCompanion.js";
import { isClaudeNarrationBlock } from "./narration.js";
import { readProjectPathLinkTargets } from "./projectPathLinks.js";
import { parseShellToolOutput } from "./shellToolOutput.js";
import { stoppedToolResultText, structuredToolResult } from "./agentResults.js";
import { withoutEncryptedAgentText } from "./encryptedAgentText.js";
import { contentBlocksText } from "./slashCommandBodies.js";
import { trimmedOutputFacts } from "./trimFacts.js";
import type { TranscriptProjectionAugments } from "./types.js";

const AWAY_SUMMARY_HINT = "(disable recaps in /config)";

export interface MessageProjectionDiagnostics {
  onUnmatchedToolResult?: (details: {
    toolUseId: string;
    message: Message;
  }) => void;
  onAssistantMessage?: (details: {
    _isStreaming: boolean | undefined;
    id: string | undefined;
    msgId: string;
    uuid: string | undefined;
  }) => void;
}

export function stripAwaySummaryHintSuffix(content: string): string {
  const text = content.trimEnd();
  return text.endsWith(AWAY_SUMMARY_HINT)
    ? text.slice(0, -AWAY_SUMMARY_HINT.length).trimEnd()
    : content;
}

/** Everything one projection accumulates while visiting messages in order. */
interface MessageProjection {
  items: RenderItem[];
  /** tool_use_id → index in items */
  toolCallIndices: Map<string, number>;
  /** tool_use_id → index in items, while a result may still attach */
  pendingToolCalls: Map<string, number>;
  toolResults: { block: ContentBlock; message: Message }[];
  orphanedToolIds: ReadonlySet<string>;
  lastConfigAckSignature: string | null;
  augments: TranscriptProjectionAugments | undefined;
  diagnostics: MessageProjectionDiagnostics | undefined;
}

export function projectTranscriptMessages(
  messages: Message[],
  augments?: TranscriptProjectionAugments,
  diagnostics?: MessageProjectionDiagnostics,
  memo?: TranscriptProjectionMemo,
): RenderItem[] {
  const projection: MessageProjection = {
    items: [],
    toolCallIndices: new Map(),
    pendingToolCalls: new Map(),
    toolResults: [],
    orphanedToolIds: collectOrphanedToolIds(
      messages,
      augments?.activeToolApproval === true,
    ),
    lastConfigAckSignature: null,
    augments,
    diagnostics,
  };

  for (const msg of messages) {
    processMessage(msg, projection);
  }
  const { items, pendingToolCalls, toolResults } = projection;

  // Reconciliation can place a result before its call; retain result order
  // while pairing only after every call in the loaded window is registered.
  for (const { block, message } of toolResults) {
    attachToolResult(
      block,
      message,
      items,
      pendingToolCalls,
      diagnostics,
      memo,
    );
  }

  return items;
}

function collectOrphanedToolIds(
  messages: Message[],
  suppressCurrentTurnOrphans: boolean,
): Set<string> {
  const orphanedToolIds = new Set<string>();
  const suppressFromIndex = suppressCurrentTurnOrphans
    ? findLastUserPromptMessageIndex(messages)
    : messages.length;

  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (!msg?.orphanedToolUseIds) {
      continue;
    }

    if (suppressCurrentTurnOrphans && index >= suppressFromIndex) {
      continue;
    }

    for (const id of msg.orphanedToolUseIds) {
      orphanedToolIds.add(id);
    }
  }

  return orphanedToolIds;
}

function findLastUserPromptMessageIndex(messages: Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const msg = messages[index];
    if (msg && isUserPromptMessage(msg)) {
      return index;
    }
  }
  return 0;
}

const INTERNAL_REASONING_PLACEHOLDER = "Reasoning [internal]";

/**
 * The fields the user-turn predicates read. Server-normalized messages and
 * client transcript messages both satisfy it, though their `Message` types
 * differ in how narrowly they spell `role`.
 */
export interface UserTurnCandidate {
  type?: string;
  role?: string;
  content?: unknown;
  message?: { role?: unknown; content?: unknown };
  isCompactSummary?: unknown;
  isMeta?: unknown;
  turnCompanion?: unknown;
  isSynthetic?: unknown;
  isSubagent?: unknown;
  toolUseResult?: unknown;
}

function getPreprocessMessageContent(
  msg: UserTurnCandidate,
): string | ContentBlock[] | undefined {
  return (msg.message?.content ?? msg.content) as
    | string
    | ContentBlock[]
    | undefined;
}

/** Claude's durable compact-summary body opener (JSONL + live stream). */
const CLAUDE_COMPACT_SUMMARY_PREAMBLE =
  "This session is being continued from a previous conversation that ran out of context";

/**
 * Compact-summary rows are user-role in the provider log but must never paint
 * as a user bubble. Prefer the explicit flag; fall back to Claude's stable
 * preamble (and transcript-only marker) when live SDK stream omits the flag.
 */
function isPostCompactReplayMessage(msg: Message): boolean {
  const content = getPreprocessMessageContent(msg);
  if (content === undefined) {
    return false;
  }
  const text =
    typeof content === "string" ? content : contentBlocksText(content);
  if (
    !isPostCompactReplayText(text) &&
    !text.trimStart().startsWith(INSTRUCTION_RESTORATION_PREAMBLE)
  ) {
    return false;
  }
  const role =
    (msg.message as { role?: "user" | "assistant" } | undefined)?.role ??
    msg.role;
  return msg.type === "user" || role === "user";
}

export function isCompactSummaryMessage(msg: UserTurnCandidate): boolean {
  if (msg.isCompactSummary === true) {
    return true;
  }
  const content = getPreprocessMessageContent(msg);
  if (content === undefined) {
    return false;
  }
  const text =
    typeof content === "string" ? content : contentBlocksText(content);
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(CLAUDE_COMPACT_SUMMARY_PREAMBLE)) {
    return false;
  }
  // Preamble alone is extremely distinctive; still require a user-role row.
  const role = msg.message?.role ?? msg.role;
  return msg.type === "user" || role === "user";
}

function isCompactCommand(command: string): boolean {
  const normalized = command.trim().replace(/^\/+/, "").toLowerCase();
  return normalized === "compact" || normalized === "compress";
}

function systemLocalCommandContent(content: unknown): string | null {
  if (typeof content !== "string") {
    return null;
  }

  if (isLocalCommandCaveatOnly(content)) {
    return null;
  }

  const commandTurn = parseCommandTurn(content);
  if (commandTurn) {
    return isCompactCommand(commandTurn.command)
      ? null
      : formatCommandTurn(commandTurn);
  }

  const localCommandStdout = parseLocalCommandStdout(content);
  if (localCommandStdout !== null) {
    if (!localCommandStdout) {
      return null;
    }
    return isCompactionLocalCommandOutput(localCommandStdout)
      ? null
      : localCommandStdout;
  }

  const trimmedContent = content.trim();
  return trimmedContent ? trimmedContent : null;
}

function systemLocalCommandDetails(msg: Message): string[] | undefined {
  const details = (msg as { details?: unknown }).details;
  if (!Array.isArray(details)) {
    return undefined;
  }
  const text = details.filter(
    (detail): detail is string => typeof detail === "string" && !!detail.trim(),
  );
  return text.length > 0 ? text : undefined;
}

/** Claude Code's exit notice that writes failed (ENOSPC/EDQUOT). `lost` and
 * `error_code` are open sets upstream, so unknown values are named as-is. */
function sessionWritesLostContent(msg: Message): string {
  const { error_code: code, lost } = msg as {
    error_code?: unknown;
    lost?: unknown;
  };
  const reason =
    code === "ENOSPC"
      ? "the disk was full"
      : code === "EDQUOT"
        ? "the disk quota was used up"
        : typeof code === "string"
          ? code
          : "a write error";
  const parts = (Array.isArray(lost) ? lost : []).map((item) =>
    item === "transcript"
      ? "Part of the session transcript was not saved, so resuming may miss part of the conversation."
      : item === "global_config"
        ? "Settings changes to ~/.claude.json were not saved."
        : `${String(item)} was not saved.`,
  );
  return [
    `Claude Code could not write to disk: ${reason}.`,
    ...(parts.length > 0 ? parts : ["Session data was not saved."]),
  ].join(" ");
}

function compactMetadataDetail(msg: Message): string | null {
  const metadata = (msg as { compactMetadata?: unknown }).compactMetadata;
  if (!isRecord(metadata)) {
    return null;
  }
  return `compactMetadata:\n${JSON.stringify(metadata, null, 2)}`;
}

/**
 * Human-readable compact body first, then raw provider metadata — so expand
 * shows the compression summary before machine JSON.
 *
 * Deliberately excludes `msg.content`: the chip's own label already renders it
 * verbatim, so repeating it here made the expanded body restate its own
 * heading. When neither a retained summary nor metadata exists the chip stays
 * expandable and the renderer supplies its empty-detail line instead.
 */
function compactBoundaryDetails(msg: Message): Array<string | ContentBlock[]> {
  const details: Array<string | ContentBlock[]> = [];
  const summaryText = (msg as { compactSummaryText?: unknown })
    .compactSummaryText;
  if (typeof summaryText === "string" && summaryText.trim()) {
    details.push(
      typeof msg._html === "string"
        ? [{ type: "text", text: summaryText.trim(), _html: msg._html }]
        : summaryText.trim(),
    );
  }
  const metadata = compactMetadataDetail(msg);
  if (metadata) {
    details.push(metadata);
  }
  return details;
}

function compactSummaryDetails(
  content: string | ContentBlock[] | undefined,
): Array<string | ContentBlock[]> {
  return content === undefined ? [] : [content];
}

function isSlashCommandSkillBodyMessage(msg: UserTurnCandidate): boolean {
  const content = getPreprocessMessageContent(msg);
  return (
    msg.isMeta === true &&
    content !== undefined &&
    contentBlocksText(content)
      .trimStart()
      .startsWith("Base directory for this skill:")
  );
}

export function isUserPromptMessage(msg: Message): boolean {
  const content = getPreprocessMessageContent(msg);
  const role =
    (msg.message as { role?: "user" | "assistant" } | undefined)?.role ??
    msg.role;
  const isUserMessage = msg.type === "user" || role === "user";
  if (!isUserMessage) {
    return false;
  }
  // Task notifications arrive as user-role entries but are SDK-injected, not
  // user-authored — they must not anchor the "last user prompt" affordances.
  if (isTaskNotificationMessage(msg) || isClaudeTurnCompanion(msg)) {
    return false;
  }
  if (isCompactSummaryMessage(msg)) {
    return false;
  }
  if (isPostCompactReplayMessage(msg)) {
    return false;
  }
  if (isSlashCommandSkillBodyMessage(msg)) {
    return false;
  }
  if (Array.isArray(content)) {
    return !content.every((block) => block.type === "tool_result");
  }
  if (typeof content !== "string") {
    return false;
  }
  if (msg.isMeta === true && isLocalCommandCaveatOnly(content)) {
    return false;
  }
  if (parseLocalCommandStdout(content) !== null) {
    return false;
  }
  return !parseCommandTurn(content);
}

/**
 * Real user turn: a turn the user authored. It is the unit the
 * session-rewind turn index `N` counts (topics/session-rewind.md
 * § Vocabulary) and the request a fork-from-turn boundary starts at. Server
 * normalization stamps `turnIndex` with it, the fork and rewind routes find
 * boundaries with it, and the client numbers live stream rows with it, so
 * none of them can disagree about which rows are turns. Compact summaries,
 * post-compact replay text, skill bodies, turn companions, tool results, and
 * synthetic or subagent rows are not turns.
 */
export function isRealUserTurn(msg: UserTurnCandidate): boolean {
  const role = msg.message?.role ?? msg.role ?? msg.type;
  if (role !== "user") return false;
  if (msg.isSynthetic === true || msg.isSubagent === true) return false;
  if (msg.toolUseResult !== undefined) return false;
  if (isCompactSummaryMessage(msg)) return false;
  if (isSlashCommandSkillBodyMessage(msg)) return false;
  if (isClaudeTurnCompanion(msg)) return false;
  const content = getPreprocessMessageContent(msg);
  if (content === undefined) return true;
  if (
    Array.isArray(content) &&
    content.some(
      (block) => block.type === "tool_result" || block.type === "tool_use",
    )
  ) {
    return false;
  }
  const text =
    typeof content === "string" ? content : contentBlocksText(content);
  return (
    !isPostCompactReplayText(text) &&
    !text.trimStart().startsWith(INSTRUCTION_RESTORATION_PREAMBLE)
  );
}

function isDisplayableThinking(
  thinking: string | undefined,
): thinking is string {
  const trimmed = thinking?.trim();
  return !!trimmed && trimmed !== INTERNAL_REASONING_PLACEHOLDER;
}

function findLastNonEmptyTextBlockIndex(content: ContentBlock[]): number {
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (block?.type === "text" && block.text?.trim()) {
      return i;
    }
  }
  return -1;
}

function isDroppedTranscriptMessage(msg: Message): boolean {
  return (
    isInjectedContinuationPrompt(msg) ||
    isClaudeTurnCompanion(msg) ||
    isPostCompactReplayMessage(msg)
  );
}

function processMessage(msg: Message, projection: MessageProjection): void {
  const { items } = projection;
  const msgId = getMessageId(msg);

  // Claude Code restarts a session whose process is gone by injecting a
  // "Continue from where you left off." meta prompt and answering it with a
  // zero-token placeholder. Neither is a real turn, so rendering them as a user
  // bubble followed by an assistant reply invents an exchange that never
  // happened. Drop the injected prompt, turn-companion reminder rows, and
  // post-compact replay echoes; show the placeholder as the one system notice
  // that says what actually occurred.
  if (isDroppedTranscriptMessage(msg)) {
    return;
  }
  if (isSyntheticNoResponseTurn(msg)) {
    items.push({
      type: "system",
      id: msgId,
      subtype: "no_model_turn",
      content: "Session continued without running a turn",
      sourceMessages: [msg],
      isSubagent: msg.isSubagent,
    });
    return;
  }

  if (msg.type === "error") {
    items.push(projectErrorMessage(msg, msgId));
    return;
  }

  if (msg.type === "system") {
    const systemItem = projectSystemMessage(msg, msgId, projection);
    if (systemItem) {
      items.push(systemItem);
    }
    return;
  }

  // Debug logging for streaming transition issues
  if (msg.type === "assistant") {
    projection.diagnostics?.onAssistantMessage?.({
      msgId,
      uuid: msg.uuid,
      id: msg.id,
      _isStreaming: msg._isStreaming,
    });
  }

  // Get content from nested message object (SDK structure) first, fall back to top-level
  // Phase 4c: prefer message.content over top-level content
  const content =
    (msg.message as { content?: string | ContentBlock[] } | undefined)
      ?.content ?? msg.content;

  // Use type for discrimination (SDK field), fall back to role for legacy data
  // Phase 4c: prefer type over role, but maintain backward compatibility
  const role =
    (msg.message as { role?: "user" | "assistant" } | undefined)?.role ??
    msg.role;
  const isUserMessage = msg.type === "user" || role === "user";

  if (typeof content === "string") {
    const item = isUserMessage
      ? projectUserText(msg, msgId, content)
      : projectAssistantText(msg, msgId, content, projection.augments);
    if (item) {
      items.push(item);
    }
    return;
  }

  // Not an array - shouldn't happen but handle gracefully
  if (!Array.isArray(content)) {
    return;
  }

  if (isUserMessage) {
    projectUserBlocks(msg, msgId, content, projection);
  } else {
    projectAssistantBlocks(msg, msgId, content, projection);
  }
}

/** Provider/runtime error entries are visible system messages. */
function projectErrorMessage(msg: Message, msgId: string): SystemItem {
  const errorText =
    (typeof msg.error === "string" && msg.error) ||
    (typeof msg.content === "string" && msg.content) ||
    "Agent error";
  return {
    type: "system",
    id: msgId || `error-${msg.timestamp ?? Date.now()}`,
    subtype: msg.codexWillRetry === true ? "warning" : "error",
    content: errorText,
    sourceMessages: [msg],
  };
}

/** The visible row for a system entry, or null for an internal one. */
function projectSystemMessage(
  msg: Message,
  msgId: string,
  projection: MessageProjection,
): SystemItem | null {
  const subtype = (msg as { subtype?: string }).subtype ?? "unknown";
  switch (subtype) {
    case "informational":
      return projectInformationalEntry(msg, msgId);
    case "session_writes_lost":
      return {
        type: "system",
        id: msgId,
        subtype: "warning",
        content: sessionWritesLostContent(msg),
        sourceMessages: [msg],
        isSubagent: msg.isSubagent,
      };
    case "local_command":
      return projectLocalCommandEntry(msg, msgId);
    case "rewound_group":
      // Header of a same-session rewound group (topics/session-rewind.md). The
      // group details ride on the source message; the header carries no text.
      return {
        type: "system",
        id: msgId,
        subtype,
        content: typeof msg.content === "string" ? msg.content : "",
        sourceMessages: [msg],
      };
    case "tool_output":
      return projectToolOutputEntry(msg, msgId);
    default:
      return projectSystemNotice(msg, msgId, subtype, projection);
  }
}

function projectInformationalEntry(
  msg: Message,
  msgId: string,
): SystemItem | null {
  if (typeof msg.content !== "string" || !msg.content.trim()) {
    return null;
  }
  return {
    type: "system",
    id: msgId,
    subtype: msg.level === "warning" ? "warning" : "informational",
    content: msg.content,
    details: systemLocalCommandDetails(msg),
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

function projectLocalCommandEntry(
  msg: Message,
  msgId: string,
): SystemItem | null {
  const content = systemLocalCommandContent(msg.content);
  if (content === null) {
    return null;
  }
  return {
    type: "system",
    id: msgId,
    subtype: "local_command",
    content,
    details: systemLocalCommandDetails(msg),
    ...((msg as { detailsOpen?: unknown }).detailsOpen === true
      ? { detailsOpen: true }
      : {}),
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

function projectToolOutputEntry(msg: Message, msgId: string): SystemItem {
  const toolName =
    typeof msg.codexToolName === "string" ? msg.codexToolName : "";
  const namespace =
    typeof msg.codexToolNamespace === "string" ? msg.codexToolNamespace : "";
  const output = typeof msg.content === "string" ? msg.content : "";
  return {
    type: "system",
    id: msgId,
    subtype: "tool_output",
    content: [namespace, toolName].filter(Boolean).join("."),
    details: output ? [output] : [],
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

/** Subtypes shown as a one-line notice, with the text for an entry that has
 * none of its own. */
const SYSTEM_NOTICE_FALLBACKS: ReadonlyMap<string, string> = new Map([
  ["compact_boundary", "Context compacted"],
  ["turn_aborted", "Turn aborted"],
  ["content_filter_block", ""],
  ["config_ack", "Configuration updated"],
  ["away_summary", "Recap unavailable"],
  ["subagent_activity", "Subagent updated"],
  ["model_refusal_fallback", "Retried on a fallback model after a refusal"],
]);

function projectSystemNotice(
  msg: Message,
  msgId: string,
  subtype: string,
  projection: MessageProjection,
): SystemItem | null {
  const fallback = SYSTEM_NOTICE_FALLBACKS.get(subtype);
  // Status messages (compacting indicator) are transient - handled separately via isCompacting state
  // Skip other system entries (init, status, etc.) - they're internal
  if (fallback === undefined) {
    return null;
  }
  const content = typeof msg.content === "string" ? msg.content : fallback;
  const notice: SystemItem = {
    type: "system",
    id: msgId,
    subtype,
    content:
      subtype === "away_summary"
        ? stripAwaySummaryHintSuffix(content)
        : content,
    sourceMessages: [msg],
  };
  if (subtype === "compact_boundary") {
    notice.details = compactBoundaryDetails(msg);
  } else if (subtype === "config_ack") {
    notice.configChanged = recordConfigAck(msg, projection);
  }
  return notice;
}

/** Remember this ack's configuration; true when a mismatched ack names a
 * configuration the previous one did not. */
function recordConfigAck(msg: Message, projection: MessageProjection): boolean {
  const signature = getConfigAckSignature(msg);
  if (signature === null) {
    return false;
  }
  const changed =
    msg.configMismatch === true &&
    signature !== projection.lastConfigAckSignature;
  projection.lastConfigAckSignature = signature;
  return changed;
}

function compactSummaryItem(
  msg: Message,
  msgId: string,
  content: string | ContentBlock[],
): SystemItem {
  return {
    type: "system",
    id: msgId,
    subtype: "compact_boundary",
    content: "Context compacted",
    details: compactSummaryDetails(content),
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

function localCommandItem(
  msg: Message,
  msgId: string,
  content: string,
): SystemItem {
  return {
    type: "system",
    id: msgId,
    subtype: "local_command",
    content,
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

/** User-role string content: a prompt, or one of the entries providers write
 * in the user role. Null when the entry has nothing to show. */
function projectUserText(
  msg: Message,
  msgId: string,
  content: string,
): RenderItem | null {
  if (isCompactSummaryMessage(msg)) {
    return compactSummaryItem(msg, msgId, content);
  }
  if (msg.isMeta === true && isLocalCommandCaveatOnly(content)) {
    return null;
  }
  const commandTurn = parseCommandTurn(content);
  if (commandTurn) {
    return isCompactCommand(commandTurn.command)
      ? null
      : localCommandItem(msg, msgId, formatCommandTurn(commandTurn));
  }
  const localCommandStdout = parseLocalCommandStdout(content);
  if (localCommandStdout !== null) {
    return !localCommandStdout ||
      isCompactionLocalCommandOutput(localCommandStdout)
      ? null
      : localCommandItem(msg, msgId, localCommandStdout);
  }
  // SDK-injected task notifications render as a system/event chip, not a
  // user bubble. Gated on origin.kind (non-heuristic), then the XML body is
  // parsed for the chip's structured fields.
  if (isTaskNotificationMessage(msg)) {
    return {
      type: "task_notification",
      id: msgId,
      raw: content,
      sourceMessages: [msg],
      isSubagent: msg.isSubagent,
      ...parseTaskNotification(content),
    };
  }
  return {
    type: "user_prompt",
    id: msgId,
    content,
    projectPathLinks: readProjectPathLinkTargets(msg._projectPathLinks),
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

function projectAssistantText(
  msg: Message,
  msgId: string,
  content: string,
  augments: TranscriptProjectionAugments | undefined,
): TextItem | null {
  if (!content.trim()) {
    return null;
  }
  return {
    type: "text",
    id: msgId,
    text: content,
    sourceBlockIndex: 0,
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
    augmentHtml: augmentHtmlFor(msg, msgId, augments),
    ...askProseAugment(msg),
  };
}

function askProseAugment(source: Message | ContentBlock) {
  return "_askProseHtml" in source && typeof source._askProseHtml === "string"
    ? { askProseHtml: source._askProseHtml }
    : {};
}

/** Prefer inline _html from the server, fall back to markdownAugments (SSE path). */
function augmentHtmlFor(
  source: Message | ContentBlock,
  msgId: string,
  augments: TranscriptProjectionAugments | undefined,
): string | undefined {
  return (
    (source as { _html?: string })._html ?? augments?.markdown?.[msgId]?.html
  );
}

function projectUserBlocks(
  msg: Message,
  msgId: string,
  content: ContentBlock[],
  projection: MessageProjection,
): void {
  if (content.every((block) => block.type === "tool_result")) {
    // Keep result order independent of where calls appear in the window.
    for (const block of content) {
      if (block.tool_use_id) {
        projection.toolResults.push({ block, message: msg });
      }
    }
    return;
  }
  projection.items.push(
    isCompactSummaryMessage(msg)
      ? compactSummaryItem(msg, msgId, content)
      : {
          type: "user_prompt",
          id: msgId,
          content,
          sourceMessages: [msg],
          isSubagent: msg.isSubagent,
        },
  );
}

/** Where one assistant message's text is still growing or was cut off. */
interface AssistantTextEnds {
  /** The block that carries the streaming cursor, or -1. */
  streaming: number;
  /** The block that stops mid-sentence, or -1. */
  aborted: number;
}

function assistantTextEnds(
  msg: Message,
  content: ContentBlock[],
): AssistantTextEnds {
  return {
    streaming: msg._isStreaming ? findLastNonEmptyTextBlockIndex(content) : -1,
    // Claude aborts the in-flight request to take a `priority: "now"` steer and
    // persists the text streamed so far, so that record stops mid-sentence. The
    // same index marks where the cut happened.
    aborted:
      msg.isAbortedMidStream === true && !msg._isStreaming
        ? findLastNonEmptyTextBlockIndex(content)
        : -1,
  };
}

function projectAssistantBlocks(
  msg: Message,
  msgId: string,
  content: ContentBlock[],
  projection: MessageProjection,
): void {
  const { items, augments } = projection;
  const textEnds = assistantTextEnds(msg, content);

  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block) continue;

    let item: RenderItem | null = null;
    if (block.type === "text") {
      item = projectTextBlock(msg, msgId, block, i, textEnds, augments);
    } else if (block.type === "thinking") {
      item = projectThinkingBlock(msg, msgId, block, i, textEnds, augments);
    } else if (block.type === "tool_use") {
      registerToolUse(msg, block, projection);
    }
    if (item) {
      items.push(item);
    }
  }
}

function projectTextBlock(
  msg: Message,
  msgId: string,
  block: ContentBlock,
  index: number,
  textEnds: AssistantTextEnds,
  augments: TranscriptProjectionAugments | undefined,
): TextItem | null {
  if (!block.text?.trim()) {
    return null;
  }
  return {
    type: "text",
    id: `${msgId}-${index}`,
    text: block.text,
    sourceBlockIndex: index,
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
    // Only show streaming cursor on the last text block
    isStreaming: msg._isStreaming && index === textEnds.streaming,
    augmentHtml: augmentHtmlFor(block, msgId, augments),
    ...askProseAugment(block),
    ...(index === textEnds.aborted ? { abortedMidStream: true } : {}),
  };
}

/** Claude's progress narration arrives as thinking but reads as prose. */
function projectThinkingBlock(
  msg: Message,
  msgId: string,
  block: ContentBlock,
  index: number,
  textEnds: AssistantTextEnds,
  augments: TranscriptProjectionAugments | undefined,
): TextItem | ThinkingItem | null {
  const thinking = block.thinking;
  if (isClaudeNarrationBlock(msg, block, index)) {
    if (!thinking?.trim()) {
      return null;
    }
    return {
      type: "text",
      id: `${msgId}-${index}`,
      text: thinking,
      sourceBlockIndex: index,
      sourceMessages: [msg],
      isSubagent: msg.isSubagent,
      isStreaming: msg._isStreaming && index === textEnds.streaming,
      isProgressSummary: true,
      augmentHtml: augmentHtmlFor(block, msgId, augments),
    };
  }
  if (!isDisplayableThinking(thinking)) {
    return null;
  }
  return {
    type: "thinking",
    id: `${msgId}-${index}`,
    thinking,
    sourceBlockIndex: index,
    signature: undefined,
    status: msg._isStreaming ? "streaming" : "complete",
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  };
}

/** Add a tool call's row, or refresh the one an earlier snapshot added. */
function registerToolUse(
  msg: Message,
  block: ContentBlock,
  projection: MessageProjection,
): void {
  if (!block.id || !block.name) {
    return;
  }
  const { items, toolCallIndices, pendingToolCalls } = projection;

  // Stream reconnects/resume can replay the same tool_use id from a
  // different assistant message snapshot. Keep one render item per tool id.
  const existingIndex = toolCallIndices.get(block.id);
  if (existingIndex !== undefined) {
    const existingItem = items[existingIndex];
    if (existingItem?.type === "tool_call") {
      items[existingIndex] =
        existingItem.status === "complete" && !block._completedWithoutResult
          ? appendSourceMessage(existingItem, msg)
          : updateToolCallSnapshot(
              existingItem,
              msg,
              withoutEncryptedAgentText(block.name, block.input),
              block._displayActions,
              block._mcpApp,
              block._completedWithoutResult === true,
            );
    }
    return;
  }

  const itemIndex = items.length;
  toolCallIndices.set(block.id, itemIndex);
  pendingToolCalls.set(block.id, itemIndex);
  items.push({
    type: "tool_call",
    id: block.id,
    toolName: block.name,
    toolInput: withoutEncryptedAgentText(block.name, block.input),
    ...(block._displayActions ? { displayActions: block._displayActions } : {}),
    ...(block._mcpApp ? { mcpApp: block._mcpApp } : {}),
    toolResult: undefined,
    status: initialToolCallStatus(
      block,
      projection.orphanedToolIds.has(block.id),
    ),
    sourceMessages: [msg],
    isSubagent: msg.isSubagent,
  });
}

/**
 * An orphaned call is missing a result after the turn boundary. That is not
 * the same as an explicit interruption: Codex/YA may have missed the result
 * event even though a side effect, such as an edit, landed in the filesystem.
 */
function initialToolCallStatus(
  block: ContentBlock,
  isOrphaned: boolean,
): ToolCallItem["status"] {
  if (block._completedWithoutResult) {
    return "complete";
  }
  return isOrphaned ? "incomplete" : "pending";
}

function getConfigAckSignature(msg: Message): string | null {
  const configModel =
    typeof msg.configModel === "string" ? msg.configModel.trim() : "";
  const configThinking =
    typeof msg.configThinking === "string" ? msg.configThinking.trim() : "";
  if (configModel || configThinking) {
    return `${configModel}::${configThinking}`;
  }
  return typeof msg.content === "string" ? msg.content.trim() : null;
}

function appendSourceMessage(
  item: ToolCallItem,
  message: Message,
): ToolCallItem {
  const messageId = getMessageId(message);
  if (
    item.sourceMessages.some((source) => getMessageId(source) === messageId)
  ) {
    return item;
  }
  return {
    ...item,
    sourceMessages: [...item.sourceMessages, message],
  };
}

function updateToolCallSnapshot(
  item: ToolCallItem,
  message: Message,
  toolInput: unknown,
  displayActions: ToolCallItem["displayActions"],
  mcpApp: ToolCallItem["mcpApp"],
  completedWithoutResult: boolean,
): ToolCallItem {
  const withSource = appendSourceMessage(item, message);
  return {
    ...withSource,
    toolInput,
    displayActions,
    status: completedWithoutResult ? "complete" : item.status,
    ...(mcpApp ? { mcpApp } : {}),
  };
}

function attachToolResult(
  block: ContentBlock,
  resultMessage: Message,
  items: RenderItem[],
  pendingToolCalls: Map<string, number>,
  diagnostics?: MessageProjectionDiagnostics,
  memo?: TranscriptProjectionMemo,
): void {
  const toolUseId = block.tool_use_id;
  if (!toolUseId) return;

  const index = pendingToolCalls.get(toolUseId);
  if (index === undefined) {
    // Orphan result - shouldn't happen normally
    if (diagnostics?.onUnmatchedToolResult) {
      diagnostics.onUnmatchedToolResult({ toolUseId, message: resultMessage });
    } else {
      console.warn(`Tool result for unknown tool_use: ${toolUseId}`);
    }
    return;
  }

  const item = items[index];
  if (item?.type !== "tool_call") return;

  const {
    data: resultData,
    background: isBackgroundProcessResult,
    interrupted: isInterruptedProcessResult,
  } = projectToolResultOnce(memo, resultMessage, block, item.toolName, () => {
    // Attach result to existing tool call
    const structured = normalizeBashFailureResult(
      item,
      block,
      structuredToolResult(item.toolName, resultMessage, block),
    );
    const projectPathLinks = readProjectPathLinkTargets(
      block._projectPathLinks,
    );

    const stopped = stoppedToolResultText(block);

    const trimmedOutput = trimmedOutputFacts(resultMessage, block);
    const resultData: ToolResultData = {
      content:
        stopped ?? (typeof block.content === "string" ? block.content : ""),
      isError: block.is_error || false,
      structured,
      ...(trimmedOutput ? { trimmedOutput } : {}),
      ...(projectPathLinks ? { projectPathLinks } : {}),
      ...(resultMessage.toolResultMedia?.some(
        (media) => media.toolCallId === block.tool_use_id,
      )
        ? {
            media: resultMessage.toolResultMedia.filter(
              (media) => media.toolCallId === block.tool_use_id,
            ),
          }
        : {}),
    };
    const isBackgroundProcessResult = isBackgroundProcessToolResult(
      block,
      item.toolName,
    );
    const isInterruptedProcessResult =
      stopped !== undefined ||
      isInterruptedToolResult(block, resultData, item.toolName);

    return {
      data: resultData,
      background: isBackgroundProcessResult,
      interrupted: isInterruptedProcessResult,
    };
  });

  // A streaming result is the running call's output so far; the call stays
  // pending and its final result can still attach.
  const isLiveOutput = resultMessage._isStreaming === true;

  // Create a new ToolCallItem to ensure React sees the change
  let status: ToolCallItem["status"] = "complete";
  if (isLiveOutput) {
    status = "pending";
  } else if (isInterruptedProcessResult || item.status === "aborted") {
    status = "aborted";
  } else if (isBackgroundProcessResult) {
    status = item.status === "incomplete" ? "incomplete" : "pending";
  } else if (block.is_error) {
    status = "error";
  }
  const updatedItem: ToolCallItem = {
    type: "tool_call",
    id: item.id,
    toolName: item.toolName,
    toolInput: item.toolInput,
    ...(item.displayActions ? { displayActions: item.displayActions } : {}),
    ...(item.mcpApp ? { mcpApp: item.mcpApp } : {}),
    toolResult: resultData,
    status,
    sourceMessages: appendSourceMessage(item, resultMessage).sourceMessages,
    isSubagent: item.isSubagent,
  };

  items[index] = updatedItem;
  if (
    !isLiveOutput &&
    !isBackgroundProcessResult &&
    !isInterruptedProcessResult
  ) {
    pendingToolCalls.delete(toolUseId);
  }
}

function normalizeBashFailureResult(
  item: ToolCallItem,
  block: ContentBlock,
  structured: unknown,
): unknown {
  if (item.toolName !== "Bash" || block.is_error !== true) {
    return structured;
  }
  const resultText =
    typeof structured === "string"
      ? structured
      : typeof block.content === "string"
        ? block.content
        : "";
  const parsed = parseShellToolOutput(resultText, {
    bareExitCodeIsEnvelope: true,
  });
  if (!parsed.hasEnvelope || parsed.exitCode === undefined) {
    return structured;
  }
  return {
    stdout: parsed.output,
    stderr: "",
    interrupted: false,
    isImage: false,
    exitCode: parsed.exitCode,
  };
}

function isBackgroundProcessToolResult(
  block: ContentBlock,
  toolName: string,
): boolean {
  if (toolName !== "Bash") {
    return false;
  }
  const content = typeof block.content === "string" ? block.content : "";
  if (!content) {
    return false;
  }
  return (
    /(?:^|\n)[^\S\n]*(?:Process\s+running\s+with\s+session\s+ID|session(?:\s+id)?)\s*(?::\s*)?\d+\b/i.test(
      content,
    ) &&
    !/(?:^|\n)[^\S\n]*(?:Exit code:|Process exited with code)\s*-?\d+\b/i.test(
      content,
    )
  );
}

function isInterruptedToolResult(
  block: ContentBlock,
  result: ToolResultData,
  toolName: string,
): boolean {
  if (toolName !== "Bash") {
    return false;
  }
  if (
    result.structured &&
    typeof result.structured === "object" &&
    (result.structured as { interrupted?: unknown }).interrupted === true
  ) {
    return true;
  }
  const content = typeof block.content === "string" ? block.content : "";
  return /(?:^|\n)[^\S\n]*(?:aborted by user|interrupted by user)(?:\s|$)/i.test(
    content,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
