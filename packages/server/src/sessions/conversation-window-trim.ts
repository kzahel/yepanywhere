import {
  findProjectPathTokens,
  splitTrailingCitedPosition,
} from "@yep-anywhere/shared";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import {
  type CitationRenderOptions,
  citationOptionsForMessages,
} from "../augments/citation-sources.js";
import {
  getShellCommand,
  getUserPromptText,
  isShellToolName,
} from "../augments/finalized-message-augmenter.js";
import { getMessageContent } from "../augments/message-utils.js";
import {
  type ProjectPathLinkOptions,
  resolveProjectPathTextLinks,
} from "../augments/project-path-links.js";
import {
  TOOL_RESULT_MEDIA_CANDIDATES,
  type ToolResultMediaCandidateCarrier,
} from "../media/inlineImageData.js";
import type { Message } from "../supervisor/types.js";

type MessageRecord = Record<string, unknown>;

/** Stands in for a trimmed block so the blocks after it keep their index. */
const HIDDEN_BLOCK: unknown = Object.freeze({ type: "trimmed" });

/** The absolute paths `resolveProjectPathTextLinks` checks for one text. */
const SEEDS_PER_LOOKUP = 64;

/** Paths in one hidden body whose bare filename later prose uses. */
interface FilenameSeeds {
  messageIndex: number;
  blockIndex: number;
  tokens: string[];
}

/**
 * A reader's live stream can bring its own copy of a recent call, which some
 * providers give another ID. The two pair most surely when both are complete,
 * so what a stream normally still delivers is not trimmed: it replays up to
 * 30 s of output (`PROCESS_REPLAY_RETENTION_MS`), and the client pairs starts
 * up to 10 s apart. The rest covers a window read well after its stream was
 * opened. The client can also pair a trimmed Codex call, so correctness does
 * not depend on how long that read took.
 */
export const LIVE_EDGE_MS = 120_000;

export interface TrimmedConversationWindow {
  messages: Message[];
  /** Citation facts of the complete window, for the prose that stays. */
  citations: CitationRenderOptions;
  /** Content-block positions that lost their body, by window position. */
  hiddenBlocks: ReadonlyMap<number, ReadonlySet<number>>;
  filenameSeeds: readonly FilenameSeeds[];
}

function blocksOf(message: Message): readonly unknown[] {
  return getMessageContent(message as MessageRecord) ?? [];
}

function asRecord(value: unknown): MessageRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MessageRecord)
    : undefined;
}

function visibleProse(message: Message): string {
  const prompt = getUserPromptText(message as MessageRecord);
  if (prompt !== null) return prompt;
  if (message.type !== "assistant") return "";
  const content = message.message?.content ?? message.content;
  if (typeof content === "string") return content;
  return blocksOf(message)
    .map((block) => {
      const text = asRecord(block);
      return text?.type === "text" && typeof text.text === "string"
        ? text.text
        : "";
    })
    .join("\n");
}

/** The text of a hidden block that a complete response annotates with links. */
function linkedText(block: unknown): string {
  const record = asRecord(block);
  if (record?.type === "tool_use" && isShellToolName(record.name))
    return getShellCommand(record.input) ?? "";
  return record?.type === "tool_result" && typeof record.content === "string"
    ? record.content
    : "";
}

function hasSeparator(token: string): boolean {
  return token.includes("/") || token.includes("\\");
}

