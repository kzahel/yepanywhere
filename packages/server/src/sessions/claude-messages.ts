import type {
  ClaudeSessionEntry,
  SessionRewindRecord,
} from "@yep-anywhere/shared";
import {
  REWOUND_GROUP_SUBTYPE,
  getLogicalParentUuid,
  isCompactBoundary,
} from "@yep-anywhere/shared";
import {
  stampClaudeQueueDelivery,
  takePendingClaudeQueue,
} from "./claude-message-conversion.js";
import {
  buildDag,
  collectAllToolResultIds,
  findOrphanedToolUses,
  findSiblingToolBranches,
  findSiblingToolResults,
} from "./dag.js";

export interface VisibleClaudeEntriesResult {
  entries: ClaudeSessionEntry[];
  orphanedToolUses: Set<string>;
}

interface NormalizeClaudeEntriesOptions {
  includeOrphans?: boolean;
  /**
   * Same-session rewinds recorded by YA. Rows a rewind dropped are removed
   * from active-branch selection and re-emitted after the cut as a group
   * headed by a synthetic `rewound_group` system row. See
   * topics/session-rewind.md.
   */
  rewindRecords?: readonly SessionRewindRecord[];
}

interface RewoundGroupHeader {
  raw: ClaudeSessionEntry;
  lineIndex: number;
}

/** A row emitted inside a rewound group, naming the group it belongs to. */
type RewoundEntry = ClaudeSessionEntry & {
  rewoundGroupId: string;
  rewoundParentGroupId?: string;
};

/** Rows a rewind can claim; progress rows are neither claimed nor rendered. */
function isRewindableRow(raw: ClaudeSessionEntry | undefined): boolean {
  return Boolean(raw) && raw?.type !== "progress";
}

/**
 * The transcript's last row a rewind recorded now would drop: the bound
 * stored as `SessionRewindRecord.droppedThroughMessageId`.
 */
export function lastRewindableClaudeRowId(
  rawMessages: readonly ClaudeSessionEntry[],
): string | undefined {
  for (let lineIndex = rawMessages.length - 1; lineIndex >= 0; lineIndex--) {
    const raw = rawMessages[lineIndex];
    if (!raw || !isRewindableRow(raw)) continue;
    const uuid = getEntryUuid(raw);
    if (uuid) return uuid;
  }
  return undefined;
}

/** Rows a rewind can claim, in file order, and where each cut is. */
function indexRewindableRows(rawMessages: readonly ClaudeSessionEntry[]) {
  // Rows without a uuid — a queued message's enqueue/delivery pair is the one
  // that reaches the view — are members too: a queued message delivered into a
  // cleared span was cleared with it (topics/session-rewind.md § /clearloop).
  const rows: Array<{
    uuid: string | undefined;
    lineIndex: number;
    timestamp: string | undefined;
    /** Rows the view renders, so the header's dropped-row count matches. */
    countable: boolean;
  }> = [];
  const lineByUuid = new Map<string, number>();
  const timestampByUuid = new Map<string, string>();
  for (let lineIndex = 0; lineIndex < rawMessages.length; lineIndex++) {
    const raw = rawMessages[lineIndex];
    if (!raw || !isRewindableRow(raw)) continue;
    const uuid = getEntryUuid(raw);
    const timestamp =
      "timestamp" in raw && typeof raw.timestamp === "string"
        ? raw.timestamp
        : undefined;
    rows.push({
      uuid,
      lineIndex,
      timestamp,
      countable: uuid !== undefined || hasQueueOperationContent(raw),
    });
    if (uuid) {
      lineByUuid.set(uuid, lineIndex);
      if (timestamp) timestampByUuid.set(uuid, timestamp);
    }
  }
  return { rows, lineByUuid, timestampByUuid };
}

/**
 * Rows a rewind record dropped. The session is the full sequence of rows in
 * file order (topics/session-rewind.md): a rewind at a cut groups every row
 * after the cut's line through the last row present when it was recorded,
 * not already claimed by an earlier rewind. Membership is positional, not by
 * parent chain, so a compaction inside the cleared span cannot split it.
 */
