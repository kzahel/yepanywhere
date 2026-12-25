import {
  getLogicalParentUuid,
  type ClaudeSessionEntry,
} from "@yep-anywhere/shared";
import { createTaskListAugmenter } from "../augments/task-list-augments.js";
import {
  convertClaudeMessage,
  stampClaudeQueueDelivery,
} from "./claude-message-conversion.js";
import { condenseClaudeSummary } from "./claude-index-summary.js";
import {
  claudeContentBlocks,
  claudeParentReferences,
  ClaudeSourceIndex,
  type ClaudeDurableState,
  type ClaudeNodeFact,
  type ClaudeStoredRecord,
  type ClaudeToolFact,
  type ClaudeTaskCheckpoint,
  type ClaudeRecordRef,
  type ClaudeVisibleRef,
} from "./claude-source-index.js";
import type { TranscriptLineInfo } from "./transcript-ingestion.js";

export interface ClaudeAppendRow {
  raw: ClaudeSessionEntry;
  offset: number;
  info: TranscriptLineInfo;
}
interface ClaudeQueuedFact {
  record: ClaudeRecordRef;
  position?: number;
}
export interface ClaudeWriterFacts {
  node(uuid: string): ClaudeNodeFact | undefined;
  tool(id: string): ClaudeToolFact | undefined;
  tasks(): ClaudeTaskCheckpoint | undefined;
  byOffset(offset: number): ClaudeVisibleRef | undefined;
  at(position: number): ClaudeVisibleRef | undefined;
  suffix(position: number): ClaudeVisibleRef[];
  firstQueue(afterOffset: number): ClaudeQueuedFact | undefined;
}
export interface ClaudeLinearUpdate {
  state: ClaudeDurableState;
  records: ClaudeStoredRecord[];
  visible: ClaudeVisibleRef[];
  nodes: Map<string, ClaudeNodeFact>;
  tools: Map<string, ClaudeToolFact>;
  orphans: Map<string, boolean>;
  tasks?: ClaudeTaskCheckpoint;
  queued: ClaudeQueuedFact[];
  dequeued: number[];
  replaceFrom?: number;
}
const uuid = (raw: ClaudeSessionEntry) => (raw as { uuid?: string }).uuid;
const stamp = (raw: ClaudeSessionEntry) =>
  (raw as { timestamp?: string }).timestamp ?? "";
type ContentBlock = ReturnType<typeof claudeContentBlocks>[number];
type QueueOperation = Extract<ClaudeSessionEntry, { type: "queue-operation" }>;
type QueueRemoval = Extract<QueueOperation, { operation: "remove" }>;
const isToolResult = (
  b: ContentBlock,
): b is ContentBlock & { tool_use_id: string } =>
  b.type === "tool_result" && typeof b.tool_use_id === "string";
const isToolUse = (b: ContentBlock): b is ContentBlock & { id: string } =>
  b.type === "tool_use" && typeof b.id === "string";
const isTaskCall = (b: ContentBlock) =>
  b.name === "TaskCreate" || b.name === "TaskUpdate";

/** The delta one append stages. No saved fact changes until it is published. */
class ClaudeLinearAppend {
  private readonly next;
  private readonly continuation;
  private readonly nodes = new Map<string, ClaudeNodeFact>();
  private readonly tools = new Map<string, ClaudeToolFact>();
  private readonly orphans = new Map<string, boolean>();
  private readonly incomingResults = new Set<string>();
  private readonly decoder;
  private readonly visible = new Map<number, ClaudeVisibleRef>();
  private readonly records: ClaudeStoredRecord[] = [];
  private readonly queued: ClaudeQueuedFact[] = [];
  private readonly dequeued: number[] = [];
  private queueCursor = -1;
  private replaceFrom: number | undefined;
  private tasks: ReturnType<typeof createTaskListAugmenter> | undefined;
  private taskRefs: Map<string, number> | undefined;
  private unsupportedTask = false;
  private readonly pendingHolders = new Map<number, ClaudeVisibleRef>();
  private nodeCount: number;

