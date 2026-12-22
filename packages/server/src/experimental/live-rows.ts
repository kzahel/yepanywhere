import { getCodexToolCorrelation } from "@yep-anywhere/shared";
import {
  getMessageId,
  getMessageIds,
  type Message,
} from "@yep-anywhere/shared/transcript/message";

/** A saved window, and whether the provider holds rows from before it. */
export interface SavedWindow {
  messages: readonly Message[];
  prefixOmitted: boolean;
}

/** A row an open session published, kept until its saved copy replaces it. */
export interface LiveRow {
  message: Message;
  /** An input the provider has not taken: nothing published answers it yet. */
  waiting?: boolean;
  /** When an input joined the turn, which can be long after it was sent. */
  placedAt?: number;
}

/** Codex writes a compaction to its rollout, then reports it. */
const CODEX_BOUNDARY_REPORT_MS = 5000;

export const rowTime = (message: Message) =>
  Date.parse(String(message.timestamp));

export const liveRowTime = (row: LiveRow) =>
  row.placedAt ?? rowTime(row.message);

export const isCompactBoundary = (message: Message) =>
  message.type === "system" && message.subtype === "compact_boundary";

/** Whether a live row comes from the history a saved window left out. */
export function predatesWindow(saved: SavedWindow) {
  const first = saved.messages[0];
  const start = saved.prefixOmitted && first ? rowTime(first) : Number.NaN;
  // An equal or unreadable time proves nothing, so the row stays.
  return (row: LiveRow) => !row.waiting && liveRowTime(row) < start;
}

/** Index of the first saved compaction after a live row, if one followed it. */
export function followingBoundary(messages: readonly Message[]) {
  const boundaries = messages.flatMap((message, index) =>
    isCompactBoundary(message) ? [{ index, time: rowTime(message) }] : [],
  );
  return (row: LiveRow) =>
    row.waiting
      ? undefined
      : boundaries.find(({ time }) => time > liveRowTime(row))?.index;
}

/**
 * Codex reports a compaction, and a command run from code mode, under other
 * IDs than it saves them. Its rollout holds both before anything later, so one
 * no newer than the last saved row is already there.
 */
function savedByCodexUnderAnotherId(saved: readonly Message[]) {
  const times = saved.map(rowTime).filter(Number.isFinite);
  const last = times.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY);
  const boundaries = saved.filter(isCompactBoundary).map(rowTime);
  return ({ message }: LiveRow) => {
    const time = rowTime(message);
    const boundary = isCompactBoundary(message);
    if (!boundary && !getCodexToolCorrelation(message)) return false;
    return (
      time <= last ||
      (boundary &&
        boundaries.some(
          (at) => at <= time && time - at <= CODEX_BOUNDARY_REPORT_MS,
        ))
    );
  };
}

/**
 * Saved rows with the live rows the provider's file does not hold, each once.
 * `live` lists rows in conversation order, inputs still waiting last. A row
 * from before the window is left out with the saved rows around it, and one
 * from before a compaction within the window stays before it.
 */
export function mergeLiveRows(
  saved: SavedWindow,
  live: ReadonlyMap<string, LiveRow>,
  codex: boolean,
): Message[] {
  const known = new Set(saved.messages.flatMap(getMessageIds));
  const predates = predatesWindow(saved);
  const boundaryAfter = followingBoundary(saved.messages);
  const renamed = codex
    ? savedByCodexUnderAnotherId(saved.messages)
    : () => false;
  const before = new Map<number, Message[]>();
  for (const [id, row] of live) {
    if (known.has(id) || predates(row) || renamed(row)) continue;
    const at = boundaryAfter(row) ?? saved.messages.length;
    const rows = before.get(at);
    if (rows) rows.push(row.message);
    else before.set(at, [row.message]);
  }
  return [
    ...saved.messages.flatMap((message, index) => [
      ...(before.get(index) ?? []),
      // One saved input can stand for several echoes, so its own text wins.
      getMessageIds(message).length > 1
        ? message
        : (live.get(getMessageId(message))?.message ?? message),
    ]),
    ...(before.get(saved.messages.length) ?? []),
  ];
}

/**
 * Claude saves an input sent into a running turn where it was queued, with the
 * time the turn took it. Moves it there: what came between does not answer it.
 */
export function placeQueuedInputsAtDelivery(
  messages: readonly Message[],
): Message[] {
  const deliveredAt = (message: Message) =>
    Date.parse(String(message.queueDeliveredAt));
  const placed: Message[] = [];
  let queued: Message[] = [];
  for (const message of messages) {
    if (Number.isFinite(deliveredAt(message))) {
      queued.push(message);
      continue;
    }
    const time = rowTime(message);
    placed.push(...queued.filter((input) => deliveredAt(input) < time));
    queued = queued.filter((input) => !(deliveredAt(input) < time));
    placed.push(message);
  }
  return [...placed, ...queued];
}