function basename(token: string): string {
  const path = splitTrailingCitedPosition(token)?.path ?? token;
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

/** The last segment of anything written with a path separator. */
const LAST_PATH_SEGMENT =
  /[\\/]([^\s"'`<>&,:;()[\]{}=|\\/]+)(?![^\s"'`<>&,:;()[\]{}=|])/g;

/**
 * Paths in a hidden body that end in one of `names`. Bodies can be megabytes,
 * so only lines holding such a name are split into the tokens linking uses.
 */
function pathsNaming(text: string, names: ReadonlySet<string>): string[] {
  const tokens = new Set<string>();
  let lineEnd = -1;
  for (const match of text.matchAll(LAST_PATH_SEGMENT)) {
    if (match.index < lineEnd) continue;
    const segment = match[1] as string;
    if (!names.has(segment) && !names.has(segment.replace(/[.!?]+$/, "")))
      continue;
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    lineEnd = text.indexOf("\n", match.index);
    if (lineEnd < 0) lineEnd = text.length;
    for (const token of findProjectPathTokens(text.slice(lineStart, lineEnd)))
      if (hasSeparator(token.text) && names.has(basename(token.text)))
        tokens.add(token.text);
  }
  return [...tokens];
}

/**
 * A reader's client can link a bare filename in prose to the path an earlier
 * command or result named in full. Those links come from annotations on bodies
 * that are now hidden, so keep the ones a later bare filename asks for.
 */
function collectFilenameSeeds(
  window: readonly Message[],
  hiddenBlocks: TrimmedConversationWindow["hiddenBlocks"],
): FilenameSeeds[] {
  const seeds: FilenameSeeds[] = [];
  const laterNames = new Set<string>();
  for (let index = window.length - 1; index >= 0; index -= 1) {
    const message = window[index] as Message;
    const hidden = hiddenBlocks.get(index);
    if (hidden && laterNames.size > 0) {
      const blocks = blocksOf(message);
      for (const blockIndex of hidden) {
        const tokens = pathsNaming(linkedText(blocks[blockIndex]), laterNames);
        if (tokens.length > 0)
          seeds.push({ messageIndex: index, blockIndex, tokens });
      }
    }
    for (const { text } of findProjectPathTokens(visibleProse(message)))
      if (!hasSeparator(text)) laterNames.add(text);
  }
  return seeds;
}

/**
 * Leave out what Conversation View hides from a selected window, after reading
 * what the visible prose needs from it. Neither the window nor its messages
 * are changed, so both may belong to a provider reader's cache.
 */
export function trimConversationWindow(
  window: readonly Message[],
  /** Collected from the window as its complete response would render it. */
  collectedCitations?: CitationRenderOptions,
): TrimmedConversationWindow {
  const citations = citationOptionsForMessages(window, collectedCitations);
  const trimmed = trimConversationBodies(window, {
    keepNewestMs: LIVE_EDGE_MS,
    hasPendingMedia: (message) =>
      !!(message as ToolResultMediaCandidateCarrier)[
        TOOL_RESULT_MEDIA_CANDIDATES
      ]?.length,
  }).messages;
  const hiddenBlocks = new Map<number, ReadonlySet<number>>();
  const messages = window.map((message, index) => {
    const next = trimmed[index];
    if (!next || next === message) return message;
    const before = blocksOf(message);
    hiddenBlocks.set(
      index,
      new Set(
        blocksOf(next).flatMap((block, blockIndex) =>
          block === before[blockIndex] ? [] : [blockIndex],
        ),
      ),
    );
    return next;
  });
  return {
    messages,
    citations,
    hiddenBlocks,
    filenameSeeds:
      hiddenBlocks.size > 0 ? collectFilenameSeeds(window, hiddenBlocks) : [],
  };
}

/**
 * The same messages as augmentation should see them: a message's remaining
 * blocks are shared, and each trimmed block is replaced so that no diff,
 * highlighting or path lookup runs for a body the reader does not have.
 */
export function withoutHiddenBlocks(
  messages: readonly Message[],
  hiddenBlocks: TrimmedConversationWindow["hiddenBlocks"],
): Message[] {
  return messages.map((message, index) => {
    const hidden = hiddenBlocks.get(index);
    if (!hidden) return message;
    const blocks = blocksOf(message);
    const content = blocks.map((block, blockIndex) =>
      hidden.has(blockIndex) ? HIDDEN_BLOCK : block,
    );
    const view: MessageRecord = { ...message, content };
    if (message.message) view.message = { ...message.message, content };
    // The structured result belongs to the message's results, so it goes once
    // none of them is left.
    if (!content.some((block) => asRecord(block)?.type === "tool_result")) {
      delete view.toolUseResult;
      delete view.tool_use_result;
    }
    return view as Message;
  });
}

/** Copy the user-prompt links augmentation wrote on the view to its message. */
export function keepPromptLinks(
  messages: readonly Message[],
  views: readonly Message[],
): void {
  messages.forEach((message, index) => {
    const view = views[index];
    if (view && view !== message && view._projectPathLinks)
      message._projectPathLinks = view._projectPathLinks;
  });
}

/** Annotate hidden bodies with only the paths later bare filenames need. */
export async function attachFilenameSeeds(
  messages: readonly Message[],
  seeds: readonly FilenameSeeds[],
  options: ProjectPathLinkOptions,
): Promise<void> {
  if (seeds.length === 0) return;
  const distinct = [...new Set(seeds.flatMap((seed) => seed.tokens))];
  const chunks: string[] = [];
  for (let at = 0; at < distinct.length; at += SEEDS_PER_LOOKUP)
    chunks.push(distinct.slice(at, at + SEEDS_PER_LOOKUP).join("\n"));
  const resolved = await Promise.all(
    chunks.map((text) => resolveProjectPathTextLinks(text, options)),
  );
  const links = new Map(resolved.flat().map((link) => [link.text, link]));
  for (const { messageIndex, blockIndex, tokens } of seeds) {
    const found = tokens.flatMap((token) => links.get(token) ?? []);
    if (found.length === 0) continue;
    const block = asRecord(blocksOf(messages[messageIndex]!)[blockIndex]);
    const target = block?.type === "tool_use" ? asRecord(block.input) : block;
    if (target) target._projectPathLinks = found;
  }
}
