import { convertClaudeMessage } from "./claude-message-conversion.js";
import type {
  ClaudeSessionEntry,
  SessionRewindRecord,
  CodexSessionEntry,
} from "@yep-anywhere/shared";
import type { Message, Session } from "../supervisor/types.js";
import { collectVisibleClaudeEntries } from "./claude-messages.js";
import { convertCodexEntries } from "./codex-entry-normalization.js";
import { getCodexMessageSourceId } from "./codex-message-identity.js";
import { type VisibleMessageText, visibleMessageText } from "./message-text.js";
import { toolQuestionTexts } from "./tool-question-text.js";
import { convertOpenCodeEntries } from "./opencode-entry-normalization.js";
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

/** The issue index shares the transcript parser's visibility and identity rules. */
export function normalizeIssueEntries(
  provider: "claude" | "codex",
  entries: Array<ClaudeSessionEntry | CodexSessionEntry>,
  codexUserEvents = false,
): VisibleMessageText[] {
  return normalizeIssueText(provider, entries, codexUserEvents).messages;
}

export function normalizeIssueText(
  provider: "claude" | "codex",
  entries: Array<ClaudeSessionEntry | CodexSessionEntry>,
  /** The Codex session had user-message events, also before these entries. */
  codexUserEvents = false,
  withQuestions = false,
): { messages: VisibleMessageText[]; questions: VisibleMessageText[] } {
  const normalized =
    provider === "claude"
      ? (entries as ClaudeSessionEntry[]).map((entry, index) =>
          convertClaudeMessage(entry, index, new Set()),
        )
      : convertCodexEntries(
          entries as CodexSessionEntry[],
          "issue-index",
          codexUserEvents,
        );
  const messages: VisibleMessageText[] = [];
  const questions: VisibleMessageText[] = [];
  for (const message of normalized) {
    const text = visibleMessageTextWithSourceId(message);
    if (text) messages.push(text);
    if (withQuestions) questions.push(...toolQuestionTexts(message));
  }
  return { messages, questions };
}

/** The normalized message's visible text, carrying the source id the normalizer
 * attached, so a re-read can be matched against what a consumer already stored. */
export function visibleMessageTextWithSourceId(
  message: Message,
): VisibleMessageText | null {
  const text = visibleMessageText(message);
  return text ? { ...text, sourceId: getCodexMessageSourceId(message) } : null;
}
