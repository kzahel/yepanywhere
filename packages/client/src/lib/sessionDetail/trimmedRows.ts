import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { conversationViewSurfaceReason } from "@yep-anywhere/shared/transcript/conversationSurface";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { trimmedMessageIds } from "./trimmedBodyMerge";

const NO_IDS: readonly string[] = [];

/**
 * Could the trimmer have left out what this row shows? One message can hold a
 * trimmed call beside prose, a failure or a question, and those stay whole.
 */
function mayLackBody(item: RenderItem): boolean {
  if (item.type === "thinking") return item.signature === undefined;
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
  const needsBodies =
    item.type === "conversation_activity" ? item.expanded : mayLackBody(item);
  if (!needsBodies || !item.sourceMessages.some(isBodyTrimmed)) return NO_IDS;
  return trimmedMessageIds(item.sourceMessages);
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