  constructor(
    state: ClaudeDurableState,
    continuation: NonNullable<ClaudeDurableState["continuation"]>,
    private readonly sourceCount: number,
    rows: ClaudeAppendRow[],
    private readonly facts: ClaudeWriterFacts,
  ) {
    this.next = {
      ...state,
      metrics: { ...state.metrics },
      continuation: { ...continuation },
    };
    this.continuation = this.next.continuation;
    this.nodeCount = this.next.metrics.nodeCount;
    const taskIds = new Set<string>(),
      results = new Set<string>();
    for (const { raw } of rows)
      for (const b of claudeContentBlocks(raw)) {
        if (isToolResult(b)) {
          this.incomingResults.add(b.tool_use_id);
          if (this.tool(b.tool_use_id)?.task) taskIds.add(b.tool_use_id);
        }
        if (isToolUse(b) && this.tool(b.id)?.hasResult) results.add(b.id);
      }
    this.decoder = ClaudeSourceIndex.appendDecoder(this.next, taskIds, results);
  }

  private node(id: string) {
    return this.nodes.get(id) ?? this.facts.node(id);
  }
  private tool(id: string) {
    return this.tools.get(id) ?? this.facts.tool(id);
  }

  /** False when this row needs the complete projection instead. */
  append(candidate: ClaudeAppendRow): boolean {
    const raw = candidate.raw,
      id = uuid(raw),
      blocks = claudeContentBlocks(raw);
    if (!candidate.info.committed) return false;
    const known = id ? this.node(id) : undefined;
    if (!this.extendsTip(raw, id, known, blocks)) return false;
    const stored = this.store(candidate);
    if (this.decoder.durableUnsupported()) return false;
    this.stageNodes(raw, id, known);
    this.stageTools(id, blocks);
    if (raw.type === "progress") return true;
    if (id) return this.appendVisible(raw, id, blocks, stored);
    return raw.type !== "queue-operation" || this.appendQueue(raw, stored);
  }

  private extendsTip(
    raw: ClaudeSessionEntry,
    id: string | undefined,
    known: ClaudeNodeFact | undefined,
    blocks: ContentBlock[],
  ): boolean {
    // An earlier row names this one as its parent, so branches behind the tip
    // change too, even when this is the tip's child or a progress row.
    if (known?.absent) return false;
    if (
      !id &&
      raw.type !== "progress" &&
      blocks.some((b) => b.type === "tool_use" || b.type === "tool_result")
    )
      return false;
    if (
      raw.type !== "progress" &&
      id &&
      (known ||
        ((raw as { parentUuid?: string | null }).parentUuid ??
          getLogicalParentUuid(raw)) !== this.continuation.tip ||
        stamp(raw) < this.continuation.tipTimestamp)
    )
      return false;
    for (const b of blocks)
      if (isToolResult(b)) {
        const owner = this.tool(b.tool_use_id)?.owner;
        if (owner && !this.node(owner)?.active) return false;
      }
    return true;
  }

  private store(candidate: ClaudeAppendRow): ClaudeStoredRecord {
    const { decoder } = this;
    decoder.capture(candidate.raw, candidate.offset, candidate.info);
    const stored = decoder.sourceRecords(decoder.rows.length - 1).next().value!;
    stored.ordinal = this.sourceCount + this.records.length;
    if (stored.node) stored.node.lineIndex = stored.ordinal;
    this.records.push(stored);
    return stored;
  }

  private stageNodes(
    raw: ClaudeSessionEntry,
    id: string | undefined,
    known: ClaudeNodeFact | undefined,
  ): void {
    if (id) {
      if (raw.type !== "progress") {
        this.nodes.set(id, { active: true });
        this.nodeCount++;
      } else this.nodes.set(id, { active: known?.active ?? false });
    }
    for (const ref of claudeParentReferences(raw))
      if (ref !== this.continuation.tip && !this.node(ref))
        this.nodes.set(ref, { active: false, absent: true });
  }

  private stageTools(id: string | undefined, blocks: ContentBlock[]): void {
    for (const b of blocks) {
      if (isToolUse(b) && id) {
        const old = this.tool(b.id);
        this.tools.set(b.id, {
          tool: b.id,
          owner: id,
          hasResult: old?.hasResult ?? false,
          task: !!old?.task || isTaskCall(b),
        });
      }
      if (isToolResult(b)) {
        const old = this.tool(b.tool_use_id);
        this.tools.set(b.tool_use_id, {
          ...old,
          tool: b.tool_use_id,
          hasResult: true,
          task: old?.task ?? false,
        });
      }
    }
  }

