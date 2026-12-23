import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import type { Message } from "../../types";
import type {
  SessionRouteScrollSnapshot,
  SessionRouteSnapshot,
} from "../sessionRouteSnapshots";
import type {
  GetSessionInput,
  GetSessionMetadataResult,
  GetSessionResult,
  YaSourceRuntime,
} from "../sourceRuntime";
import type { ProviderRuntimeStatusSnapshot } from "../clientSummaryCollections";
import {
  DEFAULT_ACTIVE_WINDOW_TURN_TARGET,
  getActiveWindowStructuralKind,
  planActiveWindowTrim,
  shouldConsiderActiveWindowTrim,
  type ActiveWindowTrimCandidate,
  type ActiveWindowTrimPlanner,
} from "./activeWindowTrimPolicy";
import {
  FULL_DETAIL_VIEW,
  type ConversationDetailView,
} from "./conversationDetailView";
import { MessageHydration, OVERTAKEN_LIMIT } from "./messageHydration";
import {
  createSessionLoadProgress,
  createSessionLoadProgressForWindow,
  type SessionLoadProgress,
  type SessionLoadProgressStage,
} from "./loadProgress";
import {
  selectSessionDetailActiveWindowTrimRevision,
  selectSessionDetailMessages,
  selectSessionDetailPagination,
  selectSessionDetailRuntimeSnapshot,
  selectSessionDetailSession,
} from "./selectors";
import {
  buildSessionDetailRevealSnapshot,
  getCacheableSessionDetailRevealSnapshot,
  type SessionDetailRevealSnapshotFallback,
  type SessionDetailRevealSnapshotResult,
} from "./revealSnapshot";
import type { SessionDetailEntryKeyInput } from "./sessionDetailKey";
import { getSessionDetailEntryKey } from "./sessionDetailKey";
import {
  bufferSessionDetailStreamMessage,
  bufferSessionDetailStreamSubagentMessage,
  createSessionDetailStreamBuffer,
  drainSessionDetailStreamBuffer,
  resetSessionDetailStreamBuffer,
} from "./streamBuffer";
import type { SessionDetailAction, SessionDetailState } from "./types";
import type {
  SessionDetailEquality,
  SessionDetailSelector,
} from "./sessionDetailEntryStore";

type SessionDetailReadSelector<T> = (state: SessionDetailState) => T;

export interface SessionDetailCoordinatorInput {
  entryKey: SessionDetailEntryKeyInput;
  runtime: YaSourceRuntime;
  activeWindowTrim?: SessionDetailActiveWindowTrimRuntime;
  /** Omitted: windows always load complete. */
  detailView?: ConversationDetailView;
}

export interface SessionDetailActiveWindowTrimRuntime {
  enabled: boolean | (() => boolean);
  nowMs?: () => number;
  planner?: ActiveWindowTrimPlanner;
}

export interface SessionDetailApplyStreamMessageOptions {
  fromBufferedReplay?: boolean;
  streamingEnabled?: boolean;
}

export interface SessionDetailStreamProcessors {
  processMessage(message: Message, fromBufferedReplay?: boolean): void;
  processSubagentMessage(message: Message, agentId: string): void;
}

export interface SessionDetailBeginInitialLoadOptions {
  warmSnapshot?: SessionRouteSnapshot;
}

export interface SessionDetailRouteSnapshotReadPolicy {
  enabled: boolean;
}

export interface SessionDetailRouteSnapshotWritePolicy {
  enabled: boolean;
  retainScrollSnapshot: boolean;
}

export interface SessionDetailCurrentRouteSnapshotWritePolicy
  extends SessionDetailRouteSnapshotWritePolicy {
  scrollSnapshot?: SessionRouteScrollSnapshot;
}

export interface SessionDetailInitialLoadLifecycle {
  readonly restoredFromSnapshot: boolean;
  completeReveal(processors: SessionDetailStreamProcessors): boolean;
}

export interface SessionDetailWarmRefreshOptions {
  warmSnapshot?: SessionRouteSnapshot;
  initialAfterMessageId?: string;
}

export interface SessionDetailIncrementalRefreshOptions {
  afterMessageId?: string;
}

export interface SessionDetailAppliedWarmRefresh {
  messageCount: number;
  pagination: GetSessionResult["pagination"];
  sourceMessageCount: number;
}

export interface SessionDetailAppliedIncrementalRefresh
  extends SessionDetailAppliedWarmRefresh {
  applied: boolean;
}

export type SessionDetailOlderPageRequest =
  | { requested: false }
  | { requested: true; input: GetSessionInput };

export type SessionDetailAppliedOlderPage = SessionDetailAppliedWarmRefresh;

export type SessionDetailAppliedInitialLoad = SessionDetailAppliedWarmRefresh;

export interface SessionDetailLoadProgressOptions {
  nowMs?: number;
}

export interface SessionDetailRouteSnapshotLoadProgressOptions
  extends SessionDetailLoadProgressOptions {
  messageCount?: number;
}

