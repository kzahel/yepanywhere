import {
  getMessageId,
  getMessageIds,
  messageHasId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import { isUserPromptMessage } from "@yep-anywhere/shared/transcript/messageProjection";
import { isUnsavedPiEffortRetryNotice } from "../sdk/providers/pi-effort-retry.js";

/**
 * Joining a Pi owner's live rows to its session file.
 *
 * Every row shares one ID live and saved. A saved prompt names the inputs it
 * stands for in `inputMessageIds`, and only those echoes pair with it. A prompt
 * saved without YA's extension has Pi's node ID and no names, so its echo is
 * found by time and text instead. topics/pi-provider.md § v0 conversation reads
 * owns the pairing rules below.
 */

/** A saved window, and whether the file holds rows from before it. */
export interface PiSavedWindow {
  messages: readonly Message[];
  prefixOmitted: boolean;
}

interface SavedPrompt {
  time: number;
  /** Text no echo has claimed yet; undefined once all of it is claimed. */
  text: string | undefined;
  images: string[];
  /** Images Pi resized, converted or left out, so their bytes cannot match. */
  changedImages: number;
  /** Whether Pi saved the YA inputs it stands for, so its text proves nothing. */
  named: boolean;
  claimed: boolean;
  /** When the latest echo it stands for was sent. */
  echoed: number;
}

const rowTime = (message: Message) => Date.parse(String(message.timestamp));

function promptContent(message: Message): { text: string; images: string[] } {
  const content = message.message?.content ?? message.content;
  if (typeof content === "string") return { text: content.trim(), images: [] };
  const text: string[] = [];
  const images: string[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (block.type === "text" && typeof block.text === "string")
      text.push(block.text);
    const source = block.source as { data?: unknown } | undefined;
    if (block.type === "image" && typeof source?.data === "string")
      images.push(source.data);
  }
  return { text: text.join("\n").trim(), images };
}

function claimText(prompt: SavedPrompt, text: string): boolean {
  if (prompt.text === undefined) return false;
  if (prompt.text === text) {
    prompt.text = undefined;
    return true;
  }
  // Interrupted steers are saved with the next prompt, one paragraph each.
  const padded = `\n\n${prompt.text}\n\n`;
  const at = padded.indexOf(`\n\n${text}\n\n`);
  if (at < 0) return false;
  prompt.text = [
    padded.slice(0, at).trim(),
    padded.slice(at + text.length + 4).trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  return true;
}

function claimImages(prompt: SavedPrompt, images: readonly string[]): boolean {
  const left = [...prompt.images];
  let changed = prompt.changedImages;
  for (const image of images) {
    const at = left.indexOf(image);
    if (at >= 0) left.splice(at, 1);
    else if (--changed < 0) return false;
  }
  prompt.images = left;
  prompt.changedImages = changed;
  return true;
}

/** Pair echoes, oldest first, with the saved prompts that stand for them. */
function pairEchoes(saved: readonly Message[], live: readonly Message[]) {
  const savedPrompts = saved.filter(isUserPromptMessage);
  const prompts = savedPrompts.map((message) => {
    const content = promptContent(message);
    return {
      ...content,
      time: rowTime(message),
      changedImages:
        content.text.match(/^\[Image(?:: original| converted| omitted)/gm)
          ?.length ?? 0,
      named: !!message.inputMessageIds?.length,
      claimed: false,
      echoed: Number.NEGATIVE_INFINITY,
    } as SavedPrompt;
  });
  const paired = new Set<string>();
  const pair = (prompt: SavedPrompt, echo: Message) => {
    prompt.claimed = true;
    prompt.echoed = Math.max(prompt.echoed, rowTime(echo));
    paired.add(getMessageId(echo));
  };
  const claim = (echo: Message, matches: (prompt: SavedPrompt) => boolean) => {
    const time = rowTime(echo);
    // YA stamps an echo before it sends the prompt on, so its saved copy is
    // always later. One saved by then is an older prompt's.
    const prompt = prompts.find(
      (row) => !row.named && row.time > time && matches(row),
    );
    if (prompt) pair(prompt, echo);
  };
  const echoes = live
    .filter(isUserPromptMessage)
    .sort((a, b) => rowTime(a) - rowTime(b));
  for (const echo of echoes) {
    const owner = savedPrompts.findIndex((message) =>
      messageHasId(message, getMessageId(echo)),
    );
    if (owner >= 0) {
      pair(prompts[owner]!, echo);
      continue;
    }
    const { text, images } = promptContent(echo);
    claim(echo, (prompt) => {
      if (!text) return images.length > 0 && claimImages(prompt, images);
      if (!claimText(prompt, text)) return false;
      claimImages(prompt, images);
      return true;
    });
  }
  // Pi saves the expansion of a prompt template or skill, not its command.
  for (const echo of echoes)
    if (
      !paired.has(getMessageId(echo)) &&
      promptContent(echo).text.startsWith("/")
    )
      claim(echo, (prompt) => !prompt.claimed);
  return { paired, prompts };
}

const predatesWindow = (saved: PiSavedWindow) => {
  const first = saved.messages[0];
  const start = saved.prefixOmitted && first ? rowTime(first) : Number.NaN;
  return (message: Message) => rowTime(message) < start;
};

/**
 * Saved rows with the live rows the file does not hold, each once. The file may
 * have been read mid-turn: a steer Pi has not taken yet stays, after everything
 * saved. Other rows go where they happened, and one from before the window is
 * left out with the saved rows around it.
 */
export function mergePiLiveRows(
  saved: PiSavedWindow,
  live: ReadonlyMap<string, Message>,
): Message[] {
  const predates = predatesWindow(saved);
  const known = new Set(saved.messages.flatMap(getMessageIds));
  const unsaved = [...live]
    .filter(([id, message]) => !known.has(id) && !predates(message))
    .map(([, message]) => message);
  const { paired } = pairEchoes(saved.messages, unsaved);
  const times = saved.messages.map(rowTime);
  const boundaries = saved.messages.flatMap((message, index) =>
    message.type === "system" && message.subtype === "compact_boundary"
      ? [index]
      : [],
  );
  const before = new Map<number, Message[]>();
  for (const message of unsaved) {
    if (paired.has(getMessageId(message))) continue;
    const time = rowTime(message);
    let at = times.length;
    if (isUserPromptMessage(message))
      at = boundaries.find((index) => times[index]! > time) ?? at;
    else while (at > 0 && times[at - 1]! > time) at--;
    const rows = before.get(at);
    if (rows) rows.push(message);
    else before.set(at, [message]);
  }
  return [
    ...saved.messages.flatMap((message, index) => [
      ...(before.get(index) ?? []),
      // Pi saves a prompt as it sent it: expanded, or with interrupted steers.
      isUserPromptMessage(message)
        ? message
        : (live.get(getMessageId(message)) ?? message),
    ]),
    ...(before.get(times.length) ?? []),
  ];
}

/**
 * Live rows that a file read while Pi was settled replaces. Pi saves every
 * reply and result before it settles, so one missing by ID is saved under
 * another. An unpaired echo is replaced once Pi saved a later prompt that no
 * earlier echo accounts for; otherwise it is still waiting. YA's own notices,
 * and a retry notice Pi could not record, are never in the file.
 */
export function replacedBySettledPiFile(
  saved: PiSavedWindow,
  live: ReadonlyMap<string, Message>,
): string[] {
  const predates = predatesWindow(saved);
  const known = new Set(saved.messages.map(getMessageId));
  const current = [...live.values()].filter((message) => !predates(message));
  const { paired, prompts } = pairEchoes(saved.messages, current);
  const waiting = (message: Message) => {
    const time = rowTime(message);
    return (
      !paired.has(getMessageId(message)) &&
      !prompts.some(
        (prompt) =>
          prompt.time > time && (!prompt.claimed || prompt.echoed > time),
      )
    );
  };
  const echoes = current.filter(isUserPromptMessage);
  // While one waits, the paired echoes stay too, still hidden: without them
  // the saved prompts they account for could claim the waiting one.
  const keptEchoes = new Set(
    echoes.some(waiting)
      ? echoes.filter((echo) => paired.has(getMessageId(echo)) || waiting(echo))
      : [],
  );
  return [...live]
    .filter(([id, message]) => {
      if (predates(message)) return true;
      if (isUserPromptMessage(message)) return !keptEchoes.has(message);
      if (known.has(id)) return true;
      return (
        (message.type === "assistant" || message.type === "user") &&
        !isUnsavedPiEffortRetryNotice(id)
      );
    })
    .map(([id]) => id);
}