  private appendQueue(
    raw: QueueOperation,
    stored: ClaudeStoredRecord,
  ): boolean {
    if (raw.operation === "enqueue") {
      const c = (stored.record.raw as { content?: unknown }).content;
      if ((typeof c === "string" && c.trim()) || (Array.isArray(c) && c.length))
        this.queued.push({
          record: stored.record,
          position: this.next.visibleCount,
        });
      return true;
    }
    if (raw.operation !== "remove" && raw.operation !== "dequeue") return true;
    const persistent = this.facts.firstQueue(this.queueCursor),
      pending = persistent ?? this.queued.find(this.isQueued);
    if (!pending) return true;
    this.queueCursor = pending.record.offset;
    this.dequeued.push(pending.record.offset);
    if (raw.operation === "dequeue") return true;
    // Multiple pending enqueues need content-based pairing and may need
    // their saved insertion positions shifted by the full projection.
    if (
      (persistent && this.facts.firstQueue(this.queueCursor)) ||
      this.queued.some(this.isQueued)
    )
      return false;
    if (
      pending.position === undefined ||
      this.next.visibleCount - pending.position > 256
    )
      return false;
    this.deliver(pending.record, pending.position, raw, stored.ordinal);
    return true;
  }

  private readonly isQueued = (q: ClaudeQueuedFact) =>
    !this.dequeued.includes(q.record.offset);

  /** Insert a delivered input where it was enqueued, shifting later rows. */
  private deliver(
    record: ClaudeRecordRef,
    position: number,
    raw: QueueRemoval,
    ordinal: number,
  ): void {
    const { visible, continuation, next } = this;
    const suffix = this.facts.suffix(position);
    // Point rows changed earlier in this append supersede their saved form.
    const shifted = new Map(
      suffix.map((r) => [r.position, visible.get(r.position) ?? r]),
    );
    for (const [p, r] of visible) if (p >= position) shifted.set(p, r);
    const previous = visible.get(position - 1) ?? this.facts.at(position - 1);
    for (const ref of [...shifted.values()].sort(
      (a, b) => b.position - a.position,
    )) {
      visible.delete(ref.position);
      ref.position++;
      if (record.realTurn) {
        ref.turnPrefix++;
        if (ref.turn !== undefined) ref.turn++;
      }
      visible.set(ref.position, ref);
    }
    const delivered = stampClaudeQueueDelivery(
      record.raw,
      raw,
      continuation.tip,
      ordinal,
    );
    const ref: ClaudeVisibleRef = {
      raw: delivered,
      record,
      position,
      turnPrefix: (previous?.turnPrefix ?? 0) + (record.realTurn ? 1 : 0),
      projected: convertClaudeMessage(delivered, position, new Set()),
    };
    if (record.realTurn) {
      ref.turn = ref.turnPrefix;
      continuation.realTurns++;
    }
    if (record.paginationTurn) next.userTurns++;
    visible.set(position, ref);
    next.visibleCount++;
    this.replaceFrom = Math.min(this.replaceFrom ?? position, position);
  }

  private appendVisible(
    raw: ClaudeSessionEntry,
    id: string,
    blocks: ContentBlock[],
    stored: ClaudeStoredRecord,
  ): boolean {
    const { continuation, next } = this;
    continuation.tip = id;
    continuation.tipTimestamp = stamp(raw);
    if (stored.node)
      next.witnesses = condenseClaudeSummary([...next.witnesses, stored.node]);
    if (raw.type === "user" || raw.type === "assistant") next.branchCount++;
    for (const b of blocks) {
      if (isToolUse(b)) this.orphans.set(b.id, !this.tool(b.id)?.hasResult);
      if (isToolResult(b)) this.orphans.set(b.tool_use_id, false);
    }
    const position = next.visibleCount++;
    const ref: ClaudeVisibleRef = {
      raw: stored.record.raw,
      record: stored.record,
      position,
      turnPrefix: continuation.realTurns,
    };
    if (stored.record.realTurn) ref.turn = ++continuation.realTurns;
    ref.turnPrefix = continuation.realTurns;
    if (stored.record.paginationTurn) next.userTurns++;
    if (
      raw.type === "system" &&
      (raw as { subtype?: string }).subtype === "compact_boundary"
    )
      next.compactionCount++;
    const projected = structuredClone(
      convertClaudeMessage(stored.record.raw, position, new Set()),
    );
    ref.projected = projected;
    if (!this.reduceTasks(projected, blocks, stored.record.offset))
      return false;
    this.visible.set(position, ref);
    for (const holder of this.pendingHolders.values())
      this.visible.set(holder.position, holder);
    return true;
  }

