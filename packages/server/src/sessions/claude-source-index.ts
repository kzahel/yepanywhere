import { isUserTurn as isPaginationUserTurn } from "./pagination.js";
import { open, stat } from "node:fs/promises";
import type {
  ClaudeSessionEntry,
  SessionRewindRecord,
} from "@yep-anywhere/shared";
import {
  getMessageContent,
  getLogicalParentUuid,
  detectScopedNestedHarnessLaunch,
} from "@yep-anywhere/shared";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import type { Message } from "../supervisor/types.js";
import {
  createTaskListAugmenter,
  type TaskListAugmenter,
} from "../augments/task-list-augments.js";
import { collectVisibleClaudeEntries } from "./claude-messages.js";
import {
  claudeQueueCommandUuid,
  claudeQueueContentKey,
  convertClaudeMessage,
  stampClaudeQueueDelivery,
  takePendingClaudeQueue,
} from "./claude-message-conversion.js";
import { buildDag } from "./dag.js";
import {
  addEntryToState,
  createParseState,
  cloneParseState,
  type ClaudeSummaryParseState,
  type CompactClaudeSummaryNode,
} from "./claude-summary.js";
import {
  condenseClaudeSummary,
  projectedClaudeSummary,
} from "./claude-index-summary.js";
import {
  isTranscriptPrefix,
  TranscriptAppendMismatchError,
  type TranscriptAppendFence,
  type TranscriptLineInfo,
  type TranscriptRangeRead,
} from "./transcript-ingestion.js";

export class ClaudeProjectionChangedError extends Error {}

const SOURCE = Symbol("claudeIndexedSource");
export interface ClaudeRecordRef {
  offset: number;
  length: number;
  raw: ClaudeSessionEntry;
  realTurn: boolean;
  paginationTurn: boolean;
}
type IndexedRow = ClaudeSessionEntry & { [SOURCE]?: ClaudeRecordRef };
export interface ClaudeVisibleRef {
  raw: ClaudeSessionEntry;
  record?: ClaudeRecordRef;
  position: number;
  turnPrefix: number;
  turn?: number;
  projected?: Message;
  projectionCharge?: number;
}
function id(row: ClaudeSessionEntry): string | undefined {
  return (row as { uuid?: string }).uuid;
}
/**
 * Every row UUID a row names as its parent. A compaction boundary's logical
 * parent counts too: whether that row exists decides how `buildDag` walks on.
 */
export function claudeParentReferences(row: ClaudeSessionEntry): string[] {
  return [
    (row as { parentUuid?: unknown }).parentUuid,
    getLogicalParentUuid(row),
  ].filter((ref): ref is string => typeof ref === "string" && ref !== "");
}
function timestamp(row: ClaudeSessionEntry): string {
  return (row as { timestamp?: string }).timestamp ?? "";
}
function compact(row: ClaudeSessionEntry) {
  return (
    row.type === "system" &&
    (row as { subtype?: string }).subtype === "compact_boundary"
  );
}
/** Whether an enqueued input has anything to deliver. */
function hasQueuedContent(content: unknown): boolean {
  return typeof content === "string"
    ? content.trim() !== ""
    : Array.isArray(content) && content.length > 0;
}
/** A conversation row's content blocks, as saved or as `Message`. */
export function claudeContentBlocks(
  row: ClaudeSessionEntry | Message,
): Record<string, unknown>[] {
  const content: unknown =
    row.type === "user" || row.type === "assistant"
      ? row.message?.content
      : undefined;
  return Array.isArray(content)
    ? content.filter(
        (b): b is Record<string, unknown> => !!b && typeof b === "object",
      )
    : [];
}

function taskSnapshotOf(value: unknown): unknown {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)._taskSnapshot
    : undefined;
}
/** Task snapshots come from the whole branch, which one record cannot show. */
function copyTaskSnapshots(message: Message, projected: Message) {
  const targetBlocks = claudeContentBlocks(message);
  for (const [i, source] of claudeContentBlocks(projected).entries()) {
    const target = targetBlocks[i];
    if (!target) continue;
    if (source._taskSnapshot)
      target._taskSnapshot = structuredClone(source._taskSnapshot);
    const inputSnapshot =
      source.type === "tool_use" ? taskSnapshotOf(source.input) : undefined;
    if (inputSnapshot && target.input && typeof target.input === "object")
      target.input = {
        ...target.input,
        _taskSnapshot: structuredClone(inputSnapshot),
      };
  }
  for (const field of ["toolUseResult", "tool_use_result"]) {
    const source = (projected as Record<string, unknown>)[field];
    if (taskSnapshotOf(source))
      (message as Record<string, unknown>)[field] = structuredClone(source);
  }
}

/**
 * Whether a queued input was delivered at or after a window's first row. Its
 * position decides; times serve only when the row it followed is unknown.
 */
