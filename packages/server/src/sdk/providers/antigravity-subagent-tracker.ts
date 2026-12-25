import { antigravityStepMessageId } from "../../sessions/antigravity-log-projection.js";
import {
  type AntigravityTranscriptPosition,
  type AntigravityTurnScope,
  correlateAntigravitySubagentCalls,
  extractCreatedSubagentId,
  readAntigravitySubagentLaunches,
  readAntigravityTranscriptPosition,
  readAntigravityTranscriptPositionSync,
  readAntigravityTurnBoundary,
  readAntigravityTurnSubagentLaunches,
} from "../../sessions/antigravity-subagent-links.js";
import { AntigravitySummariesReader } from "../../sessions/antigravity-summaries.js";
import type { ProviderSqliteWorkerHost } from "../../storage/provider-sqlite-worker-host.js";
import type { SDKMessage } from "../types.js";
import type { AntigravityBackground } from "./antigravity-background.js";
import { antigravitySummariesPath } from "./antigravity-runtime.js";
import type { AntigravityTranscript } from "./antigravity-transcript.js";

export interface AntigravitySubagentTrackerOptions {
  readonly sessionId: string;
  readonly workerHost?: ProviderSqliteWorkerHost;
  readonly isCompacting?: () => boolean;
  readonly storageScope: string;
  readonly signal: AbortSignal;
  readonly background: AntigravityBackground;
  readonly isInTurn: () => boolean;
  readonly publish: (message: SDKMessage, attributionModel?: string) => void;
  readonly onProviderRetentionChange?: () => void;
}

/**
 * Coordinates live Antigravity `invoke_subagent` correlation, per-prompt
 * `USER_INPUT` anchor verification/advancement, and bounded active-child
 * background retention reconciliation for one live ACP owner.
 */
/** Children and calls remembered, per owner. */
const RECENT_IDS = 4096;

/** A set that forgets its oldest entries past a limit. */
class RecentSet {
  private readonly entries = new Set<string>();
  constructor(private readonly limit: number) {}
  has(value: string): boolean {
    return this.entries.has(value);
  }
  add(value: string): void {
    this.entries.delete(value);
    this.entries.add(value);
    if (this.entries.size > this.limit)
      this.entries.delete(this.entries.values().next().value!);
  }
}

/** The child id a successful `invoke_subagent` result names, if any. */
function findCreatedSubagentId(
  emitted: readonly SDKMessage[],
  toolCallId: string,
): string | undefined {
  let childId: string | undefined;
  for (const msg of emitted) {
    const blocks = Array.isArray(msg.message?.content)
      ? msg.message.content
      : [];
    for (const block of blocks) {
      if (
        block &&
        typeof block === "object" &&
        block.type === "tool_result" &&
        block.tool_use_id === toolCallId &&
        !block.is_error
      ) {
        childId = extractCreatedSubagentId(block.content);
      }
    }
  }
  return childId;
}

interface ReconcileOptions {
  silent?: boolean;
  inTurn?: boolean;
  root?: boolean;
}

// A retry precedes any queued updates. Keep the latest explicit turn state,
// check the root if either pass requested it, and never silence a live update.
function mergeReconciliations(
  earlier: ReconcileOptions = { silent: true },
  later: ReconcileOptions = { silent: true },
): ReconcileOptions {
  return {
    inTurn: later.inTurn ?? earlier.inTurn,
    root: Boolean(earlier.root || later.root),
    silent: Boolean(earlier.silent && later.silent),
  };
}

export class AntigravitySubagentTracker {
  private closed = false;
  private reconciling?: Promise<void>;
  private inFlightRoot = false;
  private pendingReconcile?: ReconcileOptions;
  private summariesReader: AntigravitySummariesReader | undefined;
  // Bounded to the most recent: a new call's child is found only among its
  // own prompt's launches or its own result, never an old turn's child.
  private readonly claimedSubagentIds = new RecentSet(RECENT_IDS);
  private readonly resolvedSubagentToolCalls = new RecentSet(RECENT_IDS);
  private readonly pendingLookups = new Set<Promise<void>>();
  private lookupTail = Promise.resolve();

