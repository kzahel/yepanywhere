/**
 * A bounded walk back along a Claude transcript's current branch, for
 * questions whose answer sits near its tip. The tip is chosen across the whole
 * file, so it comes from the source index; the rows behind it are read from
 * the end of the file. Each step is the one `buildDag` takes. A step the rows
 * read so far cannot prove reads further back, and one still unproven at the
 * byte budget ends the walk with a named unknown
 * (topics/provider-history-facts.md#claude-resume-guard).
 */
import {
  type ClaudeSessionEntry,
  getLogicalParentUuid,
} from "@yep-anywhere/shared";
import {
  readLinesBackward,
  TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
} from "./transcript-tail.js";
import type { CurrentBranchWalk } from "./types.js";

interface TailNode {
  raw: ClaudeSessionEntry;
  /** Place in `nodes`, which runs from the newest row to the oldest. */
  order: number;
}

export interface ClaudeBranchTailOptions {
  /** End of the file version the tip was selected in. */
  endByte: number;
  /** The selected tip, or null for a transcript that has none. */
  tip: string | null;
  /** The index's branch fact for a known row; undefined if it has none. */
  isOnCurrentBranch(uuid: string): boolean | undefined;
  /** Called from the tip toward the root; returns true once settled. */
  visit(row: ClaudeSessionEntry): boolean;
}

export async function walkClaudeBranchTail(
  filePath: string,
  options: ClaudeBranchTailOptions,
): Promise<CurrentBranchWalk> {
  if (options.tip === null) return "root";
  const nodes: string[] = [];
  // A repeated UUID means its newest row, which a backward read meets first.
  const byUuid = new Map<string, TailNode>();
  const progress = new Set<string>();
  const visited = new Set<string>();
  let current: TailNode | undefined;
  let wanted = options.tip;

  /** The newest unvisited row older than `current`: `buildDag`'s fallback. */
  const previousByFileOrder = () => {
    for (let i = (current?.order ?? -1) + 1; i < nodes.length; i++)
      if (!visited.has(nodes[i]!)) return nodes[i];
    return undefined;
  };

  for await (const batch of readLinesBackward(filePath, {
    endByte: options.endByte,
    maxBytes: TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
  })) {
    for (let i = batch.lines.length - 1; i >= 0; i--) {
      let raw: ClaudeSessionEntry | null;
      try {
        raw = JSON.parse(batch.lines[i]!.trim());
      } catch {
        continue;
      }
      const uuid = (raw as { uuid?: unknown } | null)?.uuid;
      if (!raw || typeof uuid !== "string" || !uuid) continue;
      if (raw.type === "progress") progress.add(uuid);
      else if (!byUuid.has(uuid)) {
        byUuid.set(uuid, { raw, order: nodes.length });
        nodes.push(uuid);
      }
    }

    for (;;) {
      let next: TailNode | undefined = byUuid.get(wanted);
      if (!next) {
        // Every row is known once the read reaches the start. Before that, a
        // progress parent is proven only if no older row shares its UUID: the
        // branch would run through that row, and the index would say so.
        const logicalParent = current && getLogicalParentUuid(current.raw);
        const bridged = batch.reachedStart
          ? progress.has(wanted) ||
            (!!logicalParent && !byUuid.has(logicalParent))
          : progress.has(wanted) && options.isOnCurrentBranch(wanted) === false;
        const fallback = current && bridged ? previousByFileOrder() : undefined;
        if (fallback) next = byUuid.get(fallback);
        else if (!batch.reachedStart) break;
        else return current ? "root" : { unknown: "parent_unproven" };
      }
      if (!next) return { unknown: "parent_unproven" };
      const { raw } = next;
      const uuid = nodes[next.order]!;
      if (visited.has(uuid)) return "root";
      visited.add(uuid);
      if (options.visit(raw)) return "settled";
      current = next;
      const parent =
        (raw as { parentUuid?: string | null }).parentUuid ||
        getLogicalParentUuid(raw);
      if (!parent) return "root";
      wanted = parent;
    }
  }
  return {
    unknown: options.isOnCurrentBranch(wanted)
      ? "tail_budget"
      : "parent_unproven",
  };
}