export function deliveredFrom(
  first: ClaudeVisibleRef | undefined,
  positionOf: (id: string) => number | undefined,
): (ref: ClaudeVisibleRef) => boolean {
  const start = Date.parse(first ? timestamp(first.raw) : "");
  return ({ raw }) => {
    const { queueDeliveredAt, queueDeliveredAfterId } = raw as {
      queueDeliveredAt?: string;
      queueDeliveredAfterId?: string;
    };
    const after = queueDeliveredAfterId
      ? positionOf(queueDeliveredAfterId)
      : undefined;
    return first && after !== undefined
      ? after >= first.position
      : Date.parse(queueDeliveredAt ?? "") > start;
  };
}
/** Metadata/source offsets own history; decoded payload is retained only for the served window. */
export class ClaudeSourceIndex {
  rows: ClaudeSessionEntry[] = [];
  summaryState = createParseState();
  private provisional?: {
    raw: ClaudeSessionEntry;
    offset: number;
    info: TranscriptLineInfo;
    reduced: ClaudeSessionEntry;
  };
  get provisionalEntry() {
    return this.provisional?.reduced;
  }
  estimatedBytes = 0;
  private projectionBytes = 0;
  private pendingTaskRefs = new Map<string, ClaudeVisibleRef>();
  get retainedBytes() {
    return (
      this.estimatedBytes +
      this.projectionBytes +
      this.rewindBytes +
      (this.provisional?.info.byteLength ?? 0)
    );
  }
  private visible: ClaudeVisibleRef[] = [];
  get projectionVersion() {
    return this.version;
  }

  private boundaries: number[] = [];
  private groupStarts = new Map<string, ClaudeVisibleRef>();
  private byId = new Map<string, ClaudeVisibleRef>();
  private results = new Set<string>();
  private orphans = new Set<string>();
  private toolOwners = new Map<string, string>();
  private taskIds = new Set<string>();
  private activeIds = new Set<string>();
  /**
   * Parents named by a row that no row has supplied yet. A row that arrives
   * with one of these UUIDs changes branches behind the tip, so it is never a
   * linear extension, even as the tip's child or as a progress row.
   */
  private absentParents = new Set<string>();
  private tip?: string;
  private tipTimestamp = "";
  private witnesses: CompactClaudeSummaryNode[] = [];
  private branchCount = 0;
  private turnCount = 0;
  private paginationTurns = 0;
  private rewindKey = "";
  private rewindBytes = 0;
  private dirty = true;
  private requiresCompleteProjection = false;
  private version = 0;
  private sourceGeneration = 0;
  private summaryProjection?: {
    generation: number;
    state: ClaudeSummaryParseState;
  };
  get generation() {
    return this.sourceGeneration;
  }
  private rewindRecords: readonly SessionRewindRecord[] = [];
  private tasks: TaskListAugmenter = createTaskListAugmenter();
  private decoded = new Map<
    ClaudeRecordRef,
    { raw: ClaudeSessionEntry; message: Message }
  >();
  decodedBytes = 0;
  private deliveredQueues: Array<{ time: number; ref: ClaudeVisibleRef }> = [];
  private pendingQueues: Array<{ record: ClaudeRecordRef; position?: number }> =
    [];

  capture(
    raw: ClaudeSessionEntry,
    offset: number,
    info: TranscriptLineInfo,
  ): ClaudeSessionEntry {
    const record: ClaudeRecordRef = {
      offset,
      length: info.byteLength,
      raw: raw,
      realTurn: isRealUserTurn(convertClaudeMessage(raw, 0, new Set())),
      paginationTurn: isPaginationUserTurn(
        convertClaudeMessage(raw, 0, new Set()),
      ),
    };
    const shape: Record<string, unknown> = raw;
    if (
      (shape.uuid != null && typeof shape.uuid !== "string") ||
      (shape.parentUuid != null && typeof shape.parentUuid !== "string") ||
      (shape.timestamp != null && typeof shape.timestamp !== "string")
    )
      this.requiresCompleteProjection = true;
    const reduced = this.skeleton(raw);
    record.raw = reduced;
    Object.defineProperty(reduced, SOURCE, { value: record, enumerable: true });
    if (info.committed) {
      this.provisional = undefined;
      this.commit(record, raw);
    } else this.provisional = { raw, offset, info, reduced };
    return reduced;
  }