export interface SessionDetailRestoredPerfOptions {
  restoredFromSnapshot?: boolean;
}

export interface SessionDetailDataReadyPerfOptions
  extends SessionDetailRestoredPerfOptions {
  appliedAfterSnapshotHydration?: boolean;
}

export interface SessionDetailMessagesQueuedPerfOptions
  extends SessionDetailRestoredPerfOptions {
  snapshot: SessionRouteSnapshot;
  sourceMessageCount: number;
  provider?: string;
}

export interface SessionDetailInitialRevealCompletionInput
  extends SessionDetailMessagesQueuedPerfOptions,
    SessionDetailLoadProgressOptions {}

export interface SessionDetailInitialRevealCompletion {
  snapshot: SessionRouteSnapshot;
  messagesQueuedPerfDetail: Record<string, unknown>;
  loadCompleteProgress: SessionLoadProgress;
  loadCompletePerfDetail: Record<string, unknown>;
}

export interface SessionDetailLoadCompleteResult {
  session: GetSessionResult["session"];
  status: GetSessionResult["ownership"];
  pendingInputRequest?: GetSessionResult["pendingInputRequest"];
  slashCommands?: GetSessionResult["slashCommands"];
  deferredMessages?: GetSessionResult["deferredMessages"];
}

export type SessionDetailProviderRuntimeStatusInput =
  | Pick<GetSessionResult, "providerRuntimeStatus">
  | Pick<GetSessionMetadataResult, "providerRuntimeStatus">;

export type SessionDetailRevealSnapshotInput = Omit<
  SessionDetailRevealSnapshotFallback,
  "maxPersistedTimestampMs"
>;

/** Courtesy retained user-turn target after a mount expands history and re-arms. */
const EXPANDED_HISTORY_COURTESY_TURN_TARGET = Math.max(
  DEFAULT_ACTIVE_WINDOW_TURN_TARGET,
  30,
);

/** Resolves to `"overtaken"` when its reply no longer fits the loaded window. */
type SessionDetailFetchTask = () => Promise<unknown>;

export class SessionDetailCoordinator {
  readonly entryKey: SessionDetailEntryKeyInput;
  readonly runtime: YaSourceRuntime;
  /** Fetches the bodies that trimmed windows left out. */
  readonly hydration: MessageHydration;

  private readonly detailView: ConversationDetailView;
  /** Set until a window with every body has replaced the loaded one. */
  private fullWindowRequired = false;
  private reloadFullWindow: (() => Promise<void>) | undefined;
  private fullReload: Promise<void> | undefined;
  /**
   * The life of the loaded window, which every request belongs to. It ends when
   * the window is replaced, given up or closed, and stays ended once closed.
   */
  private window = new AbortController();
  /** This view has trimmed, so rows of a window that is gone may be unusable. */
  private trims = false;
  private readonly replies = new WeakMap<
    GetSessionResult,
    { window: AbortSignal; before: string | undefined }
  >();
  /** The view that held this entry is gone. False until one has held it. */
  private closed = false;
  private holds = 0;
  private readonly streamBuffer = createSessionDetailStreamBuffer();
  private initialLoadComplete = false;
  private initialLoadEpoch = 0;
  private fetchNewMessagesInFlight: Promise<void> | null = null;
  private fetchNewMessagesPendingTask: SessionDetailFetchTask | null = null;
  private readonly activeWindowTrimEnabled: () => boolean;
  private readonly activeWindowTrimNowMs: () => number;
  private readonly activeWindowTrimPlanner: ActiveWindowTrimPlanner;
  private activeWindowFollowingBottom = false;
  private activeWindowHistoryExpanded = false;
  private activeWindowCourtesyExpanded = false;
  private activeWindowStructuralRevision = 0;
  private activeWindowLastEvaluatedStructuralRevision = 0;
  private activeWindowPendingCandidate: ActiveWindowTrimCandidate | undefined;

  constructor({
    entryKey,
    runtime,
    activeWindowTrim,
    detailView = FULL_DETAIL_VIEW,
  }: SessionDetailCoordinatorInput) {
    this.entryKey = entryKey;
    this.runtime = runtime;
    this.detailView = detailView;
    this.hydration = new MessageHydration({
      window: () => this.window.signal,
      pendingFullReload: () => this.fullReload,
      readMessages: () => this.readSelected(selectSessionDetailMessages) ?? [],
      mayRequest: () => detailView.mayHydrate(),
      request: async (messageIds, signal) => {
        try {
          return await runtime.api.hydrateSessionMessages({
            projectId: entryKey.projectId,
            sessionId: entryKey.sessionId,
            messageIds,
            transport: runtime.transport,
            signal,
          });
        } catch (error) {
          // An older server refuses a read-only user every session POST before
          // it looks for the route, so only its version tells a downgrade.
          if ((error as { status?: unknown } | null)?.status === 403)
            await detailView.refreshSupport();
          throw error;
        }
      },
      apply: (messages) => {
        this.dispatch({ type: "hydrateTrimmedMessages", messages });
      },
      reloadInFull: () => {
        this.fullWindowRequired = true;
        this.discardWindow();
        this.startFullReload();
      },
    });
    // A cached window is on screen before anything loads.
    if (this.readSelected(selectSessionDetailMessages)?.some(isBodyTrimmed))
      this.hydration.noteTrimmedRows();
    this.activeWindowTrimEnabled =
      typeof activeWindowTrim?.enabled === "function"
        ? activeWindowTrim.enabled
        : () => activeWindowTrim?.enabled === true;
    this.activeWindowTrimNowMs = activeWindowTrim?.nowMs ?? Date.now;
    this.activeWindowTrimPlanner =
      activeWindowTrim?.planner ?? planActiveWindowTrim;
  }

