/**
 * `[YA-DONE]` blocks: how an agent signals formal task or milestone completion
 * in its reply text so Yep Anywhere can wake a Project Boss promptly without
 * polling or bidirectional worker-to-boss chatter.
 *
 *   [YA-DONE scope=all]
 *   Summary: Migrated schema and verified offline tests.
 *   [/YA-DONE]
 *
 * The end of the message also closes a block that starts a paragraph, and the
 * summary may be missing, so a last paragraph of `[YA-DONE scope=all]` counts.
 * The marker must be on a line of its own. Code fences, inline code and quotes are talk about the format,
 * not completion signals.
 */
export type YaDoneScope = "all" | "step";

export interface YaDoneBlock {
  scope: YaDoneScope;
  /** Empty when the agent gave none. */
  summary: string;
}

export interface SessionDonePreview {
  scope: YaDoneScope;
  summary: string;
  messageId: string;
  age: number;
  doneAt?: string;
}

/** What every block starts with, for a cheap test before parsing. */
export const YA_DONE_MARKER = "[YA-DONE";

const MAX_DONE_SUMMARY = 300;
const OPEN = /^ {0,3}\[YA-DONE[ \t]+scope=(all|step)[ \t]*\][ \t]*$/;
const CLOSE = /^ {0,3}\[\/YA-DONE\][ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The one-line summary inside a block, or undefined when it holds other text. */
function parseBody(
  lines: readonly string[],
  maxSummary: number,
): string | undefined {
  const parts: string[] = [];
  let inSummary = false;
  for (const line of lines) {
    const label = /^\s*Summary:(.*)$/.exec(line);
    if (label && !inSummary) {
      inSummary = true;
      parts.push(label[1]!);
    } else if (inSummary) {
      parts.push(line);
    }
  }
  if (!inSummary && lines.some((line) => line.trim())) return undefined;
  return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, maxSummary);
}

/** Whether text resumes after a blank line, as prose after a block would. */
const hasLaterParagraph = (lines: readonly string[]): boolean =>
  /\S[^\S\n]*\n\s*\n\s*\S/.test(lines.join("\n"));

/** The `[YA-DONE]` blocks in one message's whole text, in order. */
export function parseYaDoneBlocks(
  text: string,
  maxSummary = MAX_DONE_SUMMARY,
): YaDoneBlock[] {
  const blocks: YaDoneBlock[] = [];
  if (!text.includes(YA_DONE_MARKER)) return blocks;
  const lines = text.split(/\r?\n/);
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = FENCE.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      )
        fence = undefined;
      continue;
    }
    const scope = fence ? undefined : OPEN.exec(line)?.[1];
    if (!scope) continue;
    let end = index + 1;
    // Another opening line or a fence before the close voids this one.
    while (
      end < lines.length &&
      !CLOSE.test(lines[end]!) &&
      !OPEN.test(lines[end]!) &&
      !FENCE.test(lines[end]!)
    )
      end++;
    if (end < lines.length && !CLOSE.test(lines[end]!)) continue;
    if (
      end === lines.length &&
      (lines[index - 1]?.trim() || hasLaterParagraph(lines.slice(index)))
    )
      continue;
    const summary = parseBody(lines.slice(index + 1, end), maxSummary);
    if (summary !== undefined)
      blocks.push({ scope: scope as YaDoneScope, summary });
    index = end;
  }
  return blocks;
}

/** The `[YA-DONE]` blocks in a message's content, in order. */
export function yaDoneBlocksInContent(content: unknown): YaDoneBlock[] {
  if (typeof content === "string") return parseYaDoneBlocks(content);
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; text?: unknown } | null) =>
    block?.type === "text" && typeof block.text === "string"
      ? parseYaDoneBlocks(block.text)
      : [],
  );
}

/** Names one completion signal across previews and boss tracking. */
export const yaDoneKey = (done: {
  messageId: string;
  scope: YaDoneScope;
}): string => `ya-done:${done.messageId}:${done.scope}`;

/** The latest-turn completion signal, if emitted after the last user message. */
export function latestOpenDone(
  asks: { latestDone?: SessionDonePreview } | null | undefined,
): SessionDonePreview | undefined {
  const done = asks?.latestDone;
  return done && done.age === 0 ? done : undefined;
}
