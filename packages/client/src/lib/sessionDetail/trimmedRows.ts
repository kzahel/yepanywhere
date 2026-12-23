import type {
  RenderItem,
  ThinkingItem,
} from "@yep-anywhere/shared/transcript/items";
import { conversationViewSurfaceReason } from "@yep-anywhere/shared/transcript/conversationSurface";
import {
  isBodyTrimmed,
  isThinkingCut,
} from "@yep-anywhere/shared/transcript/trimmedBody";
import { trimmedMessageIds } from "./trimmedBodyMerge";

const NO_IDS: readonly string[] = [];

function isShownThinkingCut(item: ThinkingItem): boolean {
  const message = item.sourceMessages[0];
  const content = message?.message?.content ?? message?.content;
  const block = Array.isArray(content)
    ? content[item.sourceBlockIndex]
    : undefined;
  return block !== undefined && isThinkingCut(block);
}

/**
 * Could the trimmer have left out what this row shows? One message can hold a
 * trimmed call beside prose, a failure or a question, and those stay whole.
 */
function mayLackBody(item: RenderItem): boolean {
  if (item.type === "thinking") return isShownThinkingCut(item);
  if (item.type === "conversation_activity") return true;
  return (
    item.type === "tool_call" &&
    conversationViewSurfaceReason(item, { mcpAppViews: true }) === "activity"
  );
}

/**
 * The trimmed messages a displayed row still needs. Empty means the row is
 * complete. An activity summary stands for its whole turn once expanded.
 */
export function absentBodyIds(item: RenderItem): readonly string[] {
  if (item.type === "conversation_activity" && !item.expanded) return NO_IDS;
  const folded =
    "foldedTrimmedMessages" in item ? item.foldedTrimmedMessages : undefined;
  // Rows of a complete transcript stop here, before they are classified.
  if (!folded && !item.sourceMessages.some(isBodyTrimmed)) return NO_IDS;
  if (!mayLackBody(item)) return NO_IDS;
  const messages = folded
    ? [...item.sourceMessages, ...folded]
    : item.sourceMessages;
  return trimmedMessageIds(messages);
}

export interface AbsentBodies {
  /** Every trimmed message that a displayed row or expanded summary needs. */
  messageIds: ReadonlySet<string>;
  /** Rows shown without their body. */
  rowIds: ReadonlySet<string>;
}

export const NO_ABSENT_BODIES: AbsentBodies = {
  messageIds: new Set(),
  rowIds: new Set(),
};

export function collectAbsentBodies(
  items: readonly RenderItem[],
): AbsentBodies {
  const messageIds = new Set<string>();
  const rowIds = new Set<string>();
  for (const item of items) {
    const ids = absentBodyIds(item);
    if (ids.length === 0) continue;
    for (const id of ids) messageIds.add(id);
    if (item.type !== "conversation_activity") rowIds.add(item.id);
  }
  return messageIds.size === 0 ? NO_ABSENT_BODIES : { messageIds, rowIds };
}
