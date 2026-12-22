import {
  getMessageId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import { isUserPromptMessage } from "@yep-anywhere/shared/transcript/messageProjection";

/**
 * Which live Pi rows the session file already holds under another ID.
 *
 * Assistant, tool-result, retry-notice and compaction rows share one ID live
 * and saved. A prompt does not: YA echoes it under its queue UUID and Pi saves
 * it under a node ID, with no recorded mapping between them
 * (gaps/provider-user-turn-durable-identity.md). YA stamps the echo before Pi
 * can save the prompt, so only a row saved at or after the echo can be it.
 */
interface SavedPrompt {
  time: number;
  /** Text no echo has claimed yet; undefined once all of it is claimed. */
  rest: string | undefined;
  claimed: boolean;
}

function promptText(message: Message): string {
  const content = message.message?.content ?? message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n")
    .trim();
}

const rowTime = (message: Message) => Date.parse(String(message.timestamp));

function savedPrompts(saved: readonly Message[]): SavedPrompt[] {
  return saved.filter(isUserPromptMessage).map((message) => ({
    time: rowTime(message),
    rest: promptText(message),
    claimed: false,
  }));
}

/** Interrupted steers are saved with the next prompt, one paragraph each. */
function claimText(prompt: SavedPrompt, text: string): boolean {
  if (prompt.rest === undefined) return false;
  if (prompt.rest === text) prompt.rest = undefined;
  else {
    const padded = `\n\n${prompt.rest}\n\n`;
    const at = text ? padded.indexOf(`\n\n${text}\n\n`) : -1;
    if (at < 0) return false;
    prompt.rest = [
      padded.slice(0, at).trim(),
      padded.slice(at + text.length + 4).trim(),
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  prompt.claimed = true;
  return true;
}

/**
 * Prompt echoes to hide beside `saved`, which may have been read mid-turn: a
 * steer Pi has not taken yet stays visible, and a repeated prompt is matched
 * once per saved copy.
 */
export function savedPiEchoIds(
  saved: readonly Message[],
  live: Iterable<Message>,
): Set<string> {
  const ids = new Set<string>();
  const echoes = [...live].filter(isUserPromptMessage);
  if (!echoes.length) return ids;
  const prompts = savedPrompts(saved);
  const expanded: Message[] = [];
  for (const echo of echoes) {
    const text = promptText(echo);
    const time = rowTime(echo);
    if (prompts.some((row) => row.time >= time && claimText(row, text)))
      ids.add(getMessageId(echo));
    else if (text.startsWith("/")) expanded.push(echo);
  }
  // Pi saves the expansion of a prompt template or skill, not its command.
  for (const echo of expanded) {
    const time = rowTime(echo);
    const row = prompts.find((prompt) => !prompt.claimed && prompt.time >= time);
    if (!row) continue;
    row.claimed = true;
    ids.add(getMessageId(echo));
  }
  return ids;
}

/**
 * Whether a file read while Pi was settled replaces a live row it does not
 * list. Pi saves every reply and result before it settles, so one missing by
 * ID is saved under another (or, like a failed retry's notice, never is). An
 * echo is replaced once Pi saved any later prompt; one newer than them all has
 * not reached the file and stays. YA's own notices are never Pi's to drop.
 */
export function replacedBySettledPiFile(
  saved: readonly Message[],
): (message: Message) => boolean {
  const ids = new Set(saved.map(getMessageId));
  const newest = savedPrompts(saved).reduce(
    (latest, row) => (row.time > latest ? row.time : latest),
    Number.NEGATIVE_INFINITY,
  );
  return (message) => {
    if (ids.has(getMessageId(message))) return true;
    if (isUserPromptMessage(message)) return newest >= rowTime(message);
    return message.type === "assistant" || message.type === "user";
  };
}
