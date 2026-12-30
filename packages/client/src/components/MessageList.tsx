import type { BtwAsideTimelineItem } from "./chunkedTimelinePrepend";
import {
  getTimelineRowRenderWeight,
  getTimelineRowTargetIds,
  useChunkedTimelinePrepend,
} from "./chunkedTimelinePrepend";
import { LoadOlderMessages } from "./LoadOlderMessages";
import itemStyles from "./RenderItemComponent.module.css";
import { TranscriptRenderProgress } from "./TranscriptRenderProgress";
import type {
  MarkdownAugment,
  TranscriptDisplayObject,
} from "@yep-anywhere/shared";
import {
  createElement,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { useAsyncQuestionNavigation } from "../hooks/useAsyncQuestionNavigation";
import { useInitialTranscriptScroll } from "../hooks/useInitialTranscriptScroll";
import {
  useConversationViewPreferences,
  useConversationViewState,
} from "../hooks/useConversationViewState";
import { useDisclosureOwnerPruning } from "../hooks/useDisclosureOwnerPruning";
import { useHistorySearchWindow } from "../hooks/useHistorySearchWindow";
import {
  type PendingOlderPageScroll,
  useOlderTranscriptPages,
} from "../hooks/useOlderTranscriptPages";
import {
  type ProgressiveRenderPauseSignal,
  useProgressiveTranscript,
  useProgressiveTranscriptHydration,
} from "../hooks/useProgressiveTranscript";
import { useTranscriptDisclosureActions } from "../hooks/useTranscriptDisclosureActions";
import {
  useTranscriptDisplayItems,
  useTranscriptTurnGroups,
} from "../hooks/useTranscriptDisplayItems";
import { useTranscriptKeyboard } from "../hooks/useTranscriptKeyboard";
import { useTranscriptRenderItems } from "../hooks/useTranscriptRenderItems";
import {
  useThinkingArrival,
  useThinkingItemToggles,
  useTranscriptThinking,
} from "../hooks/useTranscriptThinking";
import {
  useTranscriptPromptAnchors,
  useTranscriptTimelineEntries,
  useTranscriptTimelineRows,
} from "../hooks/useTranscriptTimelineRows";
import {
  SessionRewindProvider,
  useSessionRewind,
} from "../contexts/SessionRewindContext";
import type { QueuedEffortContext } from "./QueuedEffortBadge";
import { getConversationViewPreference } from "../hooks/useConversationView";
import { useWiderConversationActivityPreviews } from "../hooks/useWiderConversationActivityPreviews";
import { useRenderedTranscriptMessages } from "../hooks/useRenderedTranscriptMessages";
import { useMessageListIsearch } from "../hooks/useMessageListIsearch";
import { useTranscriptSearchJumps } from "../hooks/useTranscriptSearchJumps";
import { useSelectionActions } from "../hooks/useMessageListSelectionQuote";
import { useRelativeNow } from "../hooks/useRelativeNow";
import { useRecentProjectPathLinks } from "../hooks/useRecentProjectPathLinks";
import { useTranscriptFollow } from "../hooks/useTranscriptFollow";
import { useTranscriptHeightPreservation } from "../hooks/useTranscriptHeightPreservation";
import { useTranscriptMarginSteps } from "../hooks/useTranscriptMarginSteps";
import {
  useTranscriptPosition,
  useTranscriptPositionHover,
} from "../hooks/useTranscriptPosition";
import { useTranscriptRenderWindow } from "../hooks/useTranscriptRenderWindow";
import { useTranscriptDragSelection } from "../hooks/useTranscriptDragSelection";
import { useTranscriptRenderTargets } from "../hooks/useTranscriptRenderTargets";
import { useTranscriptResizeFollow } from "../hooks/useTranscriptResizeFollow";
import { useTranscriptScrollIntent } from "../hooks/useTranscriptScrollIntent";
import {
  type ScrollToTurnRequest,
  useTranscriptScrollRequests,
} from "../hooks/useTranscriptScrollRequests";
import {
  useTranscriptScrollSnapshot,
  useTranscriptScrollSnapshotPublishing,
} from "../hooks/useTranscriptScrollSnapshots";
import { highResolutionNowMs } from "../lib/highResolutionNow";
import { useI18n } from "../i18n";
import { MessageFollowButton } from "./MessageFollowButton";
import { createRememberedDisclosureStateRegistry } from "../contexts/RememberedDisclosureStateContext";
import { SessionMediaGalleryProvider } from "../contexts/SessionMediaGalleryContext";
import { TrimmedRowsProvider } from "../contexts/TrimmedRowsContext";
import { QuoteReplyProvider } from "../contexts/QuoteReplyContext";
import type {
  ComposerDraftSignal,
  ComposerEditAvailabilityStore,
} from "../lib/composerDraftSignal";
import { isBrowserDebugPerformanceRecording } from "../lib/browserDebugPerformance";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { GetSessionResult } from "../lib/sourceRuntimeTypes";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import { isInteractiveScrollTarget } from "../lib/messageListScrollTargets";
import type { ActiveToolApproval } from "@yep-anywhere/shared/transcript/types";
import {
  decideSessionScrollRestore,
  DEFAULT_SESSION_SCROLL_BEHAVIOR_MODE,
  FOLLOW_BOTTOM_TOLERANCE_PX,
  type SessionScrollBehaviorMode,
} from "../lib/sessionScrollBehavior";
import { querySessionRouteLayerElement } from "../lib/sessionRouteLayer";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import { useSessionViewerResumeRevision } from "../lib/sessionViewerController";
import type { MessageHydration } from "../lib/sessionDetail/messageHydration";
import type { CommentAnchor } from "../lib/commentAnchors";
import type { Message } from "../types";
import { useSessionViewerSessionId } from "../contexts/SessionViewerContext";
import {
  ComposerTailRows,
  type DeferredMessage,
  type InlineProjectQueueMessage,
  type PendingMessage,
} from "./ComposerTailRows";
import { ProcessingIndicator } from "./ProcessingIndicator";
import type { BangCommandHandlers } from "./BangCommandDisplayObject";
import { useWorkflowTags } from "../hooks/useWorkflowTags";
import { useWorkflowSchemaFiles } from "../hooks/useWorkflowSchemaFiles";
import { TranscriptTimelineRows } from "./TranscriptTimelineRows";
import { UserTurnNavigator } from "./UserTurnNavigator";
import { Spinner } from "./ui/Spinner";
import styles from "./MessageList.module.css";
import { useMcpAppViewsEnabled } from "../hooks/useMcpAppViewsEnabled";
const EMPTY_TRANSCRIPT_DISPLAY_OBJECTS: readonly TranscriptDisplayObject[] = [];

interface Props {
  messages: Message[];
  transcriptDisplayObjects?: readonly TranscriptDisplayObject[];
  /** Fetches the bodies that trimmed loading left out of `messages`. */
  messageHydration?: MessageHydration;
  provider?: string;
  isStreaming?: boolean;
  isProcessing?: boolean;
  /** True when context is being compressed */
  isCompacting?: boolean;
  /** Increment this to force scroll to bottom (e.g., when user sends a message) */
  scrollTrigger?: number;
  /**
   * Request to scroll the transcript to a render row by id (e.g. the composer
   * recall drawer's go-to-turn control). `token` distinguishes repeat requests
   * for the same id. Resolved via `scrollToRenderId` / `findRenderRow`.
   */
  scrollToTurnRequest?: ScrollToTurnRequest | null;
  /** Messages waiting for server confirmation (shown as "Sending...") */
  pendingMessages?: PendingMessage[];
  /** Deferred messages queued server-side (shown as "Queued") */
  deferredMessages?: DeferredMessage[];
  queuedEffortContext?: QueuedEffortContext;
  /** Project Queue items targeting this session (shown below local queue). */
  projectQueueMessages?: InlineProjectQueueMessage[];
  /** Whether global Project Queue dispatch is paused. */
  projectQueueDispatchPaused?: boolean;
  /** Whether global Project Queue pause state is changing. */
  projectQueueDispatchMutating?: boolean;
  /** YA-owned /btw cards that have entered the scrollback timeline. */
  btwAsides?: BtwAsideTimelineItem[];
  /** Focus this /btw aside for follow-up turns. */
  onFocusBtwAside?: (asideId: string) => void;
  /** Exit focused /btw follow-up mode. */
  onDoneBtwAside?: () => void;
  /** Interrupt/abort a running /btw aside. */
  onStopBtwAside?: (asideId: string) => void;
  /** Toggle the inline /btw transcript preview. */
  onToggleBtwAsideExpanded?: (asideId: string) => void;
  /** Insert a /btw transcript turn into the Mother composer. */
  onTransferBtwAsideTurn?: (text: string) => void;
  /** Append quoted assistant output to the composer. */
  onQuoteSelection?: (quotedText: string) => string | null;
  /**
   * Receives the transcript's quote-a-block handler, so a file viewer opened
   * from outside the transcript (the `/v` command) quotes the way one opened
   * from a transcript link does.
   */
  quoteTextBlockRef?: RefObject<((anchor: CommentAnchor) => void) | null>;
  /** Open a same-project new-session composer seeded from selected output. */
  onStartNewSessionFromSelection?: (prefill: string) => void;
  /** Stable draft-change stream for quote tint reconciliation. */
  composerDraftSignal?: ComposerDraftSignal;
  /** Leaf-subscribed availability for moving queued text into the composer. */
  composerEditAvailabilityStore?: ComposerEditAvailabilityStore;
  /** Clear all comment anchors after the quoted turn is sent. */
  quoteClearSignal?: number;
  /** Callback to cancel a deferred message */
  onCancelDeferred?: (tempId: string) => void;
  /** Cancel the running /clearloop without stopping in-flight work. */
  onCancelClearloop?: () => void;
  /** Move a live deferred message back into an empty composer. */
  onEditDeferred?: (tempId: string) => void;
  /** Callback to cancel an optimistic steering send before the provider acts. */
  onCancelUnconfirmedUserMessage?: (tempId: string) => void;
  /** Steer a queued message, and those queued before it, into the session now */
  onSteerDeferred?: (tempId: string) => void;
  /** Offer that on regular queued messages too, not only on patient ones. */
  steersRegularQueued?: boolean;
  /** Release a patient item whose compact-first attempt failed. */
  onDeliverDeferredWithoutCompaction?: (tempId: string) => void;
  /** Callback to resume a restart-paused recovered queue entry */
  onResumeRecoveredDeferred?: (queueId: string) => void;
  /** Steer a restart-paused recovered entry, and earlier patient entries, into the session now */
  onSteerRecoveredDeferred?: (queueId: string) => void;
  /** Callback to delete a restart-paused recovered queue entry */
  onDeleteRecoveredDeferred?: (queueId: string) => void;
  /** Callback to cancel a Project Queue item */
  onCancelProjectQueueMessage?: (itemId: string) => void;
  /** Move a Project Queue item back into an empty composer. */
  onEditProjectQueueMessage?: (itemId: string) => void;
  /** Force a Project Queue item into the active session now. */
  onSteerProjectQueueMessage?: (itemId: string) => void;
  /** Resume global Project Queue dispatch from an inline item. */
  onResumeProjectQueueDispatch?: () => void;
  /** Callback to correct the latest actually-sent user message */
  onCorrectLatestUserMessage?: (messageId: string, content: string) => void;
  /** Callback to aggressively reload the client transcript from a user turn */
  onTrimBeforeUserMessage?: (messageId: string) => void;
  /** Fork the session from just before the given user message (real prefix fork only). */
  onForkBeforeUserMessage?: (messageId: string) => void;
  /** Fork after the completed turn for this user message, optionally with a summary. */
  onForkAfterUserMessage?: (messageId: string) => void;
  /** Enter the explicit fork-after-with-summary workflow for this user turn. */
  onForkAfterSummaryUserMessage?: (messageId: string) => void;
  /** The latest response is active, so after-turn boundaries are disabled. */
  forkAfterUserMessageDisabled?: boolean;
  /** Copy the given user turn's text (turn-notch context menu). */
  onCopyUserMessage?: (messageId: string) => void;
  /** Open a new session from this turn's in-memory conversation source. */
  onHandoffFromUserMessage?: (
    messageId: string,
    options: { newTab: boolean },
  ) => void;
  /** Pre-rendered markdown HTML from server (keyed by message ID) */
  markdownAugments?: Record<string, MarkdownAugment>;
  /** Active tool approval - prevents matching orphaned tool from showing as interrupted */
  activeToolApproval?: ActiveToolApproval;
  /** Whether there are older messages not yet loaded */
  hasOlderMessages?: boolean;
  /** Cursor identifying the next older transcript page */
  olderMessagesCursor?: string | null;
  totalMessageCount?: number;
  /** Ephemeral signal incremented after an accepted active-window prefix trim. */
  activeWindowTrimRevision?: number;
  /** Whether older messages are currently being loaded */
  loadingOlder?: boolean;
  /** Whether older loading paused at its safety boundary before a user turn */
  olderLoadContinuationRequired?: boolean;
  /** Callback to load through older chunks to a user-turn boundary */
  onLoadOlderMessages?: () => void | Promise<void>;
  /** Read one bounded older page without retaining it in the active store. */
  onReadOlderSearchPage?: (
    beforeMessageId: string,
  ) => Promise<GetSessionResult>;
  /** Whether the client transcript is intentionally loaded from a recent tail */
  clientTailActive?: boolean;
  /** Render the recent transcript tail first, then hydrate older rows in batches. */
  progressiveRenderEnabled?: boolean;
  /** Show detailed progressive render text and progress bar while hydrating. */
  progressiveRenderStatusVisible?: boolean;
  /** Stable identity for one progressive initial-render cycle. */
  progressiveRenderKey?: string;
  /** Synchronous pause signal for retained-session layer swaps. */
  progressiveRenderPauseSignal?: ProgressiveRenderPauseSignal;
  /** Stable identity for ephemeral Conversation View history expansion. */
  conversationViewStateKey?: string;
  /** Force the shared Conversation View projection for an independent shell. */
  conversationViewEnabledOverride?: boolean;
  /** Whether a scrolled-away viewport offers the shared Follow affordance. */
  showFollowButton?: boolean;
  /** Optional floating container for the shared Follow affordance. */
  followButtonPortalTarget?: HTMLElement | null;
  /** Restore transient session chrome when Follow explicitly rejoins the tail. */
  onFollowCurrent?: () => void;
  initialScrollSnapshot?: SessionRouteScrollSnapshot | null;
  onScrollSnapshotChange?: (snapshot: SessionRouteScrollSnapshot) => void;
  /** Immediate live-tail intent; unlike route snapshots, this is not debounced. */
  onFollowingBottomChange?: (followingBottom: boolean) => void;
  scrollBehaviorMode?: SessionScrollBehaviorMode;
  inert?: boolean;
  transcriptPositionStore?: TranscriptPositionStore;
  onTranscriptPositionTimestampChange?: (timestampMs: number | null) => void;
  getForkSummaryTargetHref?: (targetSessionId: string) => string;
  onCancelForkSummary?: (objectId: string) => void;
  onToggleForkSummaryAutoOpen?: (objectId: string, value: boolean) => void;
  onFollowForkSummary?: (objectId: string) => void;
  bangCommandHandlers?: BangCommandHandlers;
}

export const MessageList = memo(function MessageList({
  messages,
  transcriptDisplayObjects = EMPTY_TRANSCRIPT_DISPLAY_OBJECTS,
  messageHydration,
  provider,
  isStreaming = false,
  isProcessing = false,
  isCompacting = false,
  scrollTrigger = 0,
  scrollToTurnRequest = null,
  pendingMessages = [],
  deferredMessages = [],
  queuedEffortContext,
  projectQueueMessages = [],
  projectQueueDispatchPaused = false,
  projectQueueDispatchMutating = false,
  btwAsides = [],
  onFocusBtwAside,
  onDoneBtwAside,
  onStopBtwAside,
  onToggleBtwAsideExpanded,
  onTransferBtwAsideTurn,
  onQuoteSelection,
  quoteTextBlockRef,
  onStartNewSessionFromSelection,
  composerDraftSignal,
  composerEditAvailabilityStore,
  quoteClearSignal = 0,
  onCancelDeferred,
  onCancelClearloop,
  onEditDeferred,
  onCancelUnconfirmedUserMessage,
  onSteerDeferred,
  steersRegularQueued,
  onDeliverDeferredWithoutCompaction,
  onResumeRecoveredDeferred,
  onSteerRecoveredDeferred,
  onDeleteRecoveredDeferred,
  onCancelProjectQueueMessage,
  onEditProjectQueueMessage,
  onSteerProjectQueueMessage,
  onResumeProjectQueueDispatch,
  onCorrectLatestUserMessage,
  onTrimBeforeUserMessage,
  onForkBeforeUserMessage,
  onForkAfterUserMessage,
  onForkAfterSummaryUserMessage,
  forkAfterUserMessageDisabled = false,
  onCopyUserMessage,
  onHandoffFromUserMessage,
  markdownAugments,
  activeToolApproval,
  hasOlderMessages = false,
  olderMessagesCursor = null,
  totalMessageCount,
  activeWindowTrimRevision = 0,
  loadingOlder = false,
  olderLoadContinuationRequired = false,
  onLoadOlderMessages,
  onReadOlderSearchPage,
  clientTailActive = false,
  progressiveRenderEnabled = false,
  progressiveRenderStatusVisible = true,
  progressiveRenderKey,
  progressiveRenderPauseSignal,
  conversationViewStateKey,
  conversationViewEnabledOverride,
  showFollowButton = true,
  followButtonPortalTarget,
  onFollowCurrent,
  initialScrollSnapshot = null,
  onScrollSnapshotChange,
  onFollowingBottomChange,
  scrollBehaviorMode = DEFAULT_SESSION_SCROLL_BEHAVIOR_MODE,
  inert = false,
  transcriptPositionStore,
  onTranscriptPositionTimestampChange,
  getForkSummaryTargetHref,
  onCancelForkSummary,
  onToggleForkSummaryAutoOpen,
  onFollowForkSummary,
  bangCommandHandlers,
}: Props) {
  const lastMessageTimestamp = messages.at(-1)?.timestamp;
  const lastMessageAtMs = useMemo(() => {
    const ms = Date.parse(lastMessageTimestamp ?? "");
    return Number.isFinite(ms) ? ms : null;
  }, [lastMessageTimestamp]);
  const sessionViewerSessionId = useSessionViewerSessionId();
  useSessionViewerResumeRevision();
  const { recentProjectPathLinksEnabled } = useRecentProjectPathLinks();
  const { workflowTagsEnabled } = useWorkflowTags();
  const { files: workflowSchemaFiles, resolve: resolveWorkflowSchemaFiles } =
    useWorkflowSchemaFiles(workflowTagsEnabled && !inert);
  const transcriptRenderStartedAtMs = isBrowserDebugPerformanceRecording()
    ? highResolutionNowMs()
    : null;
  const firstMessageId = messages[0] ? getMessageId(messages[0]) : null;
  const [conversationViewEnabled, setConversationViewEnabled] = useState(
    getConversationViewPreference,
  );
  const effectiveConversationViewEnabled =
    conversationViewEnabledOverride ?? conversationViewEnabled;
  const {
    clearHistorySearchWindow,
    historySearchStateKey,
    historySearchWindow,
    hydrateHistorySearchPage,
  } = useHistorySearchWindow({
    conversationViewStateKey,
    effectiveConversationViewEnabled,
    inert,
  });
  const renderedTranscriptMessages = useRenderedTranscriptMessages({
    activeWindowTrimRevision,
    firstMessageId,
    messages,
    olderMessagesCursor,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const loadOlderOnDemandRef = useRef<() => void>(() => {});
  const pendingOlderPageScrollRef = useRef<PendingOlderPageScroll | null>(null);
  const onFollowingBottomChangeRef = useRef(onFollowingBottomChange);
  onFollowingBottomChangeRef.current = onFollowingBottomChange;
  const position = useTranscriptPosition({
    transcriptPositionStore,
    onTranscriptPositionTimestampChange,
  });
  const rememberedDisclosureStateRegistry = useMemo(() => {
    // The registry belongs to one mounted session view, even though its
    // contents need no session key once that lifetime has been established.
    void conversationViewStateKey;
    return createRememberedDisclosureStateRegistry();
  }, [conversationViewStateKey]);
  const { t } = useI18n();
  const { widerConversationActivityPreviews } =
    useWiderConversationActivityPreviews();
  const nowMs = useRelativeNow();
  const mcpAppViews = useMcpAppViewsEnabled();
  const reportFollowingBottom = useCallback((followingBottom: boolean) => {
    onFollowingBottomChangeRef.current?.(followingBottom);
  }, []);

  const conversationView = useConversationViewState({
    conversationViewStateKey,
    effectiveConversationViewEnabled,
  });
  const follow = useTranscriptFollow({
    containerRef,
    isProcessing,
    isStreaming,
    position,
    reportFollowingBottom,
  });
  const {
    isInitialLoadRef,
    isScrolledToBottom,
    pendingInitialScrollRestoreRef,
    shouldAutoScrollRef,
    stopFollowingForUserScroll,
  } = follow;

  const { historySearchRenderIds, renderItems } = useTranscriptRenderItems({
    activeToolApproval,
    historySearchWindow,
    markdownAugments,
    olderMessagesCursor,
    provider,
    recentProjectPathLinksEnabled,
    renderedTranscriptMessages,
    resolveWorkflowSchemaFiles,
    t,
    transcriptDisplayObjects,
    workflowSchemaFiles,
    workflowTagsEnabled,
  });
  useDisclosureOwnerPruning({
    activeWindowTrimRevision,
    rememberedDisclosureStateRegistry,
    renderItems,
  });
  const thinking = useTranscriptThinking(renderItems);
  const { thinkingItemsVisible } = thinking;
  const sessionRewind = useSessionRewind();
  const {
    conversationWindow,
    displayRenderItems,
    visibleConversationThinkingPreviewSlots,
  } = useTranscriptDisplayItems({
    conversationView,
    effectiveConversationViewEnabled,
    expandedRewoundGroups: sessionRewind.expandedRewoundGroups,
    historySearchWindow,
    isProcessing,
    isStreaming,
    mcpAppViews,
    nowMs,
    renderItems,
    thinkingItemsVisible,
  });
  useThinkingArrival({
    containerRef,
    follow,
    provider,
    renderItems,
    thinking,
  });
  const turnGroups = useTranscriptTurnGroups({
    displayRenderItems,
    effectiveConversationViewEnabled,
    renderedTranscriptMessages,
    transcriptRenderStartedAtMs,
  });
  const search = useMessageListIsearch({
    containerRef,
    conversationViewEnabled: effectiveConversationViewEnabled,
    displayRenderItems,
    hasOlderMessages,
    historySearchCursor: olderMessagesCursor,
    loadedMessageCount: messages.length,
    totalMessageCount,
    historySearchContextKey: historySearchStateKey,
    hydratedHistoryCursor: historySearchWindow?.cursor ?? null,
    inert,
    onHydrateHistorySearchPage: hydrateHistorySearchPage,
    onReadOlderSearchPage,
    provider,
    recentProjectPathLinksEnabled,
    thinkingItemsVisible,
    turnGroups,
  });
  const { active: searchActive, getNavigatorAnchors } = search;
  // Latest render data for settled scroll reads. Scrolling only schedules one
  // trailing measurement; it never scans the transcript DOM on the hot path.
  const displayRenderItemsRef = useRef(displayRenderItems);
  displayRenderItemsRef.current = displayRenderItems;
  const asyncQuestions = useAsyncQuestions();
  const observeAsyncQuestions = asyncQuestions?.observe;
  useLayoutEffect(() => {
    if (!inert) observeAsyncQuestions?.(displayRenderItems);
  }, [displayRenderItems, inert, observeAsyncQuestions]);
  const turnGroupsRef = useRef(turnGroups);
  turnGroupsRef.current = turnGroups;
  const scrollSnapshot = useTranscriptScrollSnapshot({
    containerRef,
    displayRenderItemsRef,
    follow,
    position,
    turnActive: isProcessing || isStreaming,
    turnGroups,
    turnGroupsRef,
  });
  const {
    handlePreviewTimestampChange,
    handleTranscriptPointerLeave,
    handleTranscriptPointerOver,
  } = useTranscriptPositionHover({ displayRenderItems, position });
  const {
    anchoredRenderIds,
    alwaysShowQuoteCircles,
    paragraphQuoteCirclesEnabled,
    handleQuoteTextBlock,
    mobileSelectionActions,
    floatingSelectionActions,
    selectionContextMenu,
  } = useSelectionActions({
    containerRef,
    inert,
    onQuoteSelection,
    onStartNewSessionFromSelection,
    composerDraftSignal,
    quoteClearSignal,
    isInteractiveTarget: isInteractiveScrollTarget,
  });
  useEffect(() => {
    if (!quoteTextBlockRef) return;
    quoteTextBlockRef.current = handleQuoteTextBlock;
    return () => {
      if (quoteTextBlockRef.current === handleQuoteTextBlock)
        quoteTextBlockRef.current = null;
    };
  }, [handleQuoteTextBlock, quoteTextBlockRef]);
  const {
    composerTailRows,
    latestCorrectablePrompt,
    latestVisibleTimestampMs,
    visibleTimelineEntries,
  } = useTranscriptTimelineEntries({
    btwAsides,
    deferredMessages,
    displayRenderItems,
    nowMs,
    onCorrectLatestUserMessage,
    pendingMessages,
    projectQueueMessages,
    renderItems,
    visibleTurnGroups: search.visibleTurnGroups,
  });
  const progressive = useProgressiveTranscript({
    inert,
    isScrolledToBottom,
    progressiveRenderEnabled,
    progressiveRenderKey,
    progressiveRenderPauseSignal,
    searchActive,
    sessionViewerSessionId,
    visibleTimelineEntries,
  });
  const { progressiveRevealActive, progressiveTimelineEntries } = progressive;
  const timelineEntryRows = useTranscriptTimelineRows({
    latestCorrectablePrompt,
    latestVisibleTimestampMs,
    nowMs,
    progressiveTimelineEntries,
  });
  const chunkedTimelinePrepend = useChunkedTimelinePrepend(
    timelineEntryRows,
    pendingOlderPageScrollRef.current !== null,
  );
  const initialScrollRestoreDecision = decideSessionScrollRestore({
    mode: scrollBehaviorMode,
    snapshot: initialScrollSnapshot,
    topTolerancePx: FOLLOW_BOTTOM_TOLERANCE_PX,
  });
  const renderWindowPinnedId =
    pendingOlderPageScrollRef.current?.anchor?.id ??
    pendingInitialScrollRestoreRef.current?.anchor?.id ??
    (isInitialLoadRef.current &&
    initialScrollRestoreDecision === "restore-position"
      ? (initialScrollSnapshot?.anchor?.id ?? null)
      : null);
  const transcriptRenderWindow = useTranscriptRenderWindow({
    containerRef,
    followTail: isScrolledToBottom || shouldAutoScrollRef.current,
    getRowTargetIds: getTimelineRowTargetIds,
    getRowWeight: getTimelineRowRenderWeight,
    pinnedRenderId: renderWindowPinnedId,
    retainedRenderIds: useMemo(
      () => [
        ...anchoredRenderIds,
        ...(asyncQuestions?.retainedRenderIds ?? []),
      ],
      [anchoredRenderIds, asyncQuestions?.retainedRenderIds],
    ),
    rows: chunkedTimelinePrepend.rows,
  });
  const { canForkBeforePrompt, canTrimHistoryAnchor } =
    useTranscriptPromptAnchors({
      clientTailActive,
      conversationWindow,
      hasOlderMessages,
      historySearchRenderIds,
      timelineEntryRows,
    });
  useProgressiveTranscriptHydration({
    containerRef,
    follow,
    progressive,
    progressiveRenderPauseSignal,
    searchActive,
    sessionViewerSessionId,
    visibleTimelineEntries,
  });

  const { publishScrollSnapshot, scheduleSettledScrollState } =
    useTranscriptScrollSnapshotPublishing({
      activeWindowTrimRevision,
      containerRef,
      follow,
      inert,
      onScrollSnapshotChange,
      progressiveHydrationActive: progressive.progressiveHydrationActive,
      snapshot: scrollSnapshot,
    });

  const {
    getThinkingItemExpanded,
    noopToggleThinkingExpanded,
    toggleThinkingItemExpanded,
  } = useThinkingItemToggles(thinking);

  const { captureReadingPosition, preserveScrollAfterTranscriptHeightChange } =
    useTranscriptHeightPreservation({
      containerRef,
      conversationViewStateKey,
      follow,
    });

  useConversationViewPreferences({
    conversationView,
    conversationViewStateKey,
    preserveScrollAfterTranscriptHeightChange,
    setConversationViewEnabled,
  });

  // Expanding a rewound group inserts rows below its header; keep the header
  // fixed under the pointer instead of letting the list follow the tail.
  const toggleRewoundGroup = useCallback(
    (groupId: string) => {
      stopFollowingForUserScroll(containerRef.current?.parentElement);
      preserveScrollAfterTranscriptHeightChange(
        () => sessionRewind.toggleRewoundGroup(groupId),
        `rewound-group-${groupId}`,
        true,
      );
    },
    [
      preserveScrollAfterTranscriptHeightChange,
      sessionRewind.toggleRewoundGroup,
      stopFollowingForUserScroll,
    ],
  );
  const rewindContextValue = useMemo(
    () => ({ ...sessionRewind, toggleRewoundGroup }),
    [sessionRewind, toggleRewoundGroup],
  );

  const {
    handleMarginClick,
    handleMarginContextMenu,
    transcriptMarginNavigationEnabled,
  } = useTranscriptMarginSteps({ containerRef, follow });

  const {
    dismissConversationThinkingPreview,
    toggleConversationActivity,
    toggleConversationThinkingPreview,
    toggleThinkingItemsVisible,
    toggleThinkingLatestOnly,
  } = useTranscriptDisclosureActions({
    containerRef,
    conversationView,
    conversationViewStateKey,
    follow,
    preserveScrollAfterTranscriptHeightChange,
    renderItems,
    thinking,
    visibleConversationThinkingPreviewSlots,
  });

  const {
    navMotionCue,
    navMotionCueClearTimerRef,
    revealRenderTargetFrameRef,
    scrollToRenderId,
  } = useTranscriptRenderTargets({
    containerRef,
    follow,
    transcriptRenderWindow,
  });
  useAsyncQuestionNavigation({
    asyncQuestions,
    containerRef,
    follow,
    inert,
    progressiveRevealActive,
    revealRenderTargetFrameRef,
    scrollToRenderId,
    snapshot: scrollSnapshot,
    transcriptRenderWindow,
  });

  const searchJumps = useTranscriptSearchJumps({
    containerRef,
    follow,
    inert,
    preserveScrollAfterTranscriptHeightChange,
    progressive,
    scheduleSettledScrollState,
    scrollToRenderId,
    search,
  });
  const { handleSearchMatchSelect } = searchJumps;
  const { scrollToCurrent } = useTranscriptKeyboard({
    clearHistorySearchWindow,
    containerRef,
    follow,
    inert,
    loadOlderOnDemandRef,
    scheduleSettledScrollState,
    scrollToRenderId,
    search,
    searchJumps,
    toggleThinkingItemsVisible,
    transcriptRenderWindow,
  });
  const { handleLoadOlder, loadOlderBoundaryRef } = useOlderTranscriptPages({
    chunkedTimelinePrepend,
    containerRef,
    conversationView,
    conversationViewStateKey,
    conversationWindow,
    effectiveConversationViewEnabled,
    follow,
    hasOlderMessages,
    historySearchWindow,
    inert,
    loadingOlder,
    loadOlderOnDemandRef,
    olderMessagesCursor,
    onLoadOlderMessages,
    pendingOlderPageScrollRef,
    preserveScrollAfterTranscriptHeightChange,
    searchActive,
  });

  useTranscriptScrollIntent({
    containerRef,
    follow,
    inert,
    loadOlderOnDemandRef,
    scheduleSettledScrollState,
  });
  useTranscriptDragSelection(containerRef, isInteractiveScrollTarget, inert);

  useTranscriptResizeFollow({
    containerRef,
    follow,
    navMotionCueClearTimerRef,
    restoreRetainedScrollPosition: scrollSnapshot.restoreRetainedScrollPosition,
  });
  useTranscriptScrollRequests({
    follow,
    inert,
    progressiveRevealActive,
    scrollToRenderId,
    scrollToTurnRequest,
    scrollTrigger,
  });
  useInitialTranscriptScroll({
    containerRef,
    displayRenderItemCount: displayRenderItems.length,
    follow,
    initialScrollRestoreDecision,
    initialScrollSnapshot,
    mountedTimelineRowCount: timelineEntryRows.length,
    progressiveRevealActive,
    publishScrollSnapshot,
    snapshot: scrollSnapshot,
  });

  const handleFollowClick = useCallback(() => {
    pendingInitialScrollRestoreRef.current = null;
    scrollToCurrent();
    publishScrollSnapshot();
    onFollowCurrent?.();
  }, [
    onFollowCurrent,
    publishScrollSnapshot,
    scrollToCurrent,
    pendingInitialScrollRestoreRef,
  ]);
  const followButtonTarget =
    !isScrolledToBottom && typeof document !== "undefined"
      ? followButtonPortalTarget === undefined
        ? querySessionRouteLayerElement<HTMLElement>(
            "[data-session-input-inner]",
            containerRef.current,
          )
        : followButtonPortalTarget
      : null;
  const followButton =
    showFollowButton && !isScrolledToBottom ? (
      <MessageFollowButton
        elevated={!!followButtonPortalTarget}
        newOutputBelow={follow.newOutputBelowVisible}
        onClick={handleFollowClick}
      />
    ) : null;
  const transcript = createElement(
    SessionMediaGalleryProvider,
    {
      registry: rememberedDisclosureStateRegistry,
      items: renderItems,
      scrollToRenderId,
    },
    <SessionRewindProvider value={rewindContextValue}>
      <QuoteReplyProvider onQuoteTextBlock={handleQuoteTextBlock}>
        <UserTurnNavigator
          getAnchors={getNavigatorAnchors}
          messageListRef={containerRef}
          motionCue={navMotionCue}
          onNavigateStart={searchJumps.beginTurnNavigation}
          onSearchMatchSelect={handleSearchMatchSelect}
          onTrimAnchor={onTrimBeforeUserMessage}
          canTrimAnchor={canTrimHistoryAnchor}
          onForkBeforeAnchor={onForkBeforeUserMessage}
          onForkAfterAnchor={onForkAfterUserMessage}
          canForkAfterAnchor={canTrimHistoryAnchor}
          canForkBeforeAnchor={canForkBeforePrompt}
          forkAfterDisabled={forkAfterUserMessageDisabled}
          onCopyAnchor={onCopyUserMessage}
          canCopyAnchor={canTrimHistoryAnchor}
          onHandoffFromAnchor={onHandoffFromUserMessage}
          onPreviewTimestampChange={handlePreviewTimestampChange}
          getRenderIdTop={transcriptRenderWindow.getRenderIdTop}
          revealRenderId={transcriptRenderWindow.revealRenderId}
          searchState={search.searchState}
        />
        {search.renderSearchPanel(handleSearchMatchSelect)}
        {followButtonTarget && followButton
          ? createPortal(followButton, followButtonTarget)
          : followButton}
        {mobileSelectionActions}
        {selectionContextMenu}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: margin clicks step the outline; rows keep their own controls */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer-only outline stepping; keyboard users have the turn navigator */}
        <div
          className={[
            styles.messageList,
            progressiveRevealActive
              ? styles.messageListProgressiveHydrating
              : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-message-list
          data-message-list-progressive-hydrating={
            progressiveRevealActive || undefined
          }
          ref={containerRef}
          aria-busy={progressiveRevealActive ? true : undefined}
          data-transcript-render-weight={transcriptRenderWindow.totalWeight}
          onPointerOver={handleTranscriptPointerOver}
          onPointerLeave={handleTranscriptPointerLeave}
          onClick={
            transcriptMarginNavigationEnabled ? handleMarginClick : undefined
          }
          onContextMenu={
            transcriptMarginNavigationEnabled
              ? handleMarginContextMenu
              : undefined
          }
        >
          {floatingSelectionActions}
          {progressiveRevealActive && (
            <TranscriptRenderProgress
              showDetails={progressiveRenderStatusVisible}
              percent={progressive.progressiveRenderPercent}
            />
          )}
          {!searchActive &&
            !historySearchWindow &&
            (hasOlderMessages ||
              clientTailActive ||
              conversationWindow.hiddenTurnCount > 0) && (
              <LoadOlderMessages
                loadOlderBoundaryRef={loadOlderBoundaryRef}
                clientTailActive={clientTailActive}
                conversationViewTurnLimit={
                  conversationView.conversationViewTurnLimit
                }
                conversationWindow={conversationWindow}
                effectiveConversationViewEnabled={
                  effectiveConversationViewEnabled
                }
                handleLoadOlder={handleLoadOlder}
                hasOlderMessages={hasOlderMessages}
                loadingOlder={loadingOlder}
                olderLoadContinuationRequired={olderLoadContinuationRequired}
              />
            )}
          <TranscriptTimelineRows
            transcriptRenderWindow={transcriptRenderWindow}
            provider={provider}
            isStreaming={isStreaming}
            latestCorrectablePrompt={latestCorrectablePrompt}
            historySearchRenderIds={historySearchRenderIds}
            onFocusBtwAside={onFocusBtwAside}
            onDoneBtwAside={onDoneBtwAside}
            onStopBtwAside={onStopBtwAside}
            onToggleBtwAsideExpanded={onToggleBtwAsideExpanded}
            onTransferBtwAsideTurn={onTransferBtwAsideTurn}
            getForkSummaryTargetHref={getForkSummaryTargetHref}
            onCancelForkSummary={onCancelForkSummary}
            onToggleForkSummaryAutoOpen={onToggleForkSummaryAutoOpen}
            onFollowForkSummary={onFollowForkSummary}
            bangCommandHandlers={bangCommandHandlers}
            onCorrectLatestUserMessage={onCorrectLatestUserMessage}
            onCancelUnconfirmedUserMessage={onCancelUnconfirmedUserMessage}
            onTrimBeforeUserMessage={onTrimBeforeUserMessage}
            onForkBeforeUserMessage={onForkBeforeUserMessage}
            onForkAfterUserMessage={onForkAfterUserMessage}
            onForkAfterSummaryUserMessage={onForkAfterSummaryUserMessage}
            canForkBeforePrompt={canForkBeforePrompt}
            forkAfterUserMessageDisabled={forkAfterUserMessageDisabled}
            getThinkingItemExpanded={getThinkingItemExpanded}
            toggleThinkingItemExpanded={toggleThinkingItemExpanded}
            noopToggleThinkingExpanded={noopToggleThinkingExpanded}
            handleQuoteTextBlock={handleQuoteTextBlock}
            alwaysShowQuoteCircles={alwaysShowQuoteCircles}
            paragraphQuoteCirclesEnabled={paragraphQuoteCirclesEnabled}
            widerConversationActivityPreviews={
              widerConversationActivityPreviews
            }
            collapsedConversationThinkingPreviewSlots={
              conversationView.collapsedConversationThinkingPreviewSlots
            }
            onToggleConversationActivity={toggleConversationActivity}
            onToggleConversationThinkingPreview={
              toggleConversationThinkingPreview
            }
            onDismissConversationThinkingPreview={
              dismissConversationThinkingPreview
            }
          />
          <ComposerTailRows
            composerTailRows={composerTailRows}
            nowMs={nowMs}
            queuedEffortContext={queuedEffortContext}
            composerEditAvailabilityStore={composerEditAvailabilityStore}
            projectQueueDispatchPaused={projectQueueDispatchPaused}
            projectQueueDispatchMutating={projectQueueDispatchMutating}
            onCancelDeferred={onCancelDeferred}
            onCancelClearloop={onCancelClearloop}
            onEditDeferred={onEditDeferred}
            onSteerDeferred={onSteerDeferred}
            steersRegularQueued={steersRegularQueued}
            onDeliverDeferredWithoutCompaction={
              onDeliverDeferredWithoutCompaction
            }
            onResumeRecoveredDeferred={onResumeRecoveredDeferred}
            onSteerRecoveredDeferred={onSteerRecoveredDeferred}
            onDeleteRecoveredDeferred={onDeleteRecoveredDeferred}
            onCancelProjectQueueMessage={onCancelProjectQueueMessage}
            onEditProjectQueueMessage={onEditProjectQueueMessage}
            onSteerProjectQueueMessage={onSteerProjectQueueMessage}
            onResumeProjectQueueDispatch={onResumeProjectQueueDispatch}
          />
          {isCompacting && (
            <div
              className={`${itemStyles.systemMessage} ${itemStyles.systemMessageCompacting}`}
              data-system-message
              data-system-message-compacting
            >
              <Spinner size="small" />
              <span
                className={itemStyles.systemMessageText}
                data-system-message-text
              >
                Compacting context...
              </span>
            </div>
          )}
          <ProcessingIndicator
            isProcessing={isProcessing}
            thinkingItemsVisible={thinkingItemsVisible}
            hasThinkingItems={thinking.hasThinkingItems}
            onToggleThinkingItemsVisible={toggleThinkingItemsVisible}
            thinkingLatestOnly={thinking.thinkingLatestOnly}
            onToggleThinkingLatestOnly={toggleThinkingLatestOnly}
            lastMessageAtMs={lastMessageAtMs}
          />
        </div>
      </QuoteReplyProvider>
    </SessionRewindProvider>,
  );
  return (
    <TrimmedRowsProvider
      entries={progressiveTimelineEntries}
      hydration={messageHydration}
      paused={inert}
      captureReadingPosition={captureReadingPosition}
    >
      {transcript}
    </TrimmedRowsProvider>
  );
});