  private activeChildrenCursor = 0;
  private activeChildrenCursorVersion: string | undefined;
  private completedDiscoveryVersion: string | undefined;

  private anchorEpoch = 0;
  private baselineUserInputStep: number | undefined;
  private baselineDev: number | undefined;
  private baselineIno: number | undefined;
  private baselineSize: number | undefined;
  private submittedPromptsSinceBaseline = 0;
  private readonly trackedPromptScopes = new Set<AntigravityTurnScope>();

  constructor(private readonly opts: AntigravitySubagentTrackerOptions) {}

  private getSummariesReader(): AntigravitySummariesReader {
    this.summariesReader ??= new AntigravitySummariesReader(
      antigravitySummariesPath(this.opts.storageScope),
      { workerHost: this.opts.workerHost },
    );
    return this.summariesReader;
  }

  readRootSummary() {
    return this.getSummariesReader().readRow(this.opts.sessionId);
  }

  supportsRootSettlement(): Promise<boolean | undefined> {
    return this.getSummariesReader().supportsRootSettlement();
  }

  /**
   * Initialize the session's `USER_INPUT` anchor and seed historical child IDs
   * on resumed sessions so an earlier turn's child can never be misattributed
   * to a new turn's call.
   */
  async initialize(resumed: boolean): Promise<void> {
    this.invalidateTranscriptAnchors();
    if (resumed) {
      try {
        const scope = this.opts.storageScope;
        const priorSnap =
          await this.getSummariesReader().readRelationshipSnapshotAsync(
            [this.opts.sessionId],
            [],
            {},
            { expectedScopeDir: { directory: scope, scope } },
          );
        for (const row of priorSnap?.rows ?? []) {
          if (
            typeof row.conversation_id === "string" &&
            row.conversation_id !== this.opts.sessionId
          ) {
            this.claimedSubagentIds.add(row.conversation_id);
          }
        }
      } catch {
        // Summaries DB may not exist yet.
      }
      for (const prior of await readAntigravitySubagentLaunches(
        this.opts.storageScope,
        this.opts.sessionId,
      )) {
        this.claimedSubagentIds.add(prior.childId);
      }
      const boundary = await readAntigravityTurnBoundary(
        this.opts.storageScope,
        this.opts.sessionId,
      );
      this.baselineUserInputStep = boundary?.step;
      this.baselineDev = boundary?.dev;
      this.baselineIno = boundary?.ino;
      this.baselineSize = boundary?.size;
    } else {
      this.baselineUserInputStep = -1;
      this.baselineDev = undefined;
      this.baselineIno = undefined;
      this.baselineSize = undefined;
    }
    this.submittedPromptsSinceBaseline = 0;
  }

  async onCompacted(): Promise<void> {
    this.invalidateTranscriptAnchors();
    const boundary = await readAntigravityTurnBoundary(
      this.opts.storageScope,
      this.opts.sessionId,
    );
    this.baselineUserInputStep = boundary?.step;
    this.baselineDev = boundary?.dev;
    this.baselineIno = boundary?.ino;
    this.baselineSize = boundary?.size;
    this.submittedPromptsSinceBaseline = 0;
  }

  async readStartPosition(): Promise<
    AntigravityTranscriptPosition | undefined
  > {
    const pos = await readAntigravityTranscriptPosition(
      this.opts.storageScope,
      this.opts.sessionId,
    );
    // If a prior turn invalidated the anchor (or the transcript was replaced /
    // truncated between turns), establish a fresh boundary on the current file
    // before submitting the next turn while keeping all old scopes invalidated.
    const replacedOrTruncated =
      (this.baselineDev !== undefined &&
        pos?.dev !== undefined &&
        (this.baselineDev !== pos.dev || this.baselineIno !== pos.ino)) ||
      (this.baselineSize !== undefined &&
        pos !== undefined &&
        pos.byte < this.baselineSize);
    if (this.baselineUserInputStep === undefined || replacedOrTruncated) {
      if (replacedOrTruncated) this.invalidateTranscriptAnchors();
      const boundary = await readAntigravityTurnBoundary(
        this.opts.storageScope,
        this.opts.sessionId,
      );
      this.baselineUserInputStep = boundary?.step;
      this.baselineDev = boundary?.dev;
      this.baselineIno = boundary?.ino;
      this.baselineSize = boundary?.size;
      this.submittedPromptsSinceBaseline = 0;
      if (boundary) {
        return {
          byte: boundary.size ?? 0,
          ...(boundary.dev !== undefined ? { dev: boundary.dev } : {}),
          ...(boundary.ino !== undefined ? { ino: boundary.ino } : {}),
        };
      }
    }
    return pos;
  }