function collectRewoundRows(
  rawMessages: ClaudeSessionEntry[],
  records: readonly SessionRewindRecord[],
): {
  rewoundGroupByUuid: Map<string, string>;
  rewoundGroupByLine: Map<number, string>;
  headers: Map<string, RewoundGroupHeader>;
} {
  const rewoundGroupByUuid = new Map<string, string>();
  const rewoundGroupByLine = new Map<number, string>();
  const headers = new Map<string, RewoundGroupHeader>();
  if (records.length === 0)
    return { rewoundGroupByUuid, rewoundGroupByLine, headers };

  const { rows, lineByUuid, timestampByUuid } =
    indexRewindableRows(rawMessages);

  const sorted = [...records].sort((left, right) =>
    left.at.localeCompare(right.at),
  );
  for (const record of sorted) {
    const cutLine = lineByUuid.get(record.cutMessageId);
    if (cutLine === undefined) continue;
    // A record without the bound predates it; its rows are those stamped no
    // later than the rewind, which a writer clock behind the server's skews.
    const throughLine =
      record.droppedThroughMessageId === undefined
        ? undefined
        : lineByUuid.get(record.droppedThroughMessageId);
    if (
      record.droppedThroughMessageId !== undefined &&
      throughLine === undefined
    )
      continue;
    let firstLineIndex = Number.POSITIVE_INFINITY;
    let count = 0;
    for (const row of rows) {
      if (row.lineIndex <= cutLine) continue;
      if (rewoundGroupByLine.has(row.lineIndex)) continue;
      if (throughLine !== undefined) {
        if (row.lineIndex > throughLine) break;
      } else if (row.timestamp !== undefined && row.timestamp > record.at) {
        continue;
      }
      rewoundGroupByLine.set(row.lineIndex, record.id);
      if (row.uuid) rewoundGroupByUuid.set(row.uuid, record.id);
      if (!row.countable) continue;
      firstLineIndex = Math.min(firstLineIndex, row.lineIndex);
      count += 1;
    }
    if (count === 0) continue;
    const header = {
      type: "system",
      subtype: REWOUND_GROUP_SUBTYPE,
      uuid: `rewound-group-${record.id}`,
      parentUuid: record.cutMessageId,
      // The header sits at the cut in time as well as in order: timeline
      // entries sort by their latest row time, and the rewind time would
      // drag the cut's turn past later rows. The rewind time is in
      // `rewoundGroup.at`.
      timestamp: timestampByUuid.get(record.cutMessageId) ?? record.at,
      content: "",
      isSynthetic: true,
      rewoundGroupId: record.id,
      rewoundGroup: {
        reason: record.reason,
        cutTurnIndex: record.cutTurnIndex,
        droppedTurnCount: record.droppedTurnCount,
        rowCount: count,
        at: record.at,
        ...(record.clearloopIteration !== undefined
          ? { clearloopIteration: record.clearloopIteration }
          : {}),
        ...(record.clearloopTotal !== undefined
          ? { clearloopTotal: record.clearloopTotal }
          : {}),
        ...(record.clearloopPrompt
          ? { clearloopPrompt: record.clearloopPrompt }
          : {}),
      },
    } as unknown as ClaudeSessionEntry;
    headers.set(record.id, { raw: header, lineIndex: firstLineIndex - 0.5 });
  }
  return { rewoundGroupByUuid, rewoundGroupByLine, headers };
}

function hasQueueOperationContent(raw: ClaudeSessionEntry): boolean {
  if (raw.type !== "queue-operation" || raw.operation !== "enqueue") {
    return false;
  }

  if (typeof raw.content === "string") {
    return raw.content.trim().length > 0;
  }

  return Array.isArray(raw.content) && raw.content.length > 0;
}

interface HistoricalQueueEntry {
  lineIndex: number;
  raw: ClaudeSessionEntry;
  /** The line that removed it from the queue: where the turn took it. */
  deliveredLine: number;
}

function collectHistoricalQueueEntries(
  rawMessages: ClaudeSessionEntry[],
): HistoricalQueueEntry[] {
  const pendingEnqueues: Array<{ lineIndex: number; raw: ClaudeSessionEntry }> =
    [];
  const historicalEntries: HistoricalQueueEntry[] = [];

  for (let lineIndex = 0; lineIndex < rawMessages.length; lineIndex++) {
    const raw = rawMessages[lineIndex];
    if (raw?.type !== "queue-operation") continue;

    if (raw.operation === "enqueue") {
      if (hasQueueOperationContent(raw)) {
        pendingEnqueues.push({ lineIndex, raw });
      }
      continue;
    }

    if (
      (raw.operation === "dequeue" || raw.operation === "remove") &&
      pendingEnqueues.length > 0
    ) {
      const nextEntry = takePendingClaudeQueue(
        pendingEnqueues,
        raw,
        (entry) => entry.raw,
      );
      if (raw.operation === "remove" && nextEntry) {
        // Stamp when the queued message was delivered into the turn (the
        // remove op's timestamp). The entry only becomes visible at delivery
        // while keeping its enqueue-position lineIndex, so incremental
        // afterMessageId slicing needs this to know the entry is newer than
        // a mid-turn anchor (see pagination.ts).
        historicalEntries.push({
          lineIndex: nextEntry.lineIndex,
          raw: stampClaudeQueueDelivery(nextEntry.raw, raw),
          deliveredLine: lineIndex,
        });
      }
    }
  }

  return historicalEntries;
}