  private skeleton(raw: ClaudeSessionEntry): ClaudeSessionEntry {
    const r: Record<string, unknown> = raw;
    const originalContent = getMessageContent(raw);
    const content = (Array.isArray(originalContent) ? originalContent : []).map(
      (value) => {
        if (!value || typeof value !== "object") return "";
        const b = value as Record<string, unknown>;
        if (b.type === "tool_use") {
          const task = b.name === "TaskCreate" || b.name === "TaskUpdate";
          if (task && typeof b.id === "string") {
            if (this.results.has(b.id)) this.requiresCompleteProjection = true;
            this.taskIds.add(b.id);
          }
          const input = b.input as Record<string, unknown> | undefined;
          const command = input?.command;
          const harness =
            b.name === "Bash" &&
            typeof command === "string" &&
            command.length <= 65536 &&
            input?.run_in_background !== true &&
            detectScopedNestedHarnessLaunch(command);
          return task
            ? structuredClone(b)
            : {
                type: b.type,
                id: b.id,
                name: b.name,
                ...(harness
                  ? {
                      input: {
                        command,
                        run_in_background: input?.run_in_background,
                      },
                    }
                  : {}),
              };
        }
        if (b.type === "tool_result")
          return this.taskIds.has(String(b.tool_use_id))
            ? structuredClone(b)
            : {
                type: b.type,
                tool_use_id: b.tool_use_id,
                is_error: b.is_error,
              };
        return { type: b.type };
      },
    );
    return {
      type: raw.type,
      ...Object.fromEntries(
        [
          "uuid",
          "parentUuid",
          "timestamp",
          "subtype",
          "logicalParentUuid",
          "isCompactSummary",
          "isMeta",
          "operation",
          "sessionId",
          "isSidechain",
          "isSynthetic",
          "isReplay",
          "parent_tool_use_id",
        ]
          .filter((k) => k in r)
          .map((k) => [k, r[k]]),
      ),
      ...(getLogicalParentUuid(raw)
        ? { logicalParentUuid: getLogicalParentUuid(raw) }
        : {}),
      ...(content.some((item) => {
        const b = item as Record<string, unknown>;
        return (
          b.type === "tool_result" && this.taskIds.has(String(b.tool_use_id))
        );
      })
        ? {
            toolUseResult: structuredClone(r.toolUseResult),
            tool_use_result: structuredClone(r.tool_use_result),
          }
        : {}),
      ...(raw.type === "queue-operation"
        ? {
            commandUuid: claudeQueueCommandUuid(raw),
            queueContentKey: claudeQueueContentKey(raw),
            content:
              typeof r.content === "string"
                ? r.content.trim()
                  ? "queued"
                  : ""
                : Array.isArray(r.content) && r.content.length
                  ? ["queued"]
                  : [],
          }
        : {}),
      ...(raw.type === "user" || raw.type === "assistant"
        ? {
            message: {
              role: raw.type,
              content,
              // Names the response, whose parts are kept together.
              ...(raw.type === "assistant" ? { id: raw.message?.id } : {}),
            },
          }
        : {}),
    } as ClaudeSessionEntry;
  }
  private commit(record: ClaudeRecordRef, raw: ClaudeSessionEntry) {
    this.version++;
    this.sourceGeneration++;
    const uuid = id(raw);
    const wasKnown = uuid
      ? this.summaryState.nodeMap.has(uuid) ||
        this.summaryState.progressUuids.has(uuid)
      : false;
    const hadTitle = this.summaryState.firstUserTitleCaptured;
    addEntryToState(this.summaryState, raw, this.rows.length);
    if (!hadTitle && this.summaryState.firstUserTitleCaptured) {
      const title = this.summaryState.firstUserTitleContent;
      if (title) {
        this.estimatedBytes += Buffer.byteLength(title);
        this.summaryState.firstUserTitleContent = Buffer.from(title).toString();
      }
    }
    const summaryNode = uuid ? this.summaryState.nodeMap.get(uuid) : undefined;
    if (summaryNode)
      for (const key of ["assistantExcerpt", "awaySummaryExcerpt"] as const) {
        const value = summaryNode[key];
        if (value) summaryNode[key] = Buffer.from(value).toString();
      }
    this.rows.push(record.raw);
    const namedAsParent = this.noteParents(raw);
    this.estimatedBytes +=
      Buffer.byteLength(JSON.stringify(record.raw)) +
      (uuid
        ? Buffer.byteLength(
            JSON.stringify(this.summaryState.nodeMap.get(uuid) ?? {}),
          )
        : 0) +
      384;
    for (const b of claudeContentBlocks(raw))
      if (b.type === "tool_use" && typeof b.id === "string" && uuid)
        this.toolOwners.set(b.id, uuid);
    for (const b of claudeContentBlocks(raw))
      if (b.type === "tool_result" && typeof b.tool_use_id === "string")
        this.results.add(b.tool_use_id);
    if (this.dirty) return;
    if (this.rewindKey !== "[]") {
      this.dirty = true;
      return;
    }
    if (namedAsParent) {
      this.dirty = true;
      return;
    }
    if (raw.type === "progress") return;
    if (
      claudeContentBlocks(raw).some(
        (b) =>
          b.type === "tool_result" &&
          this.toolOwners.has(String(b.tool_use_id)) &&
          !this.activeIds.has(this.toolOwners.get(String(b.tool_use_id))!),
      )
    ) {
      this.dirty = true;
      return;
    }
    if (!uuid) {
      if (raw.type === "queue-operation") this.queue(record);
      return;
    }
    const parent =
      (raw as { parentUuid?: string | null }).parentUuid ??
      getLogicalParentUuid(raw);
    if (wasKnown || parent !== this.tip || timestamp(raw) < this.tipTimestamp) {
      this.dirty = true;
      return;
    }
    this.tip = uuid;
    this.tipTimestamp = timestamp(raw);
    this.activeIds.add(uuid);
    const node = this.summaryState.nodeMap.get(uuid)!;
    this.witnesses = condenseClaudeSummary([...this.witnesses, node]);
    if (raw.type === "user" || raw.type === "assistant") this.branchCount++;
    for (const b of claudeContentBlocks(raw)) {
      if (
        b.type === "tool_use" &&
        typeof b.id === "string" &&
        !this.results.has(b.id)
      )
        this.orphans.add(b.id);
      if (b.type === "tool_result" && typeof b.tool_use_id === "string")
        this.orphans.delete(b.tool_use_id);
    }
    this.appendVisible(record.raw);
  }
  /**
   * Track which named parents are still absent, once `raw` is among the known
   * rows. Returns whether an earlier row had named `raw` as its parent.
   */
  private noteParents(raw: ClaudeSessionEntry): boolean {
    const uuid = id(raw);
    const named = !!uuid && this.absentParents.delete(uuid);
    for (const ref of claudeParentReferences(raw))
      if (
        !this.summaryState.nodeMap.has(ref) &&
        !this.summaryState.progressUuids.has(ref)
      )
        this.absentParents.add(ref);
    return named;
  }
  private appendVisible(raw: ClaudeSessionEntry) {
    const record = (raw as IndexedRow)[SOURCE];
    const ref: ClaudeVisibleRef = {
      raw,
      record,
      position: this.visible.length,
      turnPrefix: this.turnCount,
    };
    if (record?.realTurn) ref.turn = ++this.turnCount;
    ref.turnPrefix = this.turnCount;
    if (
      record?.paginationTurn &&
      typeof (raw as { rewoundGroupId?: unknown }).rewoundGroupId !== "string"
    )
      this.paginationTurns++;
    this.visible.push(ref);
    const { queueDeliveredAt } = raw as { queueDeliveredAt?: unknown };
    if (typeof queueDeliveredAt === "string")
      this.deliveredQueues.push({ time: Date.parse(queueDeliveredAt), ref });
    const group = (raw as { rewoundGroupId?: string }).rewoundGroupId;
    if (group && !this.groupStarts.has(group)) this.groupStarts.set(group, ref);
    this.remember(ref);
    const normalized = structuredClone(
      convertClaudeMessage(raw, ref.position, new Set()),
    );
    ref.projected = normalized;
    const affected = claudeContentBlocks(raw)
      .filter((b) => b.type === "tool_result")
      .map((b) => this.pendingTaskRefs.get(String(b.tool_use_id)))
      .filter((r): r is ClaudeVisibleRef => !!r);
    this.tasks.processMessage(normalized as Record<string, unknown>);
    const charge = (r: ClaudeVisibleRef) => {
      const next = Buffer.byteLength(JSON.stringify(r.projected));
      this.projectionBytes += next - (r.projectionCharge ?? 0);
      r.projectionCharge = next;
    };
    charge(ref);
    for (const r of affected) {
      charge(r);
    }
    for (const b of claudeContentBlocks(raw)) {
      if (
        b.type === "tool_use" &&
        (b.name === "TaskCreate" || b.name === "TaskUpdate")
      )
        this.pendingTaskRefs.set(String(b.id), ref);
      if (b.type === "tool_result")
        this.pendingTaskRefs.delete(String(b.tool_use_id));
    }
  }
  private remember(ref: ClaudeVisibleRef) {
    const uuid = id(ref.raw);
    if (uuid) this.byId.set(uuid, ref);
    else if (ref.raw.type === "queue-operation")
      this.byId.set(
        `queue-operation-${ref.position}-${timestamp(ref.raw)}`,
        ref,
      );
    if (compact(ref.raw)) this.boundaries.push(ref.position);
  }
  /** Makes room for a row delivered at `position`. */
  private shiftVisibleFrom(position: number, addsRealTurn: boolean) {
    for (let i = position; i < this.visible.length; i++) {
      const old = this.visible[i]!;
      if (old.raw.type === "queue-operation")
        this.byId.delete(
          `queue-operation-${old.position}-${timestamp(old.raw)}`,
        );
      old.position++;
      if (addsRealTurn) {
        old.turnPrefix++;
        if (old.turn !== undefined) old.turn++;
      }
      if (old.raw.type === "queue-operation")
        this.byId.set(
          `queue-operation-${old.position}-${timestamp(old.raw)}`,
          old,
        );
    }
  }
  private shiftBoundariesFrom(position: number) {
    let lo = 0,
      hi = this.boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.boundaries[mid]! < position) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.boundaries.length; i++) this.boundaries[i]!++;
  }
  private queue(record: ClaudeRecordRef) {
    const raw = record.raw;
    if (raw.type !== "queue-operation") return;
    if (raw.operation === "enqueue") {
      if (hasQueuedContent(raw.content))
        this.pendingQueues.push({ record, position: this.visible.length });
    } else if (
      (raw.operation === "remove" || raw.operation === "dequeue") &&
      this.pendingQueues.length
    ) {
      const pending = takePendingClaudeQueue(
        this.pendingQueues,
        raw,
        (entry) => entry.record.raw,
      )!;
      if (raw.operation === "dequeue") return;
      const position = pending.position;
      if (position === undefined || this.visible.length - position > 256) {
        this.dirty = true;
        return;
      }
      const queued = stampClaudeQueueDelivery(
        pending.record.raw,
        raw,
        this.tip,
        this.rows.length - 1,
      );
      const ref: ClaudeVisibleRef = {
        raw: queued,
        record: pending.record,
        position,
        turnPrefix:
          (this.visible[position - 1]?.turnPrefix ?? 0) +
          (pending.record.realTurn ? 1 : 0),
        projected: convertClaudeMessage(queued, position, new Set()),
      };
      if (pending.record.paginationTurn) this.paginationTurns++;
      if (pending.record.realTurn) {
        ref.turn = ref.turnPrefix;
        this.turnCount++;
      }
      this.shiftVisibleFrom(position, pending.record.realTurn);
      this.visible.splice(position, 0, ref);
      this.remember(ref);
      this.shiftBoundariesFrom(position);
      for (const queued of this.pendingQueues)
        if (
          queued.position !== undefined &&
          queued.record.offset > pending.record.offset
        )
          queued.position++;
      const time = Date.parse(timestamp(raw));
      if (Number.isFinite(time)) {
        let at = this.deliveredQueues.length;
        while (at > 0 && this.deliveredQueues[at - 1]!.time > time) at--;
        this.deliveredQueues.splice(at, 0, { time, ref });
      }
      this.projectionBytes += Buffer.byteLength(JSON.stringify(ref.projected));
    }
  }
  prepare(records: readonly SessionRewindRecord[] = this.rewindRecords) {
    const key = JSON.stringify(records);
    if (!this.dirty && this.rewindKey === key) return;
    this.rewindKey = key;
    this.rewindBytes = Buffer.byteLength(key) * 2 + records.length * 256;
    this.rewindRecords = records;
    this.version++;
    const dag = buildDag(this.rows);
    this.tip = dag.tip?.uuid;
    this.tipTimestamp = dag.tip ? timestamp(dag.tip.raw) : "";
    this.activeIds = dag.activeBranchUuids;
    const branch = dag.activeBranch
      .map((n) => this.summaryState.nodeMap.get(n.uuid))
      .filter((n): n is CompactClaudeSummaryNode => !!n);
    this.branchCount = branch.filter(
      (n) => n.type === "user" || n.type === "assistant",
    ).length;
    this.witnesses = condenseClaudeSummary(branch);
    this.deliveredQueues = [];
    this.visible = [];
    this.boundaries = [];
    this.byId.clear();
    this.groupStarts.clear();
    this.turnCount = 0;
    this.paginationTurns = 0;
    this.tasks = createTaskListAugmenter();
    this.projectionBytes = 0;
    this.pendingTaskRefs.clear();
    const projected = collectVisibleClaudeEntries(this.rows, {
      rewindRecords: records,
    });
    this.orphans = projected.orphanedToolUses;
    for (const raw of projected.entries) this.appendVisible(raw);
    this.decoded.clear();
    this.decodedBytes = 0;
    this.pendingQueues = [];
    for (const row of this.rows) {
      if (row.type !== "queue-operation") continue;
      const record = (row as IndexedRow)[SOURCE]!;
      if (row.operation === "enqueue") {
        if (hasQueuedContent((row as { content?: unknown }).content))
          this.pendingQueues.push({ record });
      } else if (row.operation === "remove" || row.operation === "dequeue") {
        takePendingClaudeQueue(
          this.pendingQueues,
          row,
          (entry) => entry.record.raw,
        );
      }
    }
    this.deliveredQueues = this.deliveredQueues
      .filter((q) => Number.isFinite(q.time))
      .sort((a, b) => a.time - b.time);
    this.dirty = false;
  }
  /** Compact facts only; never historical text/media/tool output. */
  *sourceRecords(from = 0): Generator<ClaudeStoredRecord> {
    for (let ordinal = from; ordinal < this.rows.length; ordinal++) {
      const raw = this.rows[ordinal]!;
      const record = (raw as IndexedRow)[SOURCE]!;
      yield {
        ordinal,
        record,
        node: id(raw) ? this.summaryState.nodeMap.get(id(raw)!) : undefined,
      };
    }
  }
  *visibleRecords(): Generator<ClaudeVisibleRef> {
    yield* this.visible;
  }
  isOrphanTool(tool: string) {
    return this.orphans.has(tool);
  }
  orphanTools(): Iterable<string> {
    return this.orphans;
  }
  setOrphanTools(tools: Iterable<string>) {
    this.orphans = new Set(tools);
  }
  durableState(): ClaudeDurableState {
    this.prepare();
    return {
      firstTimestamp: this.summaryState.firstTimestamp,
      firstUserTitleContent: this.summaryState.firstUserTitleContent,
      firstUserTitleCaptured: this.summaryState.firstUserTitleCaptured,
      metrics: this.summaryState.metrics,
      requiresCompleteProjection: this.requiresCompleteProjection,
      estimatedBytes: this.estimatedBytes,
      rewindRecords: this.rewindRecords,
      witnesses: this.witnesses,
      branchCount: this.branchCount,
      visibleCount: this.visible.length,
      compactionCount: this.boundaries.length,
      userTurns: this.paginationTurns,
      continuation: {
        tip: this.tip,
        tipTimestamp: this.tipTimestamp,
        realTurns: this.turnCount,
        rewindsClosed: this.rewindRecords.every(
          (r) =>
            !!r.droppedThroughMessageId &&
            this.summaryState.nodeMap.has(r.droppedThroughMessageId) &&
            this.summaryState.nodeMap.has(r.cutMessageId),
        ),
      },
    };
  }
  rebuildProjection() {
    this.dirty = true;
  }
  durableUnsupported() {
    return this.requiresCompleteProjection;
  }
  *nodeFacts(): Generator<{ uuid: string } & ClaudeNodeFact> {
    for (const raw of this.rows) {
      const uuid = id(raw);
      if (uuid) yield { uuid, active: this.activeIds.has(uuid) };
    }
    for (const uuid of this.absentParents)
      yield { uuid, active: false, absent: true };
  }
  /**
   * The tip `buildDag` selects over these rows, or null when it selects none.
   * Undefined when this index cannot certify that they agree.
   */
  certifiedTip(): string | null | undefined {
    if (this.requiresCompleteProjection) return undefined;
    this.prepare();
    return this.tip ?? null;
  }
  /** Whether a known row is on the current branch; undefined if unknown. */
  isOnCurrentBranch(uuid: string): boolean | undefined {
    return this.summaryState.nodeMap.has(uuid) ||
      this.summaryState.progressUuids.has(uuid)
      ? this.activeIds.has(uuid)
      : undefined;
  }
  *toolFacts(): Generator<ClaudeToolFact> {
    for (const [tool, owner] of this.toolOwners)
      yield {
        tool,
        owner,
        hasResult: this.results.has(tool),
        task: this.taskIds.has(tool),
      };
    for (const tool of this.results)
      if (!this.toolOwners.has(tool))
        yield { tool, hasResult: true, task: this.taskIds.has(tool) };
  }
  *queuedFacts() {
    for (const pending of this.pendingQueues)
      yield { record: pending.record, position: pending.position };
  }
  durableTasks(): ClaudeTaskCheckpoint {
    return {
      state: this.tasks.checkpoint(),
      refs: [...this.pendingTaskRefs].flatMap(([key, ref]) =>
        ref.record ? [[key, ref.record.offset] as [string, number]] : [],
      ),
    };
  }
  static appendDecoder(
    state: ClaudeDurableState,
    tasks: Iterable<string>,
    results: Iterable<string>,
  ) {
    const index = new ClaudeSourceIndex();
    Object.assign(index.summaryState, {
      firstTimestamp: state.firstTimestamp,
      firstUserTitleContent: state.firstUserTitleContent,
      firstUserTitleCaptured: state.firstUserTitleCaptured,
      metrics: { ...state.metrics },
    });
    index.taskIds = new Set(tasks);
    index.results = new Set(results);
    return index;
  }
  static restore(
    state: ClaudeDurableState,
    records: Iterable<ClaudeStoredRecord>,
  ): ClaudeSourceIndex {
    const index = new ClaudeSourceIndex();
    Object.assign(index.summaryState, {
      firstTimestamp: state.firstTimestamp,
      firstUserTitleContent: state.firstUserTitleContent,
      firstUserTitleCaptured: state.firstUserTitleCaptured,
      metrics: { ...state.metrics },
    });
    index.requiresCompleteProjection = state.requiresCompleteProjection;
    index.estimatedBytes = state.estimatedBytes;
    index.rewindRecords = state.rewindRecords;
    for (const { record, node } of records) {
      Object.defineProperty(record.raw, SOURCE, {
        value: record,
        enumerable: true,
      });
      index.rows.push(record.raw);
      const uuid = id(record.raw);
      if (uuid && record.raw.type === "progress")
        index.summaryState.progressUuids.add(uuid);
      if (node) index.summaryState.nodeMap.set(node.uuid, node);
      for (const b of claudeContentBlocks(record.raw)) {
        if (b.type === "tool_use" && typeof b.id === "string") {
          if (uuid) index.toolOwners.set(b.id, uuid);
          if (b.name === "TaskCreate" || b.name === "TaskUpdate")
            index.taskIds.add(b.id);
        }
        if (b.type === "tool_result" && typeof b.tool_use_id === "string")
          index.results.add(b.tool_use_id);
      }
      index.noteParents(record.raw);
    }
    index.sourceGeneration = index.rows.length;
    index.prepare();
    return index;
  }
  clearProvisional() {
    this.provisional = undefined;
  }
  view(): ClaudeSourceIndex {
    if (!this.provisional) {
      this.prepare();
      return this;
    }
    const copy = new ClaudeSourceIndex();
    copy.rows = this.rows.slice();
    copy.summaryState = cloneParseState(this.summaryState);
    copy.taskIds = new Set(this.taskIds);
    copy.results = new Set(this.results);
    copy.toolOwners = new Map(this.toolOwners);
    copy.absentParents = new Set(this.absentParents);
    copy.estimatedBytes = this.estimatedBytes;
    copy.requiresCompleteProjection = this.requiresCompleteProjection;
    copy.capture(this.provisional.raw, this.provisional.offset, {
      ...this.provisional.info,
      committed: true,
    });
    copy.prepare();
    return copy;
  }
  summary(): ClaudeSummaryParseState {
    if (this.summaryProjection?.generation === this.sourceGeneration)
      return this.summaryProjection.state;
    const state = projectedClaudeSummary(
      this.summaryState,
      this.witnesses,
      this.branchCount,
    );
    this.summaryProjection = { generation: this.sourceGeneration, state };
    return state;
  }

  /** Select by the globally projected order, never by physical last-marker alone. */
  async window(
    filePath: string,
    request: {
      compactions: number;
      generation: number;
      afterMessageId?: string;
      beforeMessageId?: string;
      includeLateDeliveries?: boolean;
      rewindRecords?: readonly SessionRewindRecord[];
      maxBytes?: number;
      fence?: TranscriptAppendFence;
    },
  ) {
    const {
      compactions: count,
      generation,
      afterMessageId: after,
      beforeMessageId: before,
      rewindRecords: records = [],
      maxBytes = 192 * 1024 ** 2,
      fence,
    } = request;
    if (generation !== this.sourceGeneration)
      throw new ClaudeProjectionChangedError(
        "Claude source generation changed before window selection",
      );
    if (this.requiresCompleteProjection) return null;
    this.prepare(records);
    const end = before
      ? (this.byId.get(before)?.position ?? 0)
      : this.visible.length;
    let boundaryEnd = this.boundaries.length;
    if (before) {
      let lo = 0,
        hi = boundaryEnd;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.boundaries[mid]! < end) lo = mid + 1;
        else hi = mid;
      }
      boundaryEnd = lo;
    }
    let start =
      boundaryEnd >= count ? this.boundaries[boundaryEnd - count]! : 0;
    let omitted = boundaryEnd >= count;
    if (!after) {
      let group = (
        this.visible[start]?.raw as { rewoundGroupId?: string } | undefined
      )?.rewoundGroupId;
      const seen = new Set<string>();
      while (group && !seen.has(group)) {
        seen.add(group);
        const first = this.groupStarts.get(group);
        if (!first) break;
        start = Math.min(start, first.position);
        group = (first.raw as { rewoundParentGroupId?: string })
          .rewoundParentGroupId;
      }
    }
    if (after) {
      const anchor = this.byId.get(after);
      if (anchor) {
        start = anchor.position;
        omitted = start > 0;
      } else {
        start = 0;
        omitted = false;
      }
    }
    const totals = {
      messages: this.visible.length,
      compactions: boundaryEnd,
      userTurns: this.paginationTurns,
    };
    let selected = this.visible.slice(start, end);
    if (after) {
      const anchor = this.byId.get(after);
      if (anchor) {
        const at = Date.parse(timestamp(anchor.raw));
        let lo = 0,
          hi = this.deliveredQueues.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (this.deliveredQueues[mid]!.time <= at) lo = mid + 1;
          else hi = mid;
        }
        const late = Number.isFinite(at)
          ? this.deliveredQueues
              .slice(lo)
              .filter((q) => q.ref.position < anchor.position)
              .map((q) => q.ref)
              .sort((a, b) => a.position - b.position)
          : [];
        selected = [...late, ...selected];
      }
    } else if (request.includeLateDeliveries && !before) {
      const late = deliveredFrom(
        this.visible[start],
        (id) => this.byId.get(id)?.position,
      );
      selected = [
        ...this.visible
          .slice(0, start)
          .filter((ref) => ref.raw.type === "queue-operation" && late(ref)),
        ...selected,
      ];
    }
    if (
      this.retainedBytes +
        selected.reduce((n, r) => n + (r.record?.length ?? 0), 0) >
      maxBytes
    )
      return null;
    return this.hydrateSelection(filePath, selected, totals, {
      omitted,
      end,
      boundaryEnd,
      maxBytes,
      fence,
    });
  }

  private keepDecoded(keep: ReadonlySet<ClaudeRecordRef>) {
    for (const key of this.decoded.keys())
      if (!keep.has(key)) {
        this.decodedBytes -= key.length;
        this.decoded.delete(key);
      }
  }

  /** Reads a record's row and message from the file and keeps them decoded. */
  private async decodeRecord(
    filePath: string,
    record: ClaudeRecordRef,
    position: number,
    read: TranscriptRangeRead,
  ): Promise<{ raw: ClaudeSessionEntry; message: Message }> {
    const bytes = await read(filePath, record.offset, record.length);
    if (bytes.length !== record.length)
      throw new Error("Claude source changed during indexed hydration");
    const raw = JSON.parse(bytes.toString("utf8").trim()) as ClaudeSessionEntry;
    const message = convertClaudeMessage(raw, position, new Set());
    if (!this.decoded.has(record)) this.decodedBytes += record.length;
    this.decoded.set(record, { raw, message });
    return { raw, message };
  }

  /** A copy of the message with what the visible projection knows of it. */
  private presentVisible(ref: ClaudeVisibleRef, decoded: Message): Message {
    const overlay: Record<string, unknown> = ref.raw;
    const orphaned = claudeContentBlocks(ref.raw)
      .filter((b) => b.type === "tool_use" && this.orphans.has(String(b.id)))
      .map((b) => String(b.id));
    const message = structuredClone(decoded);
    delete message.orphanedToolUseIds;
    if (orphaned.length) message.orphanedToolUseIds = orphaned;
    if (ref.turn !== undefined) message.turnIndex = ref.turn;
    for (const key of [
      "queueDeliveredAt",
      "queueDeliveredAfterId",
      "queueDeliveredOrder",
      "commandUuid",
      "rewoundGroupId",
      "rewoundParentGroupId",
    ])
      if (key in overlay)
        (message as Record<string, unknown>)[key] = overlay[key];
    // Queue IDs depend on their position in the complete visible sequence.
    if (ref.raw.type === "queue-operation") {
      message.id = `queue-operation-${ref.position}-${timestamp(ref.raw)}`;
      const commandUuid = claudeQueueCommandUuid(ref.raw);
      message.inputMessageIds = commandUuid ? [commandUuid] : undefined;
    }
    if (ref.projected) copyTaskSnapshots(message, ref.projected);
    return message;
  }

  /** Shared payload hydration for in-memory and SQL-selected logical windows. */
  async hydrateSelection(
    filePath: string,
    selected: ClaudeVisibleRef[],
    totals: { messages: number; compactions: number; userTurns: number },
    selection: {
      omitted: boolean;
      end: number;
      boundaryEnd: number;
      maxBytes: number;
      fence?: TranscriptAppendFence;
    },
  ) {
    const { omitted, end, boundaryEnd, fence } = selection;
    const version = this.version;
    const handle = await open(filePath, "r").catch((error) => {
      if (fence && (error as NodeJS.ErrnoException).code === "ENOENT")
        throw new TranscriptAppendMismatchError(
          "Claude source disappeared before hydration",
          { cause: error },
        );
      throw error;
    });
    const read = async (_path: string, offset: number, length: number) => {
      const bytes = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const result = await handle.read(
          bytes,
          filled,
          length - filled,
          offset + filled,
        );
        if (!result.bytesRead) break;
        filled += result.bytesRead;
      }
      return bytes.subarray(0, filled);
    };
    const valid = async () =>
      !fence || isTranscriptPrefix(read, filePath, fence, await stat(filePath));
    const messages: Message[] = [],
      entries: ClaudeSessionEntry[] = [];
    const keep = new Set(
      selected
        .map((ref) => ref.record)
        .filter((r): r is ClaudeRecordRef => !!r),
    );
    this.keepDecoded(keep);
    try {
      if (!(await valid()))
        throw new TranscriptAppendMismatchError(
          "Claude source changed before hydration",
        );
      for (const ref of selected) {
        if (ref.record) keep.add(ref.record);
        const { raw, message: decoded } = ref.record
          ? (this.decoded.get(ref.record) ??
            (await this.decodeRecord(filePath, ref.record, ref.position, read)))
          : {
              raw: ref.raw,
              message: convertClaudeMessage(ref.raw, ref.position, new Set()),
            };
        messages.push(this.presentVisible(ref, decoded));
        entries.push(raw);
      }
      if (!(await valid()))
        throw new TranscriptAppendMismatchError(
          "Claude source changed during hydration",
        );
      if (this.version !== version)
        throw new ClaudeProjectionChangedError(
          "Claude projection changed during hydration",
        );
    } catch (error) {
      if (fence && !(await valid().catch(() => false)))
        throw new TranscriptAppendMismatchError(
          "Claude source changed during hydration",
          { cause: error },
        );
      throw error;
    } finally {
      await handle.close();
    }
    this.keepDecoded(keep);
    return {
      messages,
      entries,
      omitted,
      startByte: selected[0]?.record?.offset ?? 0,
      end,
      compactBoundaries: boundaryEnd,
      totals,
    };
  }
}

export interface ClaudeStoredRecord {
  ordinal: number;
  record: ClaudeRecordRef;
  node?: CompactClaudeSummaryNode;
}
export interface ClaudeDurableState {
  firstTimestamp?: string;
  firstUserTitleContent?: string;
  firstUserTitleCaptured: boolean;
  metrics: ClaudeSummaryParseState["metrics"];
  requiresCompleteProjection: boolean;
  estimatedBytes: number;
  rewindRecords: readonly SessionRewindRecord[];
  witnesses: CompactClaudeSummaryNode[];
  branchCount: number;
  visibleCount: number;
  compactionCount: number;
  userTurns: number;
  continuation?: {
    tip?: string;
    tipTimestamp: string;
    realTurns: number;
    rewindsClosed?: boolean;
  };
}
export interface ClaudeNodeFact {
  active: boolean;
  /** Named as a parent by an earlier row; no row with this UUID exists yet. */
  absent?: true;
}
export interface ClaudeToolFact {
  tool: string;
  owner?: string;
  hasResult: boolean;
  task: boolean;
}
export interface ClaudeTaskCheckpoint {
  state: import("../augments/task-list-augments.js").TaskListCheckpoint;
  refs: Array<[string, number]>;
}
