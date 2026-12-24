import { convertClaudeMessage } from "./claude-message-conversion.js";
import type {
  ClaudeSessionEntry,
  SessionRewindRecord,
  CodexSessionEntry,
  OpenCodeSessionEntry,
  OpenCodeStoredPart,
} from "@yep-anywhere/shared";
import {
  normalizeOpenCodeTool,
  normalizeOpenCodeToolResult,
} from "../sdk/providers/opencode-tools.js";
import type { ContentBlock, Message, Session } from "../supervisor/types.js";
import { collectVisibleClaudeEntries } from "./claude-messages.js";
import { convertCodexEntries } from "./codex-entry-normalization.js";
import { getCodexMessageSourceId } from "./codex-message-identity.js";
import { type VisibleMessageText, visibleMessageText } from "./message-text.js";
import { stampTurnIndexes } from "./turn-index.js";
import type { LoadedSession } from "./types.js";

// Complete reads cache by their parse-array identity.
const claudeMessageCache = new WeakMap<
  ClaudeSessionEntry[],
  {
    length: number;
    lastEntry: ClaudeSessionEntry | undefined;
    /** The rewind records the projection applied; a different set re-projects. */
    rewindKey: string;
    messages: Message[];
  }
>();

function rewindCacheKey(records: readonly SessionRewindRecord[]): string {
  return records.map((record) => record.id).join("\n");
}

/** Normalize a bounded provider acquisition using the existing presentation rules. */
export function normalizeConversationEntries(
  input:
    | { provider: "claude"; entries: ClaudeSessionEntry[] }
    | { provider: "codex"; entries: CodexSessionEntry[] },
  sessionId: string,
): Message[] {
  if (input.provider === "codex")
    return convertCodexEntries(input.entries, sessionId);
  const { entries, orphanedToolUses } = collectVisibleClaudeEntries(
    input.entries,
  );
  return entries.map((raw, index) =>
    convertClaudeMessage(raw, index, orphanedToolUses),
  );
}

/**
 * Normalize a UnifiedSession into the generic Session format expected by the frontend.
 */
export interface NormalizeSessionOptions {
  /** YA same-session rewinds; Claude rows they dropped render as groups. */
  rewindRecords?: readonly SessionRewindRecord[];
}

export function normalizeSession(
  loaded: LoadedSession,
  options: NormalizeSessionOptions = {},
): Session {
  const { summary, data } = loaded;
  if (loaded.projectedMessages)
    return { ...summary, messages: loaded.projectedMessages };

  switch (data.provider) {
    case "claude":
    case "claude-gateway":
    case "claude-ollama": {
      const rawMessages = data.session.messages;
      const lastEntry = rawMessages[rawMessages.length - 1];
      const rewindRecords = options.rewindRecords ?? [];
      // One projection per (transcript, rewind record set): a new rewind
      // changes the projection of an unchanged file, so the record ids are
      // part of the cache identity.
      const rewindKey = rewindCacheKey(rewindRecords);
      const cached = claudeMessageCache.get(rawMessages);
      if (
        cached &&
        cached.length === rawMessages.length &&
        cached.lastEntry === lastEntry &&
        cached.rewindKey === rewindKey
      ) {
        return {
          ...summary,
          messages: cached.messages,
        };
      }

      const { entries, orphanedToolUses } = collectVisibleClaudeEntries(
        rawMessages,
        rewindRecords.length > 0 ? { rewindRecords } : {},
      );
      const messages: Message[] = stampTurnIndexes(
        entries.map((raw, index) =>
          convertClaudeMessage(raw, index, orphanedToolUses),
        ),
      );

      claudeMessageCache.set(rawMessages, {
        length: rawMessages.length,
        lastEntry,
        rewindKey,
        messages,
      });
      return {
        ...summary,
        messages,
      };
    }
    case "codex":
    case "codex-oss":
      return {
        ...summary,
        messages: stampTurnIndexes(
          convertCodexEntries(data.session.entries, summary.id),
        ),
      };
    case "grok":
    case "copilot":
    case "antigravity":
    case "pi":
      return {
        ...summary,
        messages: stampTurnIndexes(data.session.messages as Message[]),
      };
    case "opencode":
      return {
        ...summary,
        messages: stampTurnIndexes(
          convertOpenCodeEntries(data.session.messages),
        ),
      };
  }
}

/**
 * Detach the selected response window from provider-reader and normalization
 * caches before route-specific augmentation mutates nested message blocks.
 */
export function detachSessionMessageProjection(messages: Message[]): Message[] {
  return structuredClone(messages);
}

// --- OpenCode Conversion Logic ---