/** Name the visible row each queued input was delivered after. */
function stampQueueDeliveryRows(
  entries: Array<{ lineIndex: number; raw: ClaudeSessionEntry }>,
  queued: readonly HistoricalQueueEntry[],
): void {
  if (queued.length === 0) return;
  const deliveredLines = new Map(
    queued.map((entry) => [entry.lineIndex, entry.deliveredLine]),
  );
  const rows = entries
    .flatMap(({ lineIndex, raw }) => {
      const uuid = getEntryUuid(raw);
      return uuid ? [{ lineIndex, uuid }] : [];
    })
    .sort((left, right) => right.lineIndex - left.lineIndex);
  for (const entry of entries) {
    const line =
      entry.raw.type === "queue-operation"
        ? deliveredLines.get(entry.lineIndex)
        : undefined;
    if (line === undefined) continue;
    const afterId = rows.find((row) => row.lineIndex < line)?.uuid;
    Object.assign(entry, {
      raw: {
        ...entry.raw,
        ...(afterId ? { queueDeliveredAfterId: afterId } : {}),
        queueDeliveredOrder: line,
      },
    });
  }
}

function insertEntryByLineIndex(
  entries: Array<{ lineIndex: number; raw: ClaudeSessionEntry }>,
  entry: { lineIndex: number; raw: ClaudeSessionEntry },
): void {
  const insertAt = entries.findIndex(
    (existing) => existing.lineIndex > entry.lineIndex,
  );
  if (insertAt === -1) {
    entries.push(entry);
    return;
  }
  entries.splice(insertAt, 0, entry);
}

function getEntryUuid(raw: ClaudeSessionEntry): string | undefined {
  const uuid = "uuid" in raw ? raw.uuid : undefined;
  return typeof uuid === "string" ? uuid : undefined;
}

function getEntryParentUuid(raw: ClaudeSessionEntry): string | undefined {
  const parentUuid = "parentUuid" in raw ? raw.parentUuid : undefined;
  return typeof parentUuid === "string" ? parentUuid : undefined;
}

function isCompactSummaryEntry(raw: ClaudeSessionEntry): boolean {
  return (
    raw.type === "user" &&
    (raw as { isCompactSummary?: unknown }).isCompactSummary === true
  );
}

interface LineEntry {
  lineIndex: number;
  raw: ClaudeSessionEntry;
}

/** Entries by the UUID of the row they attach to. */
type EntriesByRow = Map<string, LineEntry[]>;

function pushEntry(
  entriesByRow: EntriesByRow,
  rowUuid: string,
  raw: ClaudeSessionEntry,
  lineIndex: number,
): void {
  const existing = entriesByRow.get(rowUuid);
  const entry = { lineIndex, raw };
  if (existing) {
    existing.push(entry);
  } else {
    entriesByRow.set(rowUuid, [entry]);
  }
}

/** Rows no rewind claimed, and each one's line in the file. */
interface LiveRows {
  rawMessages: ClaudeSessionEntry[];
  fileLine(index: number): number;
}

function selectLiveRows(
  allRawMessages: ClaudeSessionEntry[],
  rewoundGroupByUuid: ReadonlyMap<string, string>,
): LiveRows {
  if (rewoundGroupByUuid.size === 0)
    return { rawMessages: allRawMessages, fileLine: (index) => index };
  const rawMessages: ClaudeSessionEntry[] = [];
  const fileLineByIndex: number[] = [];
  for (let lineIndex = 0; lineIndex < allRawMessages.length; lineIndex++) {
    const raw = allRawMessages[lineIndex];
    if (!raw) continue;
    const uuid = getEntryUuid(raw);
    if (uuid && rewoundGroupByUuid.has(uuid)) continue;
    fileLineByIndex.push(lineIndex);
    rawMessages.push(raw);
  }
  return { rawMessages, fileLine: (index) => fileLineByIndex[index] ?? index };
}

function collectCompactSummaries({
  rawMessages,
  fileLine,
}: LiveRows): EntriesByRow {
  const summariesByParent: EntriesByRow = new Map();
  for (let lineIndex = 0; lineIndex < rawMessages.length; lineIndex++) {
    const raw = rawMessages[lineIndex];
    if (!raw || !isCompactSummaryEntry(raw)) continue;

    const parentUuid = getEntryParentUuid(raw);
    if (!parentUuid) continue;

    pushEntry(summariesByParent, parentUuid, raw, fileLine(lineIndex));
  }
  return summariesByParent;
}

