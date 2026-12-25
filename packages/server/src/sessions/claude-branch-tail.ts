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

/** The rows a backward read has met so far. */
class TailRows {
  private readonly nodes: string[] = [];
  // A repeated UUID means its newest row, which a backward read meets first.
  private readonly byUuid = new Map<string, TailNode>();
  readonly progress = new Set<string>();
  readonly visited = new Set<string>();

  has(uuid: string): boolean {
    return this.byUuid.has(uuid);
  }

  get(uuid: string): TailNode | undefined {
    return this.byUuid.get(uuid);
  }

  uuidOf(node: TailNode): string {
    return this.nodes[node.order]!;
  }

  /** Takes a batch's lines, which are in file order, newest first. */
  addOlder(lines: readonly string[]): void {
    for (let i = lines.length - 1; i >= 0; i--) {
      let raw: ClaudeSessionEntry | null;
      try {
        raw = JSON.parse(lines[i]!.trim());
      } catch {
        continue;
      }
      const uuid = (raw as { uuid?: unknown } | null)?.uuid;
      if (!raw || typeof uuid !== "string" || !uuid) continue;
      if (raw.type === "progress") this.progress.add(uuid);
      else if (!this.byUuid.has(uuid)) {
        this.byUuid.set(uuid, { raw, order: this.nodes.length });
        this.nodes.push(uuid);
      }
    }
  }

  /** The newest unvisited row older than `current`: `buildDag`'s fallback. */
  previousByFileOrder(current: TailNode): TailNode | undefined {
    for (let i = current.order + 1; i < this.nodes.length; i++)
      if (!this.visited.has(this.nodes[i]!))
        return this.byUuid.get(this.nodes[i]!);
    return undefined;
  }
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
  const rows = new TailRows();
  let current: TailNode | undefined;
  let wanted = options.tip;

  /** Whether `buildDag` steps from `current` to an earlier row, not a parent. */
  const isBridged = (from: TailNode, reachedStart: boolean): boolean => {
    // Every row is known once the read reaches the start. Before that, a
    // progress parent is proven only if no older row shares its UUID: the
    // branch would run through that row, and the index would say so.
    if (!reachedStart)
      return (
        rows.progress.has(wanted) && options.isOnCurrentBranch(wanted) === false
      );
    const logicalParent = getLogicalParentUuid(from.raw);
    return (
      rows.progress.has(wanted) || (!!logicalParent && !rows.has(logicalParent))
    );
  };

  for await (const batch of readLinesBackward(filePath, {
    endByte: options.endByte,
    maxBytes: TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
  })) {
    rows.addOlder(batch.lines);

    for (;;) {
      let next = rows.get(wanted);
      if (!next) {
        next =
          current && isBridged(current, batch.reachedStart)
            ? rows.previousByFileOrder(current)
            : undefined;
        if (!next && !batch.reachedStart) break;
        if (!next) return current ? "root" : { unknown: "parent_unproven" };
      }
      const { raw } = next;
      const uuid = rows.uuidOf(next);
      if (rows.visited.has(uuid)) return "root";
      rows.visited.add(uuid);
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