function convertOpenCodeEntries(entries: OpenCodeSessionEntry[]): Message[] {
  const messages: Message[] = [];

  for (const entry of entries) {
    const { message, parts } = entry;
    const uuid = message.id;
    const timestamp = message.time?.created
      ? new Date(message.time.created).toISOString()
      : undefined;

    const content = convertOpenCodeParts(parts);
    const assistantContent =
      message.role === "assistant"
        ? content.filter((block) => block.type !== "tool_result")
        : content;

    messages.push({
      uuid,
      type: message.role,
      message: {
        role: message.role,
        content: assistantContent,
        model: message.modelID,
        usage: message.tokens
          ? {
              input_tokens: message.tokens.input,
              output_tokens: message.tokens.output,
              cache_read_input_tokens: message.tokens.cache?.read,
            }
          : undefined,
      },
      timestamp,
      // Include OpenCode-specific fields
      ...(message.parentID && { parentId: message.parentID }),
      ...(message.mode && { mode: message.mode }),
      ...(message.agent && { agent: message.agent }),
      ...(message.finish && { finish: message.finish }),
    });

    if (message.role !== "assistant") continue;
    for (const part of parts) {
      const result = convertOpenCodeToolResultPart(part);
      if (!result) continue;
      messages.push({
        uuid: `${uuid}:${part.callID}:result`,
        type: "user",
        message: {
          role: "user",
          content: [result.block],
        },
        timestamp,
        ...(result.toolUseResult !== undefined
          ? { toolUseResult: result.toolUseResult }
          : {}),
      });
    }
  }

  return messages;
}

export function convertOpenCodeParts(
  parts: OpenCodeStoredPart[],
): ContentBlock[] {
  const blocks: ContentBlock[] = [];

  for (const part of parts) {
    switch (part.type) {
      case "text":
        if (part.text) {
          blocks.push({
            type: "text",
            text: part.text,
          });
        }
        break;

      case "reasoning":
        // Durable thinking — the live path already maps reasoning to a thinking
        // block; without this, reloaded OpenCode history dropped all thought
        // text. Some reasoning parts carry empty text (timing-only); skip those.
        if (part.text) {
          blocks.push({
            type: "thinking",
            thinking: part.text,
          });
        }
        break;

      case "tool":
        if (part.tool && part.callID) {
          // Tool use block, with name/fields normalized to YA's rich renderers.
          const normalized = normalizeOpenCodeTool(
            part.tool,
            part.state?.input,
          );
          blocks.push({
            type: "tool_use",
            id: part.callID,
            name: normalized.name,
            input: normalized.input,
          });

          // Once the tool settles (completed OR error), add a result block.
          // Previously only "completed" was handled, so failed tools silently
          // dropped their error text on reload.
          const result = convertOpenCodeToolResultPart(part);
          if (result) blocks.push(result.block);
        }
        break;

      // Metadata / markers with no rich content of their own:
      // - step-start/step-finish: turn-step boundaries (token usage is carried
      //   at the message level in convertOpenCodeEntries).
      // - patch: a snapshot {hash, files} of a file change; the actual edit is
      //   already rendered by its edit/write tool block, so this is redundant.
      // - compaction: a context-compaction marker (opencode 1.16+).
      case "step-start":
      case "step-finish":
      case "patch":
      case "compaction":
        break;

      default:
        // Unknown part type - skip
        break;
    }
  }

  return blocks;
}

function convertOpenCodeToolResultPart(
  part: OpenCodeStoredPart,
): { block: ContentBlock; toolUseResult?: unknown } | undefined {
  if (part.type !== "tool" || !part.tool || !part.callID) return undefined;
  const status = part.state?.status;
  if (status !== "completed" && status !== "error") return undefined;
  const error = part.state?.error;
  const content =
    error ??
    (typeof part.state?.output === "string"
      ? part.state.output
      : JSON.stringify(part.state?.output ?? ""));
  return {
    block: {
      type: "tool_result",
      tool_use_id: part.callID,
      content,
      is_error: status === "error" || Boolean(error),
    },
    toolUseResult: normalizeOpenCodeToolResult(
      part.tool,
      part.state?.attachments,
    ),
  };
}

/** The issue index shares the transcript parser's visibility and identity rules. */
export function normalizeIssueEntries(
  provider: "claude" | "codex",
  entries: Array<ClaudeSessionEntry | CodexSessionEntry>,
): VisibleMessageText[] {
  const messages =
    provider === "claude"
      ? (entries as ClaudeSessionEntry[]).map((entry, index) =>
          convertClaudeMessage(entry, index, new Set()),
        )
      : convertCodexEntries(entries as CodexSessionEntry[], "issue-index");
  return messages.flatMap((message) => {
    const text = visibleMessageTextWithSourceId(message);
    return text ? [text] : [];
  });
}

/** The normalized message's visible text, carrying the source id the normalizer
 * attached, so a re-read can be matched against what a consumer already stored. */
export function visibleMessageTextWithSourceId(
  message: Message,
): VisibleMessageText | null {
  const text = visibleMessageText(message);
  return text ? { ...text, sourceId: getCodexMessageSourceId(message) } : null;
}
