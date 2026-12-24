import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { getLatestMessageTimestampMs } from "./messageAge";
import {
  getLastTimestampedRenderItem,
  groupEndsVisibleTurn,
  type RenderTurnGroup,
} from "./sessionDetail/renderItems";

function getVisibleTurnEndTimestampMs(
  scrollContainer: HTMLElement,
  groups: readonly RenderTurnGroup[],
  rowsById: ReadonlyMap<string, HTMLElement>,
): number | null {
  const containerRect = scrollContainer.getBoundingClientRect();
  let timestampMs: number | null = null;

  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    if (!group || !groupEndsVisibleTurn(group, groups[index + 1])) {
      continue;
    }
    const item = getLastTimestampedRenderItem(group.items);
    if (!item) {
      continue;
    }
    const row = rowsById.get(item.id);
    if (!row) {
      continue;
    }
    const rowRect = row.getBoundingClientRect();
    if (
      rowRect.bottom >= containerRect.top &&
      rowRect.bottom <= containerRect.bottom
    ) {
      timestampMs = getLatestMessageTimestampMs(item.sourceMessages);
    }
  }

  return timestampMs;
}

function getMiddleVisibleTimestampMs(
  scrollContainer: HTMLElement,
  items: readonly RenderItem[],
  rows: readonly HTMLElement[],
): number | null {
  const containerRect = scrollContainer.getBoundingClientRect();
  const middleY = containerRect.top + containerRect.height / 2;
  const timestampsById = new Map<string, number>();

  for (const item of items) {
    const timestampMs = getLatestMessageTimestampMs(item.sourceMessages);
    if (timestampMs !== null) {
      timestampsById.set(item.id, timestampMs);
    }
  }

  let best: { distance: number; timestampMs: number } | null = null;
  for (const row of rows) {
    const id = row.dataset.renderId;
    if (!id) {
      continue;
    }
    const timestampMs = timestampsById.get(id);
    if (timestampMs === undefined) {
      continue;
    }
    const rowRect = row.getBoundingClientRect();
    const visible =
      rowRect.bottom >= containerRect.top &&
      rowRect.top <= containerRect.bottom;
    if (!visible) {
      continue;
    }
    const distance =
      rowRect.top <= middleY && rowRect.bottom >= middleY
        ? 0
        : Math.min(
            Math.abs(rowRect.top - middleY),
            Math.abs(rowRect.bottom - middleY),
          );
    if (!best || distance <= best.distance) {
      best = { distance, timestampMs };
    }
  }

  return best?.timestampMs ?? null;
}

export function getTranscriptPositionTimestampMs(
  messageList: HTMLDivElement,
  scrollContainer: HTMLElement,
  groups: readonly RenderTurnGroup[],
  items: readonly RenderItem[],
): number | null {
  const rows = Array.from(
    messageList.querySelectorAll<HTMLElement>("[data-render-id]"),
  );
  const rowsById = new Map<string, HTMLElement>();
  for (const row of rows) {
    const id = row.dataset.renderId;
    if (id && !rowsById.has(id)) {
      rowsById.set(id, row);
    }
  }
  return (
    getVisibleTurnEndTimestampMs(scrollContainer, groups, rowsById) ??
    getMiddleVisibleTimestampMs(scrollContainer, items, rows)
  );
}