  get sourceKey() {
    return this.runtime.sourceKey;
  }

  get entryKeyString() {
    return getSessionDetailEntryKey(this.entryKey);
  }

  get api() {
    return this.runtime.api;
  }

  get cache() {
    return this.runtime.sessionDetails.cache;
  }

  /**
   * Load session detail, trimmed when the reader's view hides the bodies.
   * Only whole windows and older pages can be: a catch-up joins live rows that
   * its own copies may have to be matched with.
   */
  loadDetail(input: GetSessionInput): Promise<GetSessionResult> {
    if (input.afterMessageId || this.fullWindowRequired)
      return this.request(input, false);
    const trim = this.detailView.shouldTrim();
    if (trim !== false) this.trims = true;
    return typeof trim === "boolean"
      ? this.request(input, trim)
      : this.requestOnceKnown(input, trim);
  }

  /** Load session detail with every body, whatever the reader's view hides. */
  loadFullDetail(input: GetSessionInput): Promise<GetSessionResult> {
    return this.request(input, false);
  }

  /**
   * The one place a reply is tied to the window it was requested for, and its
   * custom title settled against the open session.
   */
  private request(
    input: GetSessionInput,
    trim: boolean,
    window = this.window.signal,
  ): Promise<GetSessionResult> {
    // Work queued before the view closed; its reply could reach the cache.
    if (this.trims && this.closed)
      return Promise.reject(
        new DOMException("The session view closed.", "AbortError"),
      );
    const titleAtRequest = this.readSelected(
      selectSessionDetailSession,
    )?.customTitle;
    return this.api
      .getSession({
        ...input,
        ...(trim ? { view: "conversation" as const } : {}),
        // Another source can be selected before this view's request is sent.
        ...(this.trims ? { transport: this.runtime.transport } : {}),
      })
      .then((reply) => {
        const data = this.settleCustomTitle(reply, titleAtRequest);
        // Callers ask about the settled copy, so that is the one to know.
        this.replies.set(data, { window, before: input.beforeMessageId });
        return data;
      });
  }

  /**
   * Every detail reply carries a stored custom title, so omission is a clear
   * and is spelled out for merges that keep omitted fields. A title that moved
   * while the reply was under way is newer than it and is kept.
   */
  private settleCustomTitle(
    reply: GetSessionResult,
    titleAtRequest: string | undefined,
  ): GetSessionResult {
    const current = this.readSelected(selectSessionDetailSession);
    const customTitle =
      current && current.customTitle !== titleAtRequest
        ? current.customTitle
        : reply.session.customTitle;
    return { ...reply, session: { ...reply.session, customTitle } };
  }

  private async requestOnceKnown(
    input: GetSessionInput,
    trim: Promise<boolean>,
  ): Promise<GetSessionResult> {
    const window = this.window.signal;
    const supported = await trim;
    return this.request(input, supported && !this.fullWindowRequired, window);
  }