/** Attach compaction boundaries and summaries that the active branch omits. */
function addCompactionExtras(
  extrasByParent: EntriesByRow,
  live: LiveRows,
  activeBranchUuids: ReadonlySet<string>,
): void {
  const { rawMessages, fileLine } = live;
  const summariesByParent = collectCompactSummaries(live);
  for (let lineIndex = 0; lineIndex < rawMessages.length; lineIndex++) {
    const raw = rawMessages[lineIndex];
    if (!raw || !isCompactBoundary(raw)) continue;

    const uuid = getEntryUuid(raw);
    if (!uuid) continue;

    let attachTo = uuid;
    if (!activeBranchUuids.has(uuid)) {
      const logicalParentUuid = getLogicalParentUuid(raw);
      if (!logicalParentUuid || !activeBranchUuids.has(logicalParentUuid)) {
        continue;
      }
      attachTo = logicalParentUuid;
      pushEntry(extrasByParent, attachTo, raw, fileLine(lineIndex));
    }

    for (const summary of summariesByParent.get(uuid) ?? []) {
      const summaryUuid = getEntryUuid(summary.raw);
      if (!summaryUuid || !activeBranchUuids.has(summaryUuid)) {
        pushEntry(extrasByParent, attachTo, summary.raw, summary.lineIndex);
      }
    }
  }
}

/**
 * Rewound rows rejoin as extras under their cut, headed by the group row,
 * so they render after the kept turn and before the live continuation. A
 * group whose cut is itself inside an earlier group nests: its header and
 * rows attach under the outermost live cut, in file order, and carry the
 * enclosing group as `rewoundParentGroupId` so the client can collapse
 * the whole span with the outer header.
 */
function addRewoundExtras(
  extrasByParent: EntriesByRow,
  allRawMessages: readonly ClaudeSessionEntry[],
  records: readonly SessionRewindRecord[],
  rewound: ReturnType<typeof collectRewoundRows>,
  queued: readonly HistoricalQueueEntry[],
  activeBranchUuids: ReadonlySet<string>,
): void {
  const { rewoundGroupByUuid, rewoundGroupByLine, headers } = rewound;
  if (rewoundGroupByUuid.size === 0) return;
  const cutByRecord = new Map<string, string>();
  for (const record of records) {
    cutByRecord.set(record.id, record.cutMessageId);
  }
  const parentByRecord = new Map<string, string>();
  for (const [recordId, cut] of cutByRecord) {
    const parent = rewoundGroupByUuid.get(cut);
    if (parent && parent !== recordId) parentByRecord.set(recordId, parent);
  }
  const liveCutFor = (recordId: string): string | undefined => {
    let current: string | undefined = recordId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const cut = cutByRecord.get(current);
      if (cut && activeBranchUuids.has(cut)) return cut;
      current = parentByRecord.get(current);
    }
    return undefined;
  };
  const pushGrouped = (
    recordId: string | undefined,
    raw: ClaudeSessionEntry | undefined,
    lineIndex: number,
  ) => {
    if (!raw || !recordId) return;
    const cut = liveCutFor(recordId);
    if (!cut) return;
    const parent = parentByRecord.get(recordId);
    const entry: RewoundEntry = {
      ...raw,
      rewoundGroupId: recordId,
      ...(parent && { rewoundParentGroupId: parent }),
    };
    pushEntry(extrasByParent, cut, entry, lineIndex);
  };
  for (const [recordId, header] of headers) {
    pushGrouped(recordId, header.raw, header.lineIndex);
  }
  for (const entry of queued) {
    const recordId = rewoundGroupByLine.get(entry.lineIndex);
    pushGrouped(recordId, entry.raw, entry.lineIndex);
  }
  for (let lineIndex = 0; lineIndex < allRawMessages.length; lineIndex++) {
    const raw = allRawMessages[lineIndex];
    const uuid = raw ? getEntryUuid(raw) : undefined;
    const recordId = uuid ? rewoundGroupByUuid.get(uuid) : undefined;
    pushGrouped(recordId, raw, lineIndex);
  }
}

