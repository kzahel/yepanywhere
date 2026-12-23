import { getCodexToolCorrelation } from "@yep-anywhere/shared";
import type { CodexSavedCopies } from "../sessions/codex-saved-copies.js";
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

export const rowTime = (message: Message) =>
  Date.parse(String(message.timestamp));

export const liveRowTime = (row: LiveRow) =>
  row.placedAt ?? rowTime(row.message);

export const isCompactBoundary = (message: Message) =>
  message.type === "system" && message.subtype === "compact_boundary";

/** The saved row's ID for each live row Codex saves under another one. */
export type SavedIds = ReadonlyMap<string, string>;

export function codexSavedIds(
  copies: CodexSavedCopies,
  live: ReadonlyMap<string, LiveRow>,
): SavedIds {
  const saved = new Map<string, string>();
  const unnamed = new Map(
    [...copies.compactionsByTurn].map(([turnId, ids]) => [turnId, [...ids]]),
  );
  for (const [id, { message }] of live) {
    const item = getCodexToolCorrelation(message)?.itemId ?? id;
    const named = copies.byStreamedId.get(item);
    if (named) saved.set(id, named);
    else if (isCompactBoundary(message))
      // Both forms of a streamed compaction's ID end with its turn's.
      for (const [turnId, ids] of unnamed)
        if (id.endsWith(`-${turnId}`) && ids.length > 0) {
          saved.set(id, ids.shift()!);
          break;
        }
  }
  return saved;
}

/**
 * Where live rows fall around a saved window and its compactions. A compaction
 * the live rows hold too decides by its place among them; only for one they do
 * not hold are times compared, where an equal or unreadable time proves
 * nothing and the row stays after it.
 */
export function placeAroundWindow(
  saved: SavedWindow,
  live: ReadonlyMap<string, LiveRow>,
  savedIds: SavedIds = new Map(),
) {
  const place = new Map([...live.keys()].map((id, index) => [id, index]));
  const boundaryPlace = new Map(
    [...live].flatMap(([id, { message }], index) =>
      isCompactBoundary(message) ? [[savedIds.get(id) ?? id, index]] : [],
    ),
  );
  const marks = saved.messages.flatMap((message, index) =>
    index === 0 || isCompactBoundary(message)
      ? [
          {
            index,
            time: rowTime(message),
            place: boundaryPlace.get(getMessageId(message)),
          },
        ]
      : [],
  );
  // Codex can save one compaction as adjacent rows and stream only one.
  for (let at = marks.length - 2; at >= 0; at--)
    if (marks[at]!.index + 1 === marks[at + 1]!.index)
      marks[at]!.place ??= marks[at + 1]!.place;
  const precedes = (id: string, row: LiveRow, mark: (typeof marks)[number]) =>
    !row.waiting &&
    (mark.place === undefined
      ? liveRowTime(row) < mark.time
      : place.get(id)! < mark.place);
  return {
    /** Whether the row is from the history the window left out. */
    predates: (id: string, row: LiveRow) =>
      saved.prefixOmitted && !!marks[0] && precedes(id, row, marks[0]),
    /** Index of the first saved compaction after the row, if one followed. */
    boundaryAfter: (id: string, row: LiveRow) =>
      marks.find(
        (mark) =>
          isCompactBoundary(saved.messages[mark.index]!) &&
          precedes(id, row, mark),
      )?.index,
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
  savedIds: SavedIds = new Map(),
): Message[] {
  const known = new Set(saved.messages.flatMap(getMessageIds));
  const { predates, boundaryAfter } = placeAroundWindow(saved, live, savedIds);
  const before = new Map<number, Message[]>();
  for (const [id, row] of live) {
    if (known.has(savedIds.get(id) ?? id) || predates(id, row)) continue;
    const at = boundaryAfter(id, row) ?? saved.messages.length;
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
 * Claude saves an input sent into a running turn where it was queued. Moves it
 * to where the turn took it: what came between does not answer it. That is
 * after the row it was delivered behind, or by time if that row is not here.
 */
export function placeQueuedInputsAtDelivery(
  messages: readonly Message[],
): Message[] {
  const indexes = new Map(
    messages.map((message, index) => [getMessageId(message), index]),
  );
  const isQueued = (message: Message) =>
    message.queueDeliveredAt !== undefined ||
    message.queueDeliveredAfterId !== undefined;
  const following = new Map<number, Message[]>();
  const moved = new Set<Message>();
  messages.forEach((message, index) => {
    if (!isQueued(message)) return;
    let after = indexes.get(String(message.queueDeliveredAfterId));
    if (after === undefined) {
      const deliveredAt = Date.parse(String(message.queueDeliveredAt));
      if (!Number.isFinite(deliveredAt)) return;
      const next = messages.findIndex(
        (row, at) => at > index && !isQueued(row) && rowTime(row) > deliveredAt,
      );
      after = (next < 0 ? messages.length : next) - 1;
    }
    if (after <= index) return;
    moved.add(message);
    following.set(after, [...(following.get(after) ?? []), message]);
  });
  return messages.flatMap((message, index) => [
    ...(moved.has(message) ? [] : [message]),
    ...(following.get(index) ?? []),
  ]);
}
