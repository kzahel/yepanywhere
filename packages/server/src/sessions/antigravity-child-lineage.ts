import {
  parseNativeSessionId,
  truncateSessionTitle,
} from "@yep-anywhere/shared";
import { ANTIGRAVITY_SESSION_ID } from "./antigravity-metadata.js";
import {
  normalizeAntigravitySummaryRow,
  type AntigravitySummaryRawRow,
} from "./antigravity-summaries.js";

/**
 * Reads parent and child conversations out of Antigravity summary rows. Pure:
 * the child source acquires the rows and decides which belong to its project.
 */

export function antigravityNativeId(value: unknown): string | undefined {
  if (typeof value !== "string" || !ANTIGRAVITY_SESSION_ID.test(value)) {
    return undefined;
  }
  try {
    return parseNativeSessionId(value);
  } catch {
    return undefined;
  }
}

export function cleanTitle(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed ? truncateSessionTitle(trimmed) : undefined;
}

export interface AntigravityConversationRow {
  id: string;
  parent?: string;
  isChild: boolean;
  cwd?: string;
  title?: string;
  agentName?: string;
  nestingDepth?: number;
  lastModifiedMs?: number;
}

type ConversationRows = ReadonlyMap<string, AntigravityConversationRow>;

/** Rows by conversation, and whether every one of them was usable. */
export function parseAntigravityConversationRows(
  rawRows: readonly AntigravitySummaryRawRow[],
): { rows: Map<string, AntigravityConversationRow>; complete: boolean } {
  let complete = true;
  const rows = new Map<string, AntigravityConversationRow>();
  for (const raw of rawRows) {
    const normalized = normalizeAntigravitySummaryRow(raw);
    const id = normalized && antigravityNativeId(normalized.conversationId);
    const parent = antigravityNativeId(normalized?.parentConversationId);
    if (!normalized || !id || (normalized.isChild && !parent)) {
      complete = false;
      continue;
    }
    rows.set(id, {
      id,
      parent,
      isChild: normalized.isChild,
      cwd: normalized.cwd,
      title: cleanTitle(normalized.title),
      agentName: normalized.agentName,
      nestingDepth: normalized.nestingDepth,
      lastModifiedMs: normalized.lastModifiedMs,
    });
  }
  return { rows, complete };
}

/**
 * Walk the ancestors above `rootId` to detect cycles involving it and missing
 * ancestors.
 */
function findRootCycle(
  rootId: string,
  rows: ConversationRows,
): { cyclic: ReadonlySet<string>; complete: boolean } {
  const trail: string[] = [];
  const positions = new Map<string, number>();
  let ancestor: string | undefined = rootId;
  while (ancestor && rows.has(ancestor) && !positions.has(ancestor)) {
    positions.set(ancestor, trail.length);
    trail.push(ancestor);
    ancestor = rows.get(ancestor)?.parent;
  }
  const cycleStart = ancestor ? positions.get(ancestor) : undefined;
  return {
    cyclic: new Set(cycleStart === undefined ? [] : trail.slice(cycleStart)),
    // The walk ends at a row without a parent only when nothing was amiss.
    complete: !ancestor,
  };
}

/** Where a row's parent chain leads, over eligible rows outside any cycle. */
function traceChain(
  row: AntigravityConversationRow,
  rootId: string,
  rows: ConversationRows,
  eligible: ReadonlySet<string>,
  cyclic: ReadonlySet<string>,
): "root" | "elsewhere" | "broken" {
  const seen = new Set<string>([row.id]);
  let cursor = row.parent;
  while (cursor) {
    if (cursor === rootId) return "root";
    const parentRow = rows.get(cursor);
    if (
      seen.has(cursor) ||
      cyclic.has(cursor) ||
      !parentRow ||
      !eligible.has(cursor)
    )
      return "broken";
    seen.add(cursor);
    cursor = parentRow.parent;
  }
  return "elsewhere";
}

export interface AntigravityLineage {
  /** Rows whose parent edge is proven; each has a `parent`. */
  children: AntigravityConversationRow[];
  descendantIds: Set<string>;
  runningDescendantIds: Set<string>;
  complete: boolean;
}

/**
 * Classify candidate rows:
 * - Current descendants of `rootId` with a cycle-free, project-eligible chain.
 * - Previously observed children (`related`) explicitly reparented to another
 *   valid, cycle-free, project-eligible parent so SQL supersedes the stale edge
 *   even when the destination parent has not been opened.
 */
export function classifyAntigravityLineage(
  rootId: string,
  rows: ConversationRows,
  eligible: ReadonlySet<string>,
  related: ReadonlySet<string>,
): AntigravityLineage {
  const { cyclic, complete } = findRootCycle(rootId, rows);
  const lineage: AntigravityLineage = {
    children: [],
    descendantIds: new Set(),
    runningDescendantIds: new Set(),
    complete,
  };
  for (const row of rows.values()) {
    if (row.id === rootId) continue;
    if (!eligible.has(row.id)) {
      lineage.complete = false;
      continue;
    }
    if (!row.parent) continue;
    const chain = cyclic.has(row.id)
      ? "broken"
      : traceChain(row, rootId, rows, eligible, cyclic);
    if (chain === "broken") {
      lineage.complete = false;
    } else if (chain === "root") {
      lineage.descendantIds.add(row.id);
      if (row.lastModifiedMs === undefined) {
        lineage.runningDescendantIds.add(row.id);
      }
      lineage.children.push(row);
    } else if (related.has(row.id)) {
      lineage.children.push(row);
    }
  }
  return lineage;
}