/** The active branch with its extras in place, then live queued entries. */
function orderVisibleEntries(
  activeBranch: ReturnType<typeof buildDag>["activeBranch"],
  fileLine: LiveRows["fileLine"],
  extrasByParent: EntriesByRow,
  liveQueued: readonly HistoricalQueueEntry[],
): LineEntry[] {
  const entries: LineEntry[] = [];
  const includedUuids = new Set<string>();
  const includedNonUuidLineIndices = new Set<number>();
  const pushUnique = (raw: ClaudeSessionEntry, lineIndex: number) => {
    const uuid = getEntryUuid(raw);
    if (uuid) {
      if (includedUuids.has(uuid)) return;
      includedUuids.add(uuid);
    } else {
      if (includedNonUuidLineIndices.has(lineIndex)) return;
      includedNonUuidLineIndices.add(lineIndex);
    }
    entries.push({ lineIndex, raw });
  };

  for (const node of activeBranch) {
    pushUnique(node.raw, fileLine(node.lineIndex));

    const extras = extrasByParent.get(node.uuid);
    if (!extras) continue;

    for (const extra of extras) {
      pushUnique(extra.raw, extra.lineIndex);
    }
  }

  for (const queuedEntry of liveQueued) {
    const beforeLength = entries.length;
    pushUnique(queuedEntry.raw, queuedEntry.lineIndex);
    if (entries.length === beforeLength) continue;

    const appended = entries.pop();
    if (!appended) continue;
    insertEntryByLineIndex(entries, appended);
  }
  return entries;
}

export function collectVisibleClaudeEntries(
  allRawMessages: ClaudeSessionEntry[],
  options: NormalizeClaudeEntriesOptions = {},
): VisibleClaudeEntriesResult {
  const { includeOrphans = true } = options;
  const rewindRecords = options.rewindRecords ?? [];
  const rewound = collectRewoundRows(allRawMessages, rewindRecords);
  // Rewound rows are withheld from tip selection so the cut is the live tail
  // until the session writes past it; they rejoin below as grouped extras.
  // Every entry is ordered by its line in the file, so a position in this
  // filtered list is mapped back through `fileLine` before it is used.
  const live = selectLiveRows(allRawMessages, rewound.rewoundGroupByUuid);
  const { rawMessages, fileLine } = live;
  // Queued messages are paired across the whole file: a pair whose enqueue a
  // rewind claimed renders inside that group, the rest stay live.
  const historicalQueueEntries = collectHistoricalQueueEntries(allRawMessages);
  const { activeBranch } = buildDag(rawMessages);
  const activeBranchUuids = new Set(activeBranch.map((node) => node.uuid));
  const allToolResultIds = collectAllToolResultIds(rawMessages);
  const siblingBranches = findSiblingToolBranches(activeBranch, rawMessages);
  const orphanedToolUses = includeOrphans
    ? findOrphanedToolUses(
        [...activeBranch, ...siblingBranches.flatMap(({ nodes }) => nodes)],
        allToolResultIds,
      )
    : new Set<string>();

  const lineIndexByUuid = new Map<string, number>();
  for (let lineIndex = 0; lineIndex < rawMessages.length; lineIndex++) {
    const raw = rawMessages[lineIndex];
    const uuid = raw ? getEntryUuid(raw) : undefined;
    if (uuid) {
      lineIndexByUuid.set(uuid, fileLine(lineIndex));
    }
  }

  const extrasByParent: EntriesByRow = new Map();
  addCompactionExtras(extrasByParent, live, activeBranchUuids);

  for (const sibling of findSiblingToolResults(activeBranch, rawMessages)) {
    const uuid = getEntryUuid(sibling.raw);
    pushEntry(
      extrasByParent,
      sibling.parentUuid,
      sibling.raw,
      uuid ? (lineIndexByUuid.get(uuid) ?? Number.MAX_SAFE_INTEGER) : 0,
    );
  }

  for (const branch of siblingBranches) {
    for (const node of branch.nodes) {
      pushEntry(
        extrasByParent,
        branch.branchPoint,
        node.raw,
        fileLine(node.lineIndex),
      );
    }
  }

  addRewoundExtras(
    extrasByParent,
    allRawMessages,
    rewindRecords,
    rewound,
    historicalQueueEntries,
    activeBranchUuids,
  );

  for (const extras of extrasByParent.values()) {
    extras.sort((left, right) => left.lineIndex - right.lineIndex);
  }

  const entries = orderVisibleEntries(
    activeBranch,
    fileLine,
    extrasByParent,
    historicalQueueEntries.filter(
      ({ lineIndex }) => !rewound.rewoundGroupByLine.has(lineIndex),
    ),
  );
  stampQueueDeliveryRows(entries, historicalQueueEntries);

  return {
    entries: entries.map((entry) => entry.raw),
    orphanedToolUses,
  };
}