  /**
   * Whether a reply may still change the loaded window: nothing has replaced,
   * given up or closed it since the request, and an older page still ends where
   * it begins. A view that never trimmed accepts every reply, as it did before
   * trimming existed.
   */
  isCurrent(data: GetSessionResult): boolean {
    const request = this.replies.get(data);
    if (!this.trims || !request) return true;
    return (
      !request.window.aborted &&
      (request.before === undefined ||
        request.before ===
          this.readSelected(selectSessionDetailPagination)
            ?.truncatedBeforeMessageId)
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** The full reload under way, which decides what may be requested next. */
  get recovery(): Promise<void> | undefined {
    return this.fullReload;
  }

  /**
   * Own how the mounted view replaces its window when hydration cannot
   * complete it. A request made before the view was listening runs now.
   */
  onFullWindowNeeded(reload: () => Promise<void>): () => void {
    this.reloadFullWindow = reload;
    if (this.fullWindowRequired) this.startFullReload();
    return () => {
      if (this.reloadFullWindow === reload) this.reloadFullWindow = undefined;
    };
  }

  /** Every recovery that asks while one reload is under way joins it. */
  private startFullReload(): void {
    if (this.closed || this.fullReload || !this.reloadFullWindow) return;
    const reload = this.reloadFullWindow()
      .catch(() => {})
      .finally(() => {
        this.fullReload = undefined;
      });
    this.fullReload = reload;
  }

  /** Rows just arrived; a view that shows bodies cannot leave any trimmed. */
  private completeLoadedBodies(loaded: readonly Message[]): void {
    if (!loaded.some(isBodyTrimmed)) return;
    this.trims = true;
    this.hydration.noteTrimmedRows();
    if (this.detailView.needsFullBodies())
      void this.hydration.hydrateLoaded(() =>
        this.detailView.needsFullBodies(),
      );
  }

  beginInitialLoad(
    options: SessionDetailBeginInitialLoadOptions = {},
  ): SessionDetailInitialLoadLifecycle {
    const epoch = this.resetForInitialLoad();
    return {
      restoredFromSnapshot: Boolean(options.warmSnapshot),
      completeReveal: (processors) =>
        this.completeInitialReveal(epoch, processors),
    };
  }

  private resetForInitialLoad(): number {
    this.initialLoadEpoch += 1;
    this.initialLoadComplete = false;
    this.discardWindow();
    resetSessionDetailStreamBuffer(this.streamBuffer);
    return this.initialLoadEpoch;
  }

  dispatch(action: SessionDetailAction): SessionDetailState | undefined {
    return this.cache.dispatch(this.entryKey, action);
  }

  applyStreamMessage(
    message: Message,
    options: SessionDetailApplyStreamMessageOptions = {},
  ): SessionDetailState | undefined {
    return this.dispatchTranscriptAction(
      {
        type: "applyStreamMessage",
        message,
        fromBufferedReplay: options.fromBufferedReplay,
        streamingEnabled: options.streamingEnabled,
      },
      { structuralMessages: [message] },
    );
  }

  setActiveWindowFollowingBottom(followingBottom: boolean): void {
    if (this.activeWindowFollowingBottom === followingBottom) {
      return;
    }
    this.activeWindowFollowingBottom = followingBottom;
    if (followingBottom) {
      this.maybeTrimActiveWindow(false);
    }
  }

  suppressActiveWindowTrimForHistoryExpansion(): void {
    this.activeWindowHistoryExpanded = true;
    this.activeWindowCourtesyExpanded = true;
    this.activeWindowPendingCandidate = undefined;
  }

  readSelected<T>(selector: SessionDetailReadSelector<T>): T | undefined {
    return this.cache.readSelected(this.entryKey, selector);
  }

  readRouteSnapshot(): SessionRouteSnapshot | undefined {
    return this.cache.readRouteSnapshot(this.entryKey);
  }

  writeRouteSnapshot(snapshot: SessionRouteSnapshot): boolean {
    return this.cache.writeRouteSnapshot(this.entryKey, snapshot);
  }

  readInitialRouteSnapshot(
    policy: SessionDetailRouteSnapshotReadPolicy,
  ): SessionRouteSnapshot | undefined {
    if (!policy.enabled) {
      return undefined;
    }
    return this.readRouteSnapshot();
  }

  writeInitialRouteSnapshot(
    snapshot: SessionRouteSnapshot,
    policy: SessionDetailRouteSnapshotWritePolicy,
  ): boolean {
    if (!policy.enabled) {
      return false;
    }
    return this.writeRouteSnapshot({
      ...snapshot,
      scrollSnapshot: policy.retainScrollSnapshot
        ? snapshot.scrollSnapshot
        : undefined,
    });
  }

  writeCurrentRouteSnapshot({
    scrollSnapshot,
    ...policy
  }: SessionDetailCurrentRouteSnapshotWritePolicy): boolean {
    if (!policy.enabled) {
      return false;
    }
    const snapshot = this.readRouteSnapshot();
    if (!snapshot) {
      return false;
    }
    return this.writeInitialRouteSnapshot(
      {
        ...snapshot,
        scrollSnapshot,
      },
      policy,
    );
  }

  cleanupCurrentRouteSnapshot(
    policy: SessionDetailCurrentRouteSnapshotWritePolicy,
  ): boolean {
    if (this.writeCurrentRouteSnapshot(policy)) {
      return true;
    }
    this.deleteEntry();
    return false;
  }

  replaceRouteSnapshot(snapshot: SessionRouteSnapshot): boolean {
    const replaced = this.cache.replaceRouteSnapshot(this.entryKey, snapshot);
    if (replaced) {
      this.discardWindow();
      this.invalidateActiveWindowStructure();
      this.maybeTrimActiveWindow(false);
      this.completeLoadedBodies(snapshot.messages);
    }
    return replaced;
  }

  /** Requests made for the window loaded until now no longer apply. */
  private discardWindow(): void {
    this.window.abort();
    if (!this.closed) this.window = new AbortController();
    this.hydration.reset();
  }

  resetEntryState(): void {
    this.discardWindow();
    this.cache.resetEntryState(this.entryKey);
    this.invalidateActiveWindowStructure();
  }

  /** Hold the entry for a mounted view, following its choice of view. */
  retain(): () => void {
    const release = this.cache.retain(this.entryKey);
    this.holds += 1;
    if (this.closed) {
      this.closed = false;
      this.window = new AbortController();
    }
    const unsubscribe = this.detailView.subscribe(() => {
      if (!this.hydration.hasSeenTrimmedRows()) return;
      this.completeLoadedBodies(
        this.readSelected(selectSessionDetailMessages) ?? [],
      );
    });
    return () => {
      unsubscribe();
      this.holds -= 1;
      this.closed = this.holds === 0;
      this.discardWindow();
      release();
    };
  }

  subscribe<T>(
    selector: SessionDetailSelector<T>,
    listener: () => void,
    equality?: SessionDetailEquality<T>,
  ): () => void {
    return this.cache.subscribe(this.entryKey, selector, listener, equality);
  }

  readScrollSnapshot(): SessionRouteScrollSnapshot | undefined {
    return this.cache.readScrollSnapshot(this.entryKey);
  }

  patchScrollSnapshot(snapshot: SessionRouteScrollSnapshot): void {
    this.cache.patchScrollSnapshot(this.entryKey, snapshot);
  }

  deleteEntry(): boolean {
    return this.cache.deleteEntry(this.entryKey);
  }

  getEntryApproxBytes(): number | undefined {
    return this.cache
      .getStats()
      .entries.find((entry) => entry.key === this.entryKeyString)?.approxBytes;
  }

  buildLoadProgress(
    stage: SessionLoadProgressStage,
    options: SessionDetailLoadProgressOptions = {},
  ): SessionLoadProgress {
    return createSessionLoadProgress(stage, {}, options.nowMs);
  }

  buildDataLoadProgress(
    stage: SessionLoadProgressStage,
    data: GetSessionResult,
    options: SessionDetailLoadProgressOptions = {},
  ): SessionLoadProgress {
    return createSessionLoadProgressForWindow(stage, {
      messageCount: data.messages.length,
      pagination: data.pagination,
      nowMs: options.nowMs,
    });
  }

  buildAppliedLoadProgress(
    stage: SessionLoadProgressStage,
    applied: SessionDetailAppliedWarmRefresh,
    options: SessionDetailLoadProgressOptions = {},
  ): SessionLoadProgress {
    return createSessionLoadProgressForWindow(stage, {
      messageCount: applied.messageCount,
      pagination: applied.pagination,
      nowMs: options.nowMs,
    });
  }

  buildRouteSnapshotLoadProgress(
    stage: SessionLoadProgressStage,
    snapshot: SessionRouteSnapshot,
    options: SessionDetailRouteSnapshotLoadProgressOptions = {},
  ): SessionLoadProgress {
    return createSessionLoadProgressForWindow(stage, {
      messageCount: options.messageCount ?? snapshot.messages.length,
      pagination: snapshot.pagination,
      nowMs: options.nowMs,
    });
  }

  buildInitialLoadDataReadyPerfDetail(
    data: GetSessionResult,
    options: SessionDetailDataReadyPerfOptions = {},
  ): Record<string, unknown> {
    return {
      messages: data.messages.length,
      provider: data.session.provider,
      totalMessages: data.pagination?.totalMessageCount,
      hasOlderMessages: data.pagination?.hasOlderMessages,
      ...(options.restoredFromSnapshot && { restoredFromSnapshot: true }),
      ...(options.appliedAfterSnapshotHydration && {
        appliedAfterSnapshotHydration: true,
      }),
    };
  }

  buildInitialMessagesQueuedPerfDetail({
    snapshot,
    sourceMessageCount,
    provider,
    restoredFromSnapshot,
  }: SessionDetailMessagesQueuedPerfOptions): Record<string, unknown> {
    return {
      messages: sourceMessageCount,
      totalMessages: snapshot.messages.length,
      provider,
      ...(restoredFromSnapshot && { restoredFromSnapshot: true }),
    };
  }

  buildInitialLoadCompletePerfDetail(
    sourceMessageCount: number,
    options: SessionDetailRestoredPerfOptions = {},
  ): Record<string, unknown> {
    return {
      messages: sourceMessageCount,
      ...(options.restoredFromSnapshot && { restoredFromSnapshot: true }),
    };
  }

  buildInitialLoadErrorPerfDetail(
    error: unknown,
    options: SessionDetailRestoredPerfOptions = {},
  ): Record<string, unknown> {
    return {
      message: error instanceof Error ? error.message : String(error),
      ...(options.restoredFromSnapshot && { restoredFromSnapshot: true }),
    };
  }

  buildInitialRevealCompletion({
    snapshot,
    sourceMessageCount,
    provider,
    restoredFromSnapshot,
    nowMs,
  }: SessionDetailInitialRevealCompletionInput): SessionDetailInitialRevealCompletion {
    return {
      snapshot,
      messagesQueuedPerfDetail: this.buildInitialMessagesQueuedPerfDetail({
        snapshot,
        sourceMessageCount,
        provider,
        restoredFromSnapshot,
      }),
      loadCompleteProgress: this.buildRouteSnapshotLoadProgress(
        "complete",
        snapshot,
        { nowMs },
      ),
      loadCompletePerfDetail: this.buildInitialLoadCompletePerfDetail(
        sourceMessageCount,
        { restoredFromSnapshot },
      ),
    };
  }

  applyInitialLoad(data: GetSessionResult): SessionDetailAppliedInitialLoad {
    const sourceMessageCount = data.messages.length;
    this.dispatchTranscriptAction(
      {
        type: "loadPersistedTranscript",
        messages: data.messages,
        session: data.session,
        pagination: data.pagination,
      },
      { invalidateStructure: true },
    );
    return {
      messageCount: sourceMessageCount,
      pagination: data.pagination,
      sourceMessageCount,
    };
  }

  applyWarmRefresh(
    data: GetSessionResult,
    options: SessionDetailWarmRefreshOptions,
  ): SessionDetailAppliedWarmRefresh {
    const sourceMessageCount = data.messages.length;
    if (!options.warmSnapshot) {
      return {
        messageCount: sourceMessageCount,
        pagination: data.pagination,
        sourceMessageCount,
      };
    }

    if (options.initialAfterMessageId === undefined) {
      this.dispatchTranscriptAction(
        {
          type: "loadPersistedTranscript",
          messages: data.messages,
          session: data.session,
          pagination: data.pagination,
        },
        { invalidateStructure: true },
      );
      return {
        messageCount: sourceMessageCount,
        pagination: data.pagination,
        sourceMessageCount,
      };
    }

    if (data.pagination) {
      this.dispatchTranscriptAction(
        {
          type: "replaceTailWindow",
          messages: data.messages,
          session: data.session,
          pagination: data.pagination,
        },
        { invalidateStructure: true },
      );
      return {
        messageCount: sourceMessageCount,
        pagination: data.pagination,
        sourceMessageCount,
      };
    }

    this.dispatchTranscriptAction(
      {
        type: "applyCatchupMessages",
        session: data.session,
        messages: data.messages,
      },
      { structuralMessages: data.messages },
    );
    const merged = this.readSelected(selectSessionDetailRuntimeSnapshot);
    return {
      messageCount: merged?.messages.length ?? sourceMessageCount,
      pagination: merged?.pagination,
      sourceMessageCount,
    };
  }

  applyIncrementalRefresh(
    data: GetSessionResult,
    options: SessionDetailIncrementalRefreshOptions,
  ): SessionDetailAppliedIncrementalRefresh {
    const sourceMessageCount = data.messages.length;
    if (sourceMessageCount === 0) {
      const current = this.readSelected(selectSessionDetailRuntimeSnapshot);
      return {
        applied: false,
        messageCount: current?.messages.length ?? 0,
        pagination: current?.pagination,
        sourceMessageCount,
      };
    }

    if (options.afterMessageId !== undefined && data.pagination) {
      this.dispatchTranscriptAction(
        {
          type: "replaceTailWindow",
          messages: data.messages,
          session: data.session,
          pagination: data.pagination,
        },
        { invalidateStructure: true },
      );
      return {
        applied: true,
        messageCount: sourceMessageCount,
        pagination: data.pagination,
        sourceMessageCount,
      };
    }

    this.dispatchTranscriptAction(
      {
        type: "applyCatchupMessages",
        messages: data.messages,
        session: data.session,
        pagination: data.pagination,
      },
      { structuralMessages: data.messages },
    );
    const merged = this.readSelected(selectSessionDetailRuntimeSnapshot);
    return {
      applied: true,
      messageCount: merged?.messages.length ?? sourceMessageCount,
      pagination: merged?.pagination,
      sourceMessageCount,
    };
  }

  applyFullTailReconciliation(
    data: GetSessionResult,
  ): SessionDetailAppliedWarmRefresh {
    const sourceMessageCount = data.messages.length;
    this.dispatchTranscriptAction(
      {
        type: "replaceTailWindow",
        messages: data.messages,
        session: data.session,
        pagination: data.pagination,
      },
      { invalidateStructure: true },
    );
    return {
      messageCount: sourceMessageCount,
      pagination: data.pagination,
      sourceMessageCount,
    };
  }

  buildOlderPageRequest(): SessionDetailOlderPageRequest {
    const pagination = this.readSelected(selectSessionDetailPagination);
    if (!pagination?.hasOlderMessages || !pagination.truncatedBeforeMessageId) {
      return { requested: false };
    }
    return {
      requested: true,
      input: {
        projectId: this.entryKey.projectId,
        sessionId: this.entryKey.sessionId,
        tailCompactions: 2,
        beforeMessageId: pagination.truncatedBeforeMessageId,
      },
    };
  }

  applyOlderPage(data: GetSessionResult): SessionDetailAppliedOlderPage {
    const sourceMessageCount = data.messages.length;
    this.suppressActiveWindowTrimForHistoryExpansion();
    this.dispatch({
      type: "prependOlderMessages",
      messages: data.messages,
      pagination: data.pagination,
    });
    this.completeLoadedBodies(data.messages);
    const merged = this.readSelected(selectSessionDetailRuntimeSnapshot);
    return {
      messageCount: merged?.messages.length ?? sourceMessageCount,
      pagination: merged?.pagination ?? data.pagination,
      sourceMessageCount,
    };
  }

  buildRevealSnapshot(
    fallback: SessionDetailRevealSnapshotInput,
  ): SessionDetailRevealSnapshotResult {
    const selected = this.readSelected(selectSessionDetailRuntimeSnapshot);
    return buildSessionDetailRevealSnapshot({
      selected: selected
        ? {
            ...selected,
            scrollSnapshot: this.readScrollSnapshot(),
          }
        : undefined,
      fallback: {
        ...fallback,
        maxPersistedTimestampMs:
          selected?.maxPersistedTimestampMs ?? Number.NEGATIVE_INFINITY,
      },
    });
  }

  getCacheableRevealSnapshot(
    reveal: SessionDetailRevealSnapshotResult,
  ): SessionRouteSnapshot | undefined {
    return getCacheableSessionDetailRevealSnapshot(reveal);
  }

  writeCacheableRevealSnapshot(
    reveal: SessionDetailRevealSnapshotResult,
    policy: SessionDetailRouteSnapshotWritePolicy,
  ): boolean {
    const cacheableSnapshot = this.getCacheableRevealSnapshot(reveal);
    if (!cacheableSnapshot) {
      return false;
    }
    return this.writeInitialRouteSnapshot(cacheableSnapshot, policy);
  }

  buildLoadCompleteResult(
    data: GetSessionResult,
  ): SessionDetailLoadCompleteResult {
    return {
      session: data.session,
      status: data.ownership,
      pendingInputRequest: data.pendingInputRequest,
      slashCommands: data.slashCommands,
      deferredMessages: data.deferredMessages,
    };
  }

  buildProviderRuntimeStatusSnapshot(
    data: SessionDetailProviderRuntimeStatusInput,
  ): ProviderRuntimeStatusSnapshot {
    return {
      sessionId: this.entryKey.sessionId,
      projectId: this.entryKey.projectId,
      providerRuntimeStatus: data.providerRuntimeStatus ?? null,
    };
  }

  private completeInitialReveal(
    epoch: number,
    processors: SessionDetailStreamProcessors,
  ): boolean {
    if (epoch !== this.initialLoadEpoch) {
      return false;
    }
    this.initialLoadComplete = true;
    this.flushBufferedStream(processors);
    return true;
  }

  handleStreamMessage(
    message: Message,
    processMessage: SessionDetailStreamProcessors["processMessage"],
  ): void {
    if (!this.initialLoadComplete) {
      bufferSessionDetailStreamMessage(this.streamBuffer, message);
      return;
    }
    processMessage(message);
  }

  handleStreamSubagentMessage(
    message: Message,
    agentId: string,
    processSubagentMessage: SessionDetailStreamProcessors["processSubagentMessage"],
  ): void {
    if (!this.initialLoadComplete) {
      bufferSessionDetailStreamSubagentMessage(
        this.streamBuffer,
        message,
        agentId,
      );
      return;
    }
    processSubagentMessage(message, agentId);
  }

  runExclusiveFetchNewMessages(task: SessionDetailFetchTask): Promise<void> {
    if (this.fetchNewMessagesInFlight) {
      this.fetchNewMessagesPendingTask = task;
      return this.fetchNewMessagesInFlight;
    }

    let resolveRequest!: () => void;
    let rejectRequest!: (reason: unknown) => void;
    const request = new Promise<void>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this.fetchNewMessagesInFlight = request;
    void this.drainFetchNewMessages(task).then(resolveRequest, rejectRequest);
    return request;
  }

  private async drainFetchNewMessages(
    initialTask: SessionDetailFetchTask,
  ): Promise<void> {
    let nextTask: SessionDetailFetchTask | null = initialTask;
    let firstError: unknown;
    let failed = false;
    let repeats = 0;

    while (nextTask) {
      const task: SessionDetailFetchTask = nextTask;
      this.fetchNewMessagesPendingTask = null;
      let overtaken = false;
      try {
        overtaken = (await task()) === "overtaken";
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
      if (this.trims && this.closed) break;
      nextTask =
        this.fetchNewMessagesPendingTask ??
        (overtaken && ++repeats <= OVERTAKEN_LIMIT ? task : null);
    }

    this.fetchNewMessagesInFlight = null;
    if (failed) throw firstError;
  }

  private flushBufferedStream(processors: SessionDetailStreamProcessors): void {
    const buffer = drainSessionDetailStreamBuffer(this.streamBuffer);
    for (const item of buffer) {
      if (item.type === "message") {
        processors.processMessage(item.message, true);
      } else {
        processors.processSubagentMessage(item.message, item.agentId);
      }
    }
  }

  private dispatchTranscriptAction(
    action: SessionDetailAction,
    change: {
      invalidateStructure?: boolean;
      structuralMessages?: readonly Message[];
    },
  ): SessionDetailState | undefined {
    const previousMessages = this.readSelected(selectSessionDetailMessages);
    const next = this.dispatch(action);
    if (!next || next.messages === previousMessages) {
      return next;
    }

    const completedTranscriptGrowth =
      next.messages.length > (previousMessages?.length ?? 0);
    if (change.invalidateStructure) {
      this.discardWindow();
      if (this.fullWindowRequired && !next.messages.some(isBodyTrimmed)) {
        this.fullWindowRequired = false;
      }
      this.invalidateActiveWindowStructure();
      this.completeLoadedBodies(next.messages);
    } else if (change.structuralMessages) {
      this.completeLoadedBodies(change.structuralMessages);
      let sawStructural = false;
      let sawUserTurn = false;
      for (const message of change.structuralMessages) {
        const kind = getActiveWindowStructuralKind(message);
        if (kind !== null) {
          sawStructural = true;
          if (kind === "user_turn") {
            sawUserTurn = true;
          }
        }
      }
      if (sawUserTurn && this.activeWindowHistoryExpanded) {
        this.activeWindowHistoryExpanded = false;
      }
      if (sawStructural) {
        this.activeWindowStructuralRevision += 1;
        this.activeWindowPendingCandidate = undefined;
      }
    }
    this.maybeTrimActiveWindow(completedTranscriptGrowth);
    return next;
  }

  private invalidateActiveWindowStructure(): void {
    this.activeWindowStructuralRevision += 1;
    this.activeWindowPendingCandidate = undefined;
  }

  private maybeTrimActiveWindow(completedTranscriptGrowth: boolean): void {
    const nowMs = this.activeWindowTrimNowMs();
    if (
      !shouldConsiderActiveWindowTrim({
        enabled: this.activeWindowTrimEnabled(),
        followingBottom: this.activeWindowFollowingBottom,
        historyExpanded: this.activeWindowHistoryExpanded,
        tailFrom: this.entryKey.tailFrom,
        structuralRevision: this.activeWindowStructuralRevision,
        lastEvaluatedStructuralRevision:
          this.activeWindowLastEvaluatedStructuralRevision,
        completedTranscriptGrowth,
        pendingCandidateEligibleAfterMs:
          this.activeWindowPendingCandidate?.eligibleAfterMs,
        nowMs,
      })
    ) {
      return;
    }

    const pendingCandidate = this.activeWindowPendingCandidate;
    if (
      this.activeWindowStructuralRevision ===
        this.activeWindowLastEvaluatedStructuralRevision &&
      pendingCandidate &&
      nowMs > pendingCandidate.eligibleAfterMs
    ) {
      this.activeWindowPendingCandidate = undefined;
      this.dispatchActiveWindowTrim(pendingCandidate, nowMs);
      return;
    }

    const messages = this.readSelected(selectSessionDetailMessages);
    if (!messages) {
      return;
    }
    const effectiveTailTurns =
      this.entryKey.tailTurns ??
      (this.activeWindowCourtesyExpanded
        ? EXPANDED_HISTORY_COURTESY_TURN_TARGET
        : undefined);
    const result = this.activeWindowTrimPlanner({
      messages,
      nowMs,
      tailTurns: effectiveTailTurns,
    });
    this.activeWindowLastEvaluatedStructuralRevision =
      this.activeWindowStructuralRevision;
    this.activeWindowPendingCandidate =
      result.kind === "deferred" ? result.candidate : undefined;
    if (result.kind === "ready") {
      this.dispatchActiveWindowTrim(result.candidate, nowMs);
    }
  }

  private dispatchActiveWindowTrim(
    candidate: ActiveWindowTrimCandidate,
    nowMs: number,
  ): void {
    const previousRevision =
      this.readSelected(selectSessionDetailActiveWindowTrimRevision) ?? 0;
    const next = this.dispatch({
      type: "trimLoadedWindow",
      startMessageId: candidate.startMessageId,
      reason: candidate.reason,
      nowMs,
    });
    if (!next || next.activeWindowTrimRevision === previousRevision) {
      return;
    }

    const scrollSnapshot = this.readScrollSnapshot();
    if (scrollSnapshot) {
      const { anchor: _removedAnchor, ...retainedScrollSnapshot } =
        scrollSnapshot;
      this.patchScrollSnapshot({
        ...retainedScrollSnapshot,
        atBottom: true,
        updatedAtMs: nowMs,
      });
    }
  }
}

export function createSessionDetailCoordinator(
  input: SessionDetailCoordinatorInput,
): SessionDetailCoordinator {
  return new SessionDetailCoordinator(input);
}