  /** False when the saved task checkpoint cannot take these blocks. */
  private reduceTasks(
    projected: Record<string, unknown>,
    blocks: ContentBlock[],
    offset: number,
  ): boolean {
    const touchesTask = blocks.some(
      (b) =>
        (b.type === "tool_use" && isTaskCall(b)) ||
        (b.type === "tool_result" && this.tool(String(b.tool_use_id))?.task),
    );
    if (!touchesTask) return true;
    const reducer = this.taskReducer();
    if (!reducer || this.unsupportedTask) return false;
    reducer.processMessage(projected);
    for (const b of blocks) {
      if (isToolUse(b) && isTaskCall(b)) this.taskRefs!.set(b.id, offset);
      if (isToolResult(b)) this.taskRefs!.delete(b.tool_use_id);
    }
    return true;
  }

  private taskReducer() {
    if (this.tasks) return this.tasks;
    const checkpoint = this.facts.tasks();
    if (!checkpoint) return undefined;
    this.taskRefs = new Map(checkpoint.refs);
    this.tasks = createTaskListAugmenter(checkpoint.state, (id, input) =>
      this.savedTaskInput(id, input),
    );
    return this.tasks;
  }

  /** The projected input block a task result completes, staged for rewrite. */
  private savedTaskInput(id: string, input: Record<string, unknown>) {
    if (!this.incomingResults.has(id)) return input;
    const offset = this.taskRefs!.get(id);
    const ref =
      offset === undefined
        ? undefined
        : (this.pendingHolders.get(offset) ??
          [...this.visible.values()].find((r) => r.record?.offset === offset) ??
          this.facts.byOffset(offset));
    const block =
      ref?.projected &&
      claudeContentBlocks(ref.projected).find(
        (b) => b.type === "tool_use" && b.id === id,
      );
    if (!ref || !block?.input || typeof block.input !== "object") {
      this.unsupportedTask = true;
      return input;
    }
    this.pendingHolders.set(offset!, ref);
    this.visible.set(ref.position, ref);
    return block.input as Record<string, unknown>;
  }

  update(): ClaudeLinearUpdate {
    const { decoder, next, tasks } = this;
    const parsed = decoder.summaryState;
    next.firstTimestamp = parsed.firstTimestamp;
    next.firstUserTitleCaptured = parsed.firstUserTitleCaptured;
    next.firstUserTitleContent = parsed.firstUserTitleContent;
    next.metrics = { ...parsed.metrics, nodeCount: this.nodeCount };
    next.estimatedBytes += decoder.estimatedBytes;
    return {
      state: next,
      records: this.records,
      visible: [...this.visible.values()].sort(
        (a, b) => a.position - b.position,
      ),
      nodes: this.nodes,
      tools: this.tools,
      orphans: this.orphans,
      ...(tasks
        ? { tasks: { state: tasks.checkpoint(), refs: [...this.taskRefs!] } }
        : {}),
      queued: this.queued.filter(this.isQueued),
      dequeued: this.dequeued,
      replaceFrom: this.replaceFrom,
    };
  }
}

/** Read affected point facts, stage a pure delta, reuse the original decoder/reducers. */
export function extendClaudeLinear(
  state: ClaudeDurableState,
  sourceCount: number,
  rows: ClaudeAppendRow[],
  facts: ClaudeWriterFacts,
): ClaudeLinearUpdate | null {
  if (!state.continuation || state.requiresCompleteProjection) return null;
  // Closed recent rewinds cannot claim newly appended physical rows. Old open
  // timestamp-bounded records still go through the complete metadata selector.
  if (state.rewindRecords.length && !state.continuation.rewindsClosed)
    return null;
  const append = new ClaudeLinearAppend(
    state,
    state.continuation,
    sourceCount,
    rows,
    facts,
  );
  for (const row of rows) if (!append.append(row)) return null;
  return append.update();
}