  readStartPositionSync(): AntigravityTranscriptPosition | undefined {
    return readAntigravityTranscriptPositionSync(
      this.opts.storageScope,
      this.opts.sessionId,
    );
  }

  /** Allocate a new bounded prompt scope for a submitted prompt or steer. */
  beginPrompt(
    promptText: string,
    startPosition?: AntigravityTranscriptPosition,
    inputMeta?: { inputId: string; timestamp?: string },
  ): AntigravityTurnScope | undefined {
    // If a pre-submission position already sees a different inode or smaller
    // file than the baseline anchor, invalidate stale scopes immediately.
    const replacedOrTruncated =
      (this.baselineDev !== undefined &&
        startPosition?.dev !== undefined &&
        (this.baselineDev !== startPosition.dev ||
          this.baselineIno !== startPosition.ino)) ||
      (this.baselineSize !== undefined &&
        startPosition !== undefined &&
        startPosition.byte < this.baselineSize);
    if (replacedOrTruncated) {
      this.invalidateTranscriptAnchors();
    }
    const anchorDev = this.baselineDev ?? startPosition?.dev;
    const anchorIno = this.baselineIno ?? startPosition?.ino;
    const anchorSize = this.baselineSize ?? startPosition?.byte;
    const scope =
      this.baselineUserInputStep !== undefined
        ? {
            afterStepExclusive: this.baselineUserInputStep,
            ...(anchorDev !== undefined ? { anchorDev } : {}),
            ...(anchorIno !== undefined ? { anchorIno } : {}),
            ...(anchorSize !== undefined ? { anchorSize } : {}),
            promptOffset: this.submittedPromptsSinceBaseline,
            promptText,
            ...(inputMeta
              ? {
                  inputId: inputMeta.inputId,
                  ...(inputMeta.timestamp
                    ? { inputTimestamp: inputMeta.timestamp }
                    : {}),
                }
              : {}),
            ...(startPosition !== undefined
              ? {
                  startByte: startPosition.byte,
                  ...(startPosition.dev !== undefined
                    ? { startDev: startPosition.dev }
                    : {}),
                  ...(startPosition.ino !== undefined
                    ? { startIno: startPosition.ino }
                    : {}),
                }
              : {}),
          }
        : undefined;
    if (scope) this.trackedPromptScopes.add(scope);
    this.submittedPromptsSinceBaseline++;
    return scope;
  }

  releasePromptScopes(scopes: Iterable<AntigravityTurnScope>): void {
    for (const scope of scopes) {
      this.trackedPromptScopes.delete(scope);
    }
  }

  /**
   * Drain pending subagent lookups, retry completed calls whose log entry
   * flushed late, verify any remaining prompt anchors, and release scopes.
   */
  async settleTurn(
    transcript: AntigravityTranscript,
    activeTurnModel: string | undefined,
    activePromptScope: AntigravityTurnScope | undefined,
    callScopes: ReadonlyMap<
      string,
      { scope: AntigravityTurnScope | undefined; callIds: Set<string> }
    >,
    turnPromptScopes: readonly AntigravityTurnScope[],
  ): Promise<void> {
    await this.drainPending();
    for (const call of transcript.listSubagentCalls()) {
      if (
        call.completed &&
        !call.failed &&
        !this.isCallResolved(call.toolUseId)
      ) {
        const binding = callScopes.get(call.toolUseId);
        this.resolveCall(
          transcript,
          call.toolUseId,
          activeTurnModel,
          true,
          [],
          binding?.scope ?? activePromptScope,
          binding?.callIds,
        );
      }
    }
    await this.drainPending();
    for (const scope of turnPromptScopes) {
      if (scope.verifiedUserStep === undefined) {
        this.schedulePromptAnchorVerification(scope);
      }
    }
    await this.drainPending();
    this.releasePromptScopes(turnPromptScopes);
  }

  isCallResolved(toolCallId: string): boolean {
    return this.resolvedSubagentToolCalls.has(toolCallId);
  }

  private get stopped(): boolean {
    return this.closed || this.opts.signal.aborted;
  }

  // Retention snapshots can be requested on every streamed message. Join an
  // in-flight refresh and retain at most one follow-up for actual changes.
  reconcile(opts: ReconcileOptions = {}): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reconciling !== undefined) {
      if (!opts.silent || (opts.root && !this.inFlightRoot)) {
        this.pendingReconcile = mergeReconciliations(
          this.pendingReconcile,
          opts,
        );
      }
      return this.reconciling;
    }
    this.reconciling = this.drainReconciliations(opts);
    return this.reconciling;
  }

  private async drainReconciliations(opts: ReconcileOptions): Promise<void> {
    try {
      await this.refresh(opts);
      while (!this.stopped && this.pendingReconcile) {
        const next = this.pendingReconcile;
        this.pendingReconcile = undefined;
        await this.refresh(next);
      }
    } finally {
      this.inFlightRoot = false;
      this.pendingReconcile = undefined;
      this.reconciling = undefined;
    }
  }

  private async refresh(opts: ReconcileOptions): Promise<void> {
    this.inFlightRoot = Boolean(opts.root);
    const reader = this.getSummariesReader();
    let changedState = false;
    // Always track verified active direct children from summaries DB
    // independently of whether individual tool calls could be linked
    // (for example, when two identical launches stay intentionally unlinked).
    // Skip scanning altogether once a full pass completed for the current
    // DB+WAL+data_version, even on multi-page unindexed stores.
    const discovery = await reader.readActiveDirectChildren(
      this.opts.sessionId,
      {
        afterRowId: this.activeChildrenCursor,
        knownCompletedVersion: this.completedDiscoveryVersion,
      },
    );
    if (this.stopped) return;
    const inTurn = opts.inTurn ?? this.opts.isInTurn();
    if (discovery && !discovery.skippedUnchanged) {
      // Always keep verified active children discovered on this page even
      // if an unrelated WAL commit changed DB version mid-walk.
      for (const child of discovery.children) {
        if (
          this.opts.background.trackSubagent(
            child.conversationId,
            child.title ?? child.agentName ?? "Subagent",
            child.agentName,
            inTurn,
            { seenInSummaries: true, notify: !opts.silent },
          )
        ) {
          changedState = true;
        }
      }
      const versionChangedMidWalk =
        this.activeChildrenCursor > 0 &&
        this.activeChildrenCursorVersion !== undefined &&
        this.activeChildrenCursorVersion !== discovery.versionKey;
      if (discovery.truncated && discovery.nextCursorRowId !== undefined) {
        this.activeChildrenCursor = discovery.nextCursorRowId;
        if (versionChangedMidWalk) {
          // Mixed-version walk: keep advancing pages so later pages are
          // never starved, while preventing completion claim at walk end.
          this.activeChildrenCursorVersion = "";
        } else if (this.activeChildrenCursorVersion === undefined) {
          this.activeChildrenCursorVersion = discovery.versionKey;
        }
        this.completedDiscoveryVersion = undefined;
      } else {
        this.activeChildrenCursor = 0;
        // Only mark discovery complete for `discovery.versionKey` when the
        // entire walk ran on that single DB version.
        this.completedDiscoveryVersion = versionChangedMidWalk
          ? undefined
          : discovery.versionKey;
        this.activeChildrenCursorVersion = undefined;
      }
    }
    if (this.opts.background.hasActiveSubagents()) {
      const ids = this.opts.background.activeSubagentIds();
      const statuses = await reader.readChildStatuses(ids);
      if (this.stopped) return;
      // A launch during the await was never part of this query. Its absence
      // from the returned map says nothing about whether it has settled.
      const queried = new Set(ids);
      if (
        this.opts.background.activeSubagentIds().some((id) => !queried.has(id))
      ) {
        this.pendingReconcile = mergeReconciliations(
          opts,
          this.pendingReconcile,
        );
        // The retry will see the discovered children as already tracked.
        if (!this.stopped && changedState && opts.silent) {
          this.opts.onProviderRetentionChange?.();
        }
        return;
      }
      if (
        this.opts.background.reconcileSubagents(statuses, {
          expectedParentId: this.opts.sessionId,
          notify: !opts.silent,
        })
      ) {
        changedState = true;
      }
    }
    const rootChanged = opts.root && (await this.reconcileRoot());
    if (!this.stopped && (rootChanged || (changedState && opts.silent))) {
      this.opts.onProviderRetentionChange?.();
    }
  }

  private async reconcileRoot(): Promise<boolean> {
    if (!this.canReconcileRoot()) return false;
    const supported = await this.supportsRootSettlement();
    if (!this.canReconcileRoot()) return false;
    if (supported === false) return this.opts.background.stopTrackingRoot();
    const row = await this.readRootSummary();
    return (
      this.canReconcileRoot() && this.opts.background.reconcileRoot(() => row)
    );
  }

  private canReconcileRoot(): boolean {
    return (
      !this.stopped &&
      !this.opts.isInTurn() &&
      !this.opts.isCompacting?.() &&
      this.opts.background.hasUnsettledRoot()
    );
  }

  private isScopeCurrent(scope: AntigravityTurnScope, epoch: number): boolean {
    return (
      epoch === this.anchorEpoch &&
      scope.promptOffset >= 0 &&
      this.trackedPromptScopes.has(scope)
    );
  }

  private invalidateTranscriptAnchors(): void {
    this.anchorEpoch++;
    this.baselineUserInputStep = undefined;
    this.baselineDev = undefined;
    this.baselineIno = undefined;
    this.baselineSize = undefined;
    this.submittedPromptsSinceBaseline = 0;
    for (const scope of this.trackedPromptScopes) {
      scope.verifiedUserStep = undefined;
      scope.promptOffset = -1;
    }
    this.trackedPromptScopes.clear();
  }

  private advanceVerifiedAnchor(
    scope: AntigravityTurnScope,
    verifiedStep: number,
    verifiedDev?: number,
    verifiedIno?: number,
    verifiedSize?: number,
  ): void {
    if (scope.promptOffset < 0 || !this.trackedPromptScopes.has(scope)) return;
    const wasVerified = scope.verifiedUserStep !== undefined;
    scope.verifiedUserStep = verifiedStep;
    if (!wasVerified && scope.inputId) {
      const durableMessageId = antigravityStepMessageId(
        this.opts.sessionId,
        verifiedStep,
      );
      this.opts.publish({
        type: "user",
        uuid: scope.inputId,
        session_id: this.opts.sessionId,
        ...(scope.inputTimestamp ? { timestamp: scope.inputTimestamp } : {}),
        inputMessageIds: [durableMessageId],
        durableMessageId,
        message: { role: "user", content: scope.promptText },
      });
    }
    if (verifiedDev !== undefined && verifiedIno !== undefined) {
      scope.anchorDev = verifiedDev;
      scope.anchorIno = verifiedIno;
    }
    if (verifiedSize !== undefined) {
      scope.anchorSize =
        scope.anchorSize !== undefined
          ? Math.max(scope.anchorSize, verifiedSize)
          : verifiedSize;
    }
    if (
      this.baselineUserInputStep !== undefined &&
      scope.afterStepExclusive === this.baselineUserInputStep
    ) {
      const oldBaseline = this.baselineUserInputStep;
      const delta = scope.promptOffset + 1;
      this.baselineUserInputStep = verifiedStep;
      if (verifiedDev !== undefined && verifiedIno !== undefined) {
        this.baselineDev = verifiedDev;
        this.baselineIno = verifiedIno;
      }
      if (verifiedSize !== undefined) {
        this.baselineSize =
          this.baselineSize !== undefined
            ? Math.max(this.baselineSize, verifiedSize)
            : verifiedSize;
      }
      this.submittedPromptsSinceBaseline = Math.max(
        0,
        this.submittedPromptsSinceBaseline - delta,
      );
      for (const other of this.trackedPromptScopes) {
        if (
          other !== scope &&
          other.verifiedUserStep === undefined &&
          other.afterStepExclusive === oldBaseline &&
          other.promptOffset > scope.promptOffset
        ) {
          other.afterStepExclusive = verifiedStep;
          if (verifiedDev !== undefined && verifiedIno !== undefined) {
            other.anchorDev = verifiedDev;
            other.anchorIno = verifiedIno;
          }
          if (verifiedSize !== undefined) {
            other.anchorSize =
              other.anchorSize !== undefined
                ? Math.max(other.anchorSize, verifiedSize)
                : verifiedSize;
          }
          other.promptOffset -= delta;
        }
      }
    }
  }

  private enqueue(work: () => Promise<void>): void {
    const task = this.lookupTail
      .then(work, work)
      .catch(() => {})
      .finally(() => {
        this.pendingLookups.delete(task);
      });
    this.lookupTail = task;
    this.pendingLookups.add(task);
  }

  schedulePromptAnchorVerification(promptScope: AntigravityTurnScope): void {
    const epoch = this.anchorEpoch;
    if (
      this.stopped ||
      promptScope.verifiedUserStep !== undefined ||
      !this.isScopeCurrent(promptScope, epoch)
    ) {
      return;
    }
    this.enqueue(async () => {
      if (
        this.stopped ||
        promptScope.verifiedUserStep !== undefined ||
        !this.isScopeCurrent(promptScope, epoch)
      ) {
        return;
      }
      const result = await readAntigravityTurnSubagentLaunches(
        this.opts.storageScope,
        this.opts.sessionId,
        promptScope,
      );
      if (this.stopped || !this.isScopeCurrent(promptScope, epoch)) {
        return;
      }
      if (result.replaced) {
        this.invalidateTranscriptAnchors();
        return;
      }
      if (result.verifiedUserStep !== undefined) {
        this.advanceVerifiedAnchor(
          promptScope,
          result.verifiedUserStep,
          result.verifiedDev,
          result.verifiedIno,
          result.verifiedSize,
        );
      }
    });
  }

  resolveCall(
    targetTranscript: AntigravityTranscript,
    toolCallId: string,
    attributionModel: string | undefined,
    inTurn: boolean,
    emitted: readonly SDKMessage[],
    turnScope?: AntigravityTurnScope,
    scopeCallIds?: ReadonlySet<string>,
  ): void {
    const call = targetTranscript.getSubagentCall(toolCallId);
    if (!call || call.failed || !call.completed) return;
    const epoch = this.anchorEpoch;
    // Serialize live subagent lookups so parallel invoke_subagent calls in
    // one turn never race over `claimedSubagentIds`.
    this.enqueue(async () => {
      if (
        this.stopped ||
        call.failed ||
        !call.completed ||
        this.resolvedSubagentToolCalls.has(toolCallId)
      ) {
        return;
      }
      const reader = this.getSummariesReader();
      const reportedId = findCreatedSubagentId(emitted, toolCallId);
      let childId: string | null | undefined =
        reportedId && (await this.isAllowedReportedChild(reader, reportedId))
          ? reportedId
          : undefined;
      if (this.stopped || epoch !== this.anchorEpoch) return;
      if (
        !childId &&
        inTurn &&
        turnScope !== undefined &&
        this.isScopeCurrent(turnScope, epoch)
      ) {
        childId = await this.correlateTurnChild(
          reader,
          targetTranscript,
          toolCallId,
          turnScope,
          epoch,
          scopeCallIds,
        );
        if (childId === null) return;
      }
      if (!childId || this.stopped || this.claimedSubagentIds.has(childId)) {
        await this.reconcile({ inTurn });
        return;
      }
      const verifiedRow = await reader.readRow(childId);
      if (this.stopped || call.failed || epoch !== this.anchorEpoch) return;
      if (
        verifiedRow &&
        verifiedRow.parentConversationId !== this.opts.sessionId
      )
        return;
      this.claimedSubagentIds.add(childId);
      this.resolvedSubagentToolCalls.add(toolCallId);
      const enriched = targetTranscript.enrichSubagentResult(
        toolCallId,
        childId,
        call.role,
      );
      if (enriched) {
        this.opts.publish(
          inTurn ? enriched : { ...enriched, _passiveProviderUpdate: true },
          attributionModel,
        );
      }
      this.opts.background.trackSubagent(
        childId,
        call.role ?? call.typeName ?? "Subagent",
        call.typeName,
        inTurn,
        { seenInSummaries: verifiedRow !== undefined },
      );
      await this.reconcile({ inTurn });
    });
  }

  /** Whether a child id read from a call's own result may be linked to it. */
  private async isAllowedReportedChild(
    reader: AntigravitySummariesReader,
    childId: string,
  ): Promise<boolean> {
    if (this.claimedSubagentIds.has(childId)) return false;
    const row = await reader.readRow(childId);
    // agy flushes conversation_summaries.db asynchronously after spawning
    // a subagent, so accept a freshly paired invoke_subagent result while
    // the summary row is still pending.
    return !row || row.parentConversationId === this.opts.sessionId;
  }

  /**
   * Find the call's child among its prompt's launches, tracking every launch
   * seen. Undefined leaves the call unlinked; null means the tracker stopped
   * or the scope expired between launches, so the lookup is abandoned.
   */
  private async correlateTurnChild(
    reader: AntigravitySummariesReader,
    targetTranscript: AntigravityTranscript,
    toolCallId: string,
    turnScope: AntigravityTurnScope,
    epoch: number,
    scopeCallIds: ReadonlySet<string> | undefined,
  ): Promise<string | null | undefined> {
    // Only inspect paired launches strictly inside this prompt's
    // verified `(turnUserStep, nextUserStep)` interval so neither a
    // late-flushing earlier turn nor a subsequent steer can bleed in.
    const turnResult = await readAntigravityTurnSubagentLaunches(
      this.opts.storageScope,
      this.opts.sessionId,
      turnScope,
    );
    if (this.stopped) return null;
    if (!this.isScopeCurrent(turnScope, epoch)) return undefined;
    if (turnResult.replaced) {
      this.invalidateTranscriptAnchors();
      return undefined;
    }
    if (turnResult.verifiedUserStep !== undefined) {
      this.advanceVerifiedAnchor(
        turnScope,
        turnResult.verifiedUserStep,
        turnResult.verifiedDev,
        turnResult.verifiedIno,
        turnResult.verifiedSize,
      );
    }
    const { launches } = turnResult;
    const allowedUnclaimed = new Set<string>();
    for (const launch of launches) {
      if (!launch.pairedWithInvokeSubagent) continue;
      const row = await reader.readRow(launch.childId);
      if (this.stopped || !this.isScopeCurrent(turnScope, epoch)) return null;
      if (row && row.parentConversationId !== this.opts.sessionId) continue;
      // Track every verified/provisional child launched in this prompt
      // for background retention even if identical calls remain unlinked.
      this.opts.background.trackSubagent(
        launch.childId,
        launch.role ?? launch.typeName ?? "Subagent",
        launch.typeName,
        true,
        { seenInSummaries: row !== undefined },
      );
      if (!this.claimedSubagentIds.has(launch.childId)) {
        allowedUnclaimed.add(launch.childId);
      }
    }
    // Include every unresolved non-failed call belonging to this prompt
    // scope so parallel identical launches stay ambiguous and unlinked.
    const unresolvedCalls = targetTranscript
      .listSubagentCalls()
      .filter(
        (entry) =>
          !entry.failed &&
          !this.resolvedSubagentToolCalls.has(entry.toolUseId) &&
          (!scopeCallIds || scopeCallIds.has(entry.toolUseId)),
      );
    return correlateAntigravitySubagentCalls(
      unresolvedCalls,
      launches,
      allowedUnclaimed,
    ).get(toolCallId)?.childId;
  }

  async drainPending(): Promise<void> {
    if (this.pendingLookups.size > 0) {
      await Promise.allSettled([...this.pendingLookups]);
    }
  }

  close(): void {
    this.closed = true;
    this.pendingReconcile = undefined;
    this.invalidateTranscriptAnchors();
    void this.summariesReader?.close();
    this.summariesReader = undefined;
  }
}
