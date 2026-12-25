import {
  getSessionIsearchShortcutScope,
  isCtrlKeyShortcut,
} from "./composerSearchShortcuts";
import { reuseEqualSet } from "../lib/sessionDetail/transcriptSetReuse";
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
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { useAsyncQuestionNavigation } from "../hooks/useAsyncQuestionNavigation";
import { useInitialTranscriptScroll } from "../hooks/useInitialTranscriptScroll";
import {
  SessionRewindProvider,
  useSessionRewind,
} from "../contexts/SessionRewindContext";
import { getShowThinkingSetting } from "../hooks/useModelSettings";
import type { QueuedEffortContext } from "./QueuedEffortBadge";
import {
  getConversationViewPreference,
  getConversationViewTurnLimit,
  subscribeConversationViewPreference,
  subscribeConversationViewTurnLimit,
} from "../hooks/useConversationView";
import { useWiderConversationActivityPreviews } from "../hooks/useWiderConversationActivityPreviews";
import { useRenderedTranscriptMessages } from "../hooks/useRenderedTranscriptMessages";
import { useMessageListIsearch } from "../hooks/useMessageListIsearch";
import { useSearchMatchHighlight } from "../hooks/useSearchMatchHighlight";
import { useSelectionActions } from "../hooks/useMessageListSelectionQuote";
import { useRelativeNow } from "../hooks/useRelativeNow";
import { useRecentProjectPathLinks } from "../hooks/useRecentProjectPathLinks";
import {
  FOLLOW_CATCH_UP_DELAYS_MS,
  useTranscriptFollow,
} from "../hooks/useTranscriptFollow";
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
import {
  isBrowserDebugPerformanceRecording,
  recordBrowserDebugPerformanceMetric,
} from "../lib/browserDebugPerformance";
import { markReloadPerfPhase } from "../lib/diagnostics/reloadPerfProbe";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { GetSessionResult } from "../lib/sourceRuntimeTypes";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import { MESSAGE_STALE_THRESHOLD_MS } from "../lib/messageAge";
import { isNearScrollBottom } from "../lib/messageListScrollGeometry";
import { isInteractiveScrollTarget } from "../lib/messageListScrollTargets";
import type { ActiveToolApproval } from "@yep-anywhere/shared/transcript/types";
import {
  SESSION_ISEARCH_OPEN_EVENT,
  type SessionIsearchScope,
} from "../lib/sessionIsearchGuide";
import {
  decideSessionScrollRestore,
  DEFAULT_SESSION_SCROLL_BEHAVIOR_MODE,
  FOLLOW_BOTTOM_TOLERANCE_PX,
  type SessionScrollBehaviorMode,
} from "../lib/sessionScrollBehavior";
import { querySessionRouteLayerElement } from "../lib/sessionRouteLayer";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import {
  isSessionViewerTranscriptFrozen,
  useSessionViewerResumeRevision,
} from "../lib/sessionViewerController";
import {
  findRenderRow,
  getFirstVisibleRenderAnchor,
  restoreScrollToAnchorRow,
} from "../lib/scrollAnchors";
import type { MessageHydration } from "../lib/sessionDetail/messageHydration";
import { buildComposerTailDisplayRows } from "../lib/sessionDetail/composerTail";
import {
  projectConversationView,
  windowConversationViewItems,
} from "../lib/sessionDetail/conversationView";
import {
  buildSessionDetailRenderItems,
  getDisplayRenderItems,
  getLatestVisibleTimestampMs,
  groupRenderItemsIntoTurns,
  stabilizeRenderTurnGroups,
  type RenderTurnGroup,
} from "../lib/sessionDetail/renderItems";
import { selectLatestCorrectablePrompt } from "../lib/sessionDetail/search";
import {
  countThinkingItems,
  getLatestThinkingItemId,
  getThinkingItemIds,
  getThinkingTextLengths,
  hasVisibleThinkingTextDelta,
  providerExpandsHistoricalThinking,
  reconcileAutoExpandedThinkingItemIds,
} from "../lib/sessionDetail/thinking";
import {
  buildTimelineEntryDisplayRows,
  buildVisibleTimelineEntries,
  getNextProgressiveEntryCount,
  getProgressiveTimelineVisibility,
  getTailEntryCountForRenderItemTarget,
  stabilizeTimelineEntryDisplayRows,
  type TimelineEntryDisplayRow,
} from "../lib/sessionDetail/timeline";
import type { CommentAnchor } from "../lib/commentAnchors";
import { stabilizeRenderItems } from "../lib/stableRenderItems";
import {
  loadSessionThinkingLatestOnly,
  loadSessionThinkingVisible,
  saveSessionThinkingLatestOnly,
  saveSessionThinkingVisible,
} from "../lib/sessionThinkingPreference";
import {
  getAdjacentHiddenUserTurnTarget,
  getUserTurnNavigationDirection,
} from "../lib/userTurnNavigation";
import type { Message } from "../types";
import type {
  ConversationThinkingPreviewSlot,
  RenderItem,
} from "@yep-anywhere/shared/transcript/items";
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
const PROGRESSIVE_INITIAL_RENDER_ITEM_TARGET = 120;
const PROGRESSIVE_RENDER_ITEM_BATCH_TARGET = 90;
const PROGRESSIVE_RETAINED_RENDER_ITEM_BATCH_TARGET = 12;
const PROGRESSIVE_RENDER_BATCH_DELAY_MS = 32;
const PROGRESSIVE_RETAINED_RESUME_DELAY_MS = 1_500;
const PROGRESSIVE_RENDER_REVEAL_DELAY_MS = 180;
const EMPTY_THINKING_PREVIEW_SLOTS = new Set<ConversationThinkingPreviewSlot>();

const EMPTY_RENDER_ID_SET: ReadonlySet<string> = new Set();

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
  /** Steer a patient queued message, and earlier patient entries, into the session now */
  onSteerDeferred?: (tempId: string) => void;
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
  progressiveRenderPauseSignal?: {
    readonly current: boolean;
    supportsCompaction?: boolean;
  };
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
  const historySearchStateKey = JSON.stringify([
    conversationViewStateKey,
    effectiveConversationViewEnabled,
  ]);
  const [storedHistorySearchWindow, setHistorySearchWindow] = useState<{
    cursor: string;
    messages: Message[];
    stateKey: string;
    transcriptDisplayObjects: readonly TranscriptDisplayObject[];
  } | null>(null);
  const historySearchWindow =
    storedHistorySearchWindow?.stateKey === historySearchStateKey
      ? storedHistorySearchWindow
      : null;
  const clearHistorySearchWindow = useCallback(() => {
    setHistorySearchWindow(null);
  }, []);
  const hydrateHistorySearchPage = useCallback(
    (cursor: string, page: GetSessionResult) => {
      const pageMessageIds = new Set(
        page.messages.flatMap((message) =>
          [message.uuid, message.id].filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
        ),
      );
      const pageDisplayObjects =
        page.session.transcriptDisplayObjects?.filter((object) =>
          object.placementAfterMessageId === ""
            ? page.pagination?.hasOlderMessages === false
            : pageMessageIds.has(object.placementAfterMessageId),
        ) ?? [];
      setHistorySearchWindow({
        cursor,
        messages: page.messages,
        stateKey: historySearchStateKey,
        transcriptDisplayObjects: pageDisplayObjects,
      });
    },
    [historySearchStateKey],
  );
  useLayoutEffect(() => {
    if (
      inert ||
      (storedHistorySearchWindow &&
        storedHistorySearchWindow.stateKey !== historySearchStateKey)
    ) {
      clearHistorySearchWindow();
    }
  }, [
    clearHistorySearchWindow,
    historySearchStateKey,
    inert,
    storedHistorySearchWindow,
  ]);
  const renderedTranscriptMessages = useRenderedTranscriptMessages({
    activeWindowTrimRevision,
    firstMessageId,
    messages,
    olderMessagesCursor,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  const loadOlderBoundaryRef = useRef<HTMLDivElement>(null);
  const automaticOlderLoadAttemptRef = useRef<string | null>(null);
  const automaticOlderLoadRequiresExitRef = useRef(false);
  const loadOlderOnDemandRef = useRef<() => void>(() => {});
  const searchActiveRef = useRef(false);
  const historySearchWindowRef = useRef(historySearchWindow);
  historySearchWindowRef.current = historySearchWindow;
  const pendingOlderPageScrollRef = useRef<{
    wasAtBottom: boolean;
    scrollTop: number;
    scrollHeight: number;
    anchor: ReturnType<typeof getFirstVisibleRenderAnchor>;
  } | null>(null);
  const progressiveActiveRenderKeyRef = useRef<string | null>(null);
  const progressiveCompletedRenderKeyRef = useRef<string | null>(null);
  const previousRenderItemsRef = useRef<RenderItem[]>([]);
  const previousThinkingTextLengthsRef = useRef<Map<string, number> | null>(
    null,
  );
  const observedThinkingItemIdsRef = useRef<ReadonlySet<string> | null>(null);
  const autoExpandedHistoricalThinkingProviderRef = useRef<string | null>(null);
  const previousProgressiveRevealActiveRef = useRef(false);
  const settleSearchJumpFrameRef = useRef<number | null>(null);
  const onFollowingBottomChangeRef = useRef(onFollowingBottomChange);
  onFollowingBottomChangeRef.current = onFollowingBottomChange;
  const [thinkingItemsVisible, setThinkingItemsVisible] = useState(() => {
    // "Show thinking" preference seeds the render gate's default; "default"
    // falls back to the live eye-toggle value. The eye icon still overrides
    // within a view.
    const showThinking = getShowThinkingSetting();
    if (showThinking === "on") return true;
    if (showThinking === "off") return false;
    return loadSessionThinkingVisible();
  });
  const [olderPageLoadCompletionRevision, setOlderPageLoadCompletionRevision] =
    useState(0);
  const previousConversationViewEnabledRef = useRef(
    effectiveConversationViewEnabled,
  );
  const [conversationViewTurnLimit, setConversationViewTurnLimit] = useState(
    getConversationViewTurnLimit,
  );
  const [conversationWindowExpansion, setConversationWindowExpansion] =
    useState({
      stateKey: conversationViewStateKey,
      bounded: false,
      additionalTurns: 0,
    });
  const [expandedConversationActivityIds, setExpandedConversationActivityIds] =
    useState<ReadonlySet<string>>(() => new Set());
  const [
    conversationThinkingPreviewState,
    setConversationThinkingPreviewState,
  ] = useState<{
    stateKey: string | undefined;
    collapsedSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
    dismissedSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
  }>(() => ({
    stateKey: conversationViewStateKey,
    collapsedSlots: new Set(),
    dismissedSlots: new Set(),
  }));
  const [thinkingExpansionOverrides, setThinkingExpansionOverrides] = useState<
    Record<string, boolean>
  >({});
  const [thinkingLatestOnly, setThinkingLatestOnly] = useState(
    loadSessionThinkingLatestOnly,
  );
  const [autoExpandedThinkingItemIds, setAutoExpandedThinkingItemIds] =
    useState<ReadonlySet<string>>(() => new Set());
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
  const previousDisclosureOwnerCountRef = useRef<number | null>(null);
  const previousDisclosureTrimRevisionRef = useRef(activeWindowTrimRevision);
  const { t } = useI18n();
  const { widerConversationActivityPreviews } =
    useWiderConversationActivityPreviews();
  const nowMs = useRelativeNow();
  const mcpAppViews = useMcpAppViewsEnabled();
  const conversationViewActivated =
    !previousConversationViewEnabledRef.current &&
    effectiveConversationViewEnabled;
  const conversationWindowIsBounded =
    conversationWindowExpansion.stateKey === conversationViewStateKey
      ? conversationWindowExpansion.bounded || conversationViewActivated
      : conversationViewActivated;
  const additionalConversationTurns =
    conversationWindowExpansion.stateKey === conversationViewStateKey
      ? conversationWindowExpansion.additionalTurns
      : 0;
  const collapsedConversationThinkingPreviewSlots =
    conversationThinkingPreviewState.stateKey === conversationViewStateKey
      ? conversationThinkingPreviewState.collapsedSlots
      : EMPTY_THINKING_PREVIEW_SLOTS;
  const dismissedConversationThinkingPreviewSlots =
    conversationThinkingPreviewState.stateKey === conversationViewStateKey
      ? conversationThinkingPreviewState.dismissedSlots
      : EMPTY_THINKING_PREVIEW_SLOTS;
  const reportFollowingBottom = useCallback((followingBottom: boolean) => {
    onFollowingBottomChangeRef.current?.(followingBottom);
  }, []);

  useLayoutEffect(() => {
    const previousEnabled = previousConversationViewEnabledRef.current;
    previousConversationViewEnabledRef.current =
      effectiveConversationViewEnabled;
    if (
      conversationWindowExpansion.stateKey === conversationViewStateKey &&
      previousEnabled === effectiveConversationViewEnabled
    ) {
      return;
    }
    setConversationWindowExpansion({
      stateKey: conversationViewStateKey,
      bounded: !previousEnabled && effectiveConversationViewEnabled,
      additionalTurns: 0,
    });
  }, [
    conversationViewStateKey,
    conversationWindowExpansion.stateKey,
    effectiveConversationViewEnabled,
  ]);

  const follow = useTranscriptFollow({
    containerRef,
    isProcessing,
    isStreaming,
    position,
    reportFollowingBottom,
  });
  const {
    forceScrollToCurrent,
    isInitialLoadRef,
    isProgrammaticScrollRef,
    isScrolledToBottom,
    lastHeightRef,
    newOutputBelowVisible,
    pendingInitialScrollRestoreRef,
    scrollToBottom,
    setNewOutputBelowVisible,
    shouldAutoScrollRef,
    stopFollowingForUserScroll,
    thinkingDeltaFollowAllowedRef,
  } = follow;

  const renderItems = useMemo(() => {
    const startedAt = highResolutionNowMs();
    markReloadPerfPhase("message_list_preprocess_start", {
      messages:
        renderedTranscriptMessages.length +
        (historySearchWindow?.messages.length ?? 0),
      markdownAugments: Object.keys(markdownAugments ?? {}).length,
      hasActiveToolApproval: !!activeToolApproval,
    });
    const loadedRenderItems = buildSessionDetailRenderItems({
      messages: renderedTranscriptMessages,
      provider,
      markdownAugments,
      activeToolApproval,
      transcriptDisplayObjects,
      recoverUnanchoredBangCommands: true,
      previousRenderItems: previousRenderItemsRef.current,
      recentProjectPathLinksEnabled,
      workflowTagsEnabled,
      workflowSchemaFiles,
    });
    let nextRenderItems = loadedRenderItems;
    if (historySearchWindow) {
      const loadedMessageIds = new Set(
        renderedTranscriptMessages.map((message) => getMessageId(message)),
      );
      const historyMessages = historySearchWindow.messages.filter(
        (message) => !loadedMessageIds.has(getMessageId(message)),
      );
      const historicalRenderItems = buildSessionDetailRenderItems({
        messages: historyMessages,
        provider,
        transcriptDisplayObjects: historySearchWindow.transcriptDisplayObjects,
        previousRenderItems: previousRenderItemsRef.current,
        recentProjectPathLinksEnabled,
        workflowTagsEnabled,
        workflowSchemaFiles,
      });
      if (historicalRenderItems.length > 0) {
        const gapItems: RenderItem[] =
          historySearchWindow.cursor === olderMessagesCursor
            ? []
            : [
                {
                  type: "system" as const,
                  id: `history-search-gap:${historySearchWindow.cursor}`,
                  subtype: "history_search_gap",
                  content: t("sessionSearchHistoryGap"),
                  sourceMessages: [],
                },
              ];
        nextRenderItems = [
          ...historicalRenderItems,
          ...gapItems,
          ...loadedRenderItems,
        ];
      }
    }
    const durationMs = highResolutionNowMs() - startedAt;
    markReloadPerfPhase("message_list_preprocess_end", {
      messages: renderedTranscriptMessages.length,
      renderItems: nextRenderItems.length,
      durationMs,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.preprocess", {
        durationMs,
        count: 1,
      });
    }
    return nextRenderItems;
  }, [
    renderedTranscriptMessages,
    historySearchWindow,
    olderMessagesCursor,
    provider,
    markdownAugments,
    activeToolApproval,
    transcriptDisplayObjects,
    recentProjectPathLinksEnabled,
    workflowTagsEnabled,
    workflowSchemaFiles,
    t,
  ]);
  useEffect(() => {
    resolveWorkflowSchemaFiles(renderItems);
  }, [renderItems, resolveWorkflowSchemaFiles]);
  useEffect(() => {
    previousRenderItemsRef.current = renderItems;
  }, [renderItems]);
  const historySearchSourceMessageIds = useMemo(() => {
    if (!historySearchWindow) return EMPTY_RENDER_ID_SET;
    const loadedMessageIds = new Set(
      renderedTranscriptMessages.map((message) => getMessageId(message)),
    );
    const ids = new Set<string>();
    for (const message of historySearchWindow.messages) {
      const id = getMessageId(message);
      if (id && !loadedMessageIds.has(id)) ids.add(id);
    }
    return ids;
  }, [historySearchWindow, renderedTranscriptMessages]);
  const historySearchRenderIds = useMemo(() => {
    if (historySearchSourceMessageIds.size === 0) return EMPTY_RENDER_ID_SET;
    return new Set(
      renderItems.flatMap((item) =>
        item.sourceMessages.some((message) =>
          historySearchSourceMessageIds.has(getMessageId(message)),
        )
          ? [item.id]
          : [],
      ),
    );
  }, [historySearchSourceMessageIds, renderItems]);
  useEffect(() => {
    const previousOwnerCount = previousDisclosureOwnerCountRef.current;
    const trimRevisionChanged =
      previousDisclosureTrimRevisionRef.current !== activeWindowTrimRevision;
    previousDisclosureOwnerCountRef.current = renderItems.length;
    previousDisclosureTrimRevisionRef.current = activeWindowTrimRevision;

    if (
      rememberedDisclosureStateRegistry.size === 0 ||
      (!trimRevisionChanged &&
        previousOwnerCount !== null &&
        renderItems.length >= previousOwnerCount)
    ) {
      return;
    }

    rememberedDisclosureStateRegistry.pruneOwners(
      new Set(renderItems.map((item) => item.id)),
    );
  }, [
    activeWindowTrimRevision,
    rememberedDisclosureStateRegistry,
    renderItems,
  ]);
  const thinkingItemCount = useMemo(
    () => countThinkingItems(renderItems),
    [renderItems],
  );
  const hasThinkingItems = thinkingItemCount > 0;
  const isThinkingItemAutoExpanded = useCallback(
    (itemId: string) => autoExpandedThinkingItemIds.has(itemId),
    [autoExpandedThinkingItemIds],
  );
  // Most-recent thinking item; only meaningful in latest-only mode, where its
  // auto-openness is recomputed each render rather than stored, so the prior
  // block collapses with no mutation as soon as a newer one arrives.
  const lastThinkingItemId = useMemo(
    () => getLatestThinkingItemId(renderItems),
    [renderItems],
  );
  // Single source of truth for "is this thinking block expanded": an explicit
  // user toggle (tri-state: open / collapsed / absent) always wins; otherwise
  // the active auto policy decides. A manual expand is a permanent pin — the
  // override is never cleared — so it never auto-hides. See
  // topics/thinking-expand-latest-only.md.
  const resolveThinkingItemExpanded = useCallback(
    (itemId: string) => {
      const override = thinkingExpansionOverrides[itemId];
      if (override !== undefined) return override;
      return thinkingLatestOnly
        ? itemId === lastThinkingItemId
        : isThinkingItemAutoExpanded(itemId);
    },
    [
      isThinkingItemAutoExpanded,
      lastThinkingItemId,
      thinkingExpansionOverrides,
      thinkingLatestOnly,
    ],
  );
  const sessionRewind = useSessionRewind();
  const { expandedRewoundGroups } = sessionRewind;
  const fullDisplayRenderItems = useMemo(
    () =>
      getDisplayRenderItems(renderItems, {
        thinkingItemsVisible,
        expandedRewoundGroups,
      }),
    [expandedRewoundGroups, renderItems, thinkingItemsVisible],
  );
  const conversationWindow = useMemo(
    () =>
      effectiveConversationViewEnabled &&
      conversationWindowIsBounded &&
      !historySearchWindow
        ? windowConversationViewItems(
            fullDisplayRenderItems,
            conversationViewTurnLimit + additionalConversationTurns,
          )
        : {
            hiddenTurnCount: 0,
            items: fullDisplayRenderItems,
            visibleTurnCount: 0,
          },
    [
      additionalConversationTurns,
      conversationViewTurnLimit,
      effectiveConversationViewEnabled,
      conversationWindowIsBounded,
      fullDisplayRenderItems,
      historySearchWindow,
    ],
  );
  const previousConversationRenderItemsRef = useRef<readonly RenderItem[]>([]);
  const displayRenderItems = useMemo(() => {
    if (!effectiveConversationViewEnabled) return fullDisplayRenderItems;
    const startedAt = highResolutionNowMs();
    const projected = projectConversationView(conversationWindow.items, {
      active: isProcessing || isStreaming,
      dismissedThinkingPreviewSlots: dismissedConversationThinkingPreviewSlots,
      expandedActivityIds: expandedConversationActivityIds,
      nowMs,
      mcpAppViews,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric(
        "message-list.conversation-projection",
        {
          durationMs: highResolutionNowMs() - startedAt,
          category: isProcessing || isStreaming ? "active" : "idle",
        },
      );
    }
    return stabilizeRenderItems(
      previousConversationRenderItemsRef.current,
      projected,
    );
  }, [
    conversationWindow.items,
    dismissedConversationThinkingPreviewSlots,
    effectiveConversationViewEnabled,
    expandedConversationActivityIds,
    fullDisplayRenderItems,
    isProcessing,
    isStreaming,
    mcpAppViews,
    nowMs,
  ]);
  useEffect(() => {
    previousConversationRenderItemsRef.current =
      effectiveConversationViewEnabled ? displayRenderItems : [];
  }, [displayRenderItems, effectiveConversationViewEnabled]);
  const previousVisibleThinkingPreviewSlotsRef = useRef<
    ReadonlySet<ConversationThinkingPreviewSlot>
  >(EMPTY_THINKING_PREVIEW_SLOTS);
  const visibleConversationThinkingPreviewSlots = useMemo(() => {
    const slots = new Set<ConversationThinkingPreviewSlot>();
    for (const item of displayRenderItems) {
      if (item.type !== "conversation_activity") continue;
      for (const preview of item.thinkingPreviews ?? []) {
        slots.add(preview.slot);
      }
    }
    return reuseEqualSet(previousVisibleThinkingPreviewSlotsRef.current, slots);
  }, [displayRenderItems]);
  useEffect(() => {
    previousVisibleThinkingPreviewSlotsRef.current =
      visibleConversationThinkingPreviewSlots;
  }, [visibleConversationThinkingPreviewSlots]);
  useLayoutEffect(() => {
    const previousThinkingTextLengths = previousThinkingTextLengthsRef.current;
    const nextThinkingTextLengths = getThinkingTextLengths(renderItems);
    const visibleThinkingDelta = hasVisibleThinkingTextDelta({
      isThinkingItemExpanded: resolveThinkingItemExpanded,
      nextTextLengths: nextThinkingTextLengths,
      previousTextLengths: previousThinkingTextLengths,
      thinkingItemsVisible,
    });

    previousThinkingTextLengthsRef.current = nextThinkingTextLengths;

    if (visibleThinkingDelta && !thinkingDeltaFollowAllowedRef.current) {
      stopFollowingForUserScroll(containerRef.current?.parentElement);
    }
  }, [
    renderItems,
    resolveThinkingItemExpanded,
    stopFollowingForUserScroll,
    thinkingItemsVisible,
    thinkingDeltaFollowAllowedRef,
  ]);
  useLayoutEffect(() => {
    const previouslyObservedThinkingIds = observedThinkingItemIdsRef.current;
    const existingThinkingIds = getThinkingItemIds(renderItems);
    observedThinkingItemIdsRef.current = existingThinkingIds;
    const seedHistoricalThinking =
      existingThinkingIds.size > 0 &&
      providerExpandsHistoricalThinking(provider) &&
      autoExpandedHistoricalThinkingProviderRef.current !== provider;
    if (seedHistoricalThinking) {
      autoExpandedHistoricalThinkingProviderRef.current = provider ?? null;
    }

    setAutoExpandedThinkingItemIds((previous) => {
      return reconcileAutoExpandedThinkingItemIds({
        currentThinkingIds: existingThinkingIds,
        previouslyObservedThinkingIds,
        previousExpandedIds: previous,
        seedHistoricalThinking,
      });
    });
  }, [provider, renderItems]);
  const previousTurnGroupsRef = useRef<readonly RenderTurnGroup[]>([]);
  const turnGroups = useMemo(() => {
    const startedAt = highResolutionNowMs();
    const grouped = stabilizeRenderTurnGroups(
      previousTurnGroupsRef.current,
      groupRenderItemsIntoTurns(displayRenderItems),
    );
    const durationMs = highResolutionNowMs() - startedAt;
    markReloadPerfPhase("message_list_group_end", {
      renderItems: displayRenderItems.length,
      turnGroups: grouped.length,
      durationMs,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.group", {
        durationMs,
      });
    }
    return grouped;
  }, [displayRenderItems]);
  useEffect(() => {
    previousTurnGroupsRef.current = turnGroups;
  }, [turnGroups]);
  useLayoutEffect(() => {
    markReloadPerfPhase("message_list_commit_effect", {
      messages: renderedTranscriptMessages.length,
      renderItems: displayRenderItems.length,
      turnGroups: turnGroups.length,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.commit", {
        durationMs:
          transcriptRenderStartedAtMs === null
            ? 0
            : highResolutionNowMs() - transcriptRenderStartedAtMs,
        category: effectiveConversationViewEnabled
          ? "conversation-view"
          : "full-transcript",
      });
    }
  });
  const {
    active: searchActive,
    scope: searchScope,
    visibleTurnGroups,
    cancelSearchTargetPreparation,
    getNavigatorAnchors,
    searchState: userTurnNavSearchState,
    renderSearchPanel,
    closeSearch,
    getCommittedSearchTargetId,
    getSelectedSearchAnchorId,
    getSelectedSearchTargetId,
    handleSearchArrowKey,
    moveSearchSelection,
    openSearch,
    prepareSearchTarget,
    selectSearchMatch,
    stopSearchArrowRepeat,
  } = useMessageListIsearch({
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
  searchActiveRef.current = searchActive;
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
  const latestVisibleTimestampMs = useMemo(
    () =>
      getLatestVisibleTimestampMs({
        asides: btwAsides,
        deferredMessages,
        displayRenderItems,
        pendingMessages,
        projectQueueMessages,
      }),
    [
      displayRenderItems,
      pendingMessages,
      deferredMessages,
      projectQueueMessages,
      btwAsides,
    ],
  );
  const composerTailRows = useMemo(
    () =>
      buildComposerTailDisplayRows({
        deferredMessages,
        latestVisibleTimestampMs,
        nowMs,
        pendingMessages,
        projectQueueMessages,
        staleThresholdMs: MESSAGE_STALE_THRESHOLD_MS,
      }),
    [
      pendingMessages,
      deferredMessages,
      projectQueueMessages,
      latestVisibleTimestampMs,
      nowMs,
    ],
  );
  const latestCorrectablePrompt = useMemo(() => {
    if (!onCorrectLatestUserMessage) return null;
    return selectLatestCorrectablePrompt(renderItems);
  }, [renderItems, onCorrectLatestUserMessage]);
  const visibleTimelineEntries = useMemo(() => {
    return buildVisibleTimelineEntries({
      asides: btwAsides,
      turnGroups: visibleTurnGroups,
    });
  }, [btwAsides, visibleTurnGroups]);
  const progressiveRenderAllowed =
    progressiveRenderEnabled &&
    !searchActive &&
    visibleTimelineEntries.length > 0;
  const progressiveRenderCycleKey = progressiveRenderKey ?? "default";
  const progressiveInitialEntryCount = useMemo(
    () =>
      progressiveRenderAllowed
        ? getTailEntryCountForRenderItemTarget(
            visibleTimelineEntries,
            PROGRESSIVE_INITIAL_RENDER_ITEM_TARGET,
          )
        : visibleTimelineEntries.length,
    [progressiveRenderAllowed, visibleTimelineEntries],
  );
  const [progressiveEntryCount, setProgressiveEntryCount] = useState<
    number | null
  >(null);
  const [progressiveRenderStateKey, setProgressiveRenderStateKey] = useState<
    string | null
  >(null);
  const [progressiveRenderRevealed, setProgressiveRenderRevealed] =
    useState(false);
  const [retainedProgressiveWindowKey, setRetainedProgressiveWindowKey] =
    useState<string | null>(null);
  const retainedProgressiveHydrationStartedKeyRef = useRef<string | null>(null);
  const progressiveRenderPaused =
    inert ||
    progressiveRenderPauseSignal?.current === true ||
    isSessionViewerTranscriptFrozen(sessionViewerSessionId);
  const progressiveRenderCompactionActive =
    progressiveRenderPaused &&
    progressiveRenderPauseSignal?.supportsCompaction === true;
  const retainedProgressiveWindowActive =
    retainedProgressiveWindowKey === progressiveRenderCycleKey;
  useLayoutEffect(() => {
    if (progressiveRenderPauseSignal) {
      progressiveRenderPauseSignal.supportsCompaction =
        progressiveRenderEnabled && isScrolledToBottom;
    }
    return () => {
      if (progressiveRenderPauseSignal) {
        progressiveRenderPauseSignal.supportsCompaction = false;
      }
    };
  }, [
    isScrolledToBottom,
    progressiveRenderEnabled,
    progressiveRenderPauseSignal,
  ]);
  useLayoutEffect(() => {
    if (!progressiveRenderAllowed || !progressiveRenderCompactionActive) {
      return;
    }
    if (retainedProgressiveWindowKey !== progressiveRenderCycleKey) {
      setRetainedProgressiveWindowKey(progressiveRenderCycleKey);
    }
    retainedProgressiveHydrationStartedKeyRef.current = null;
    if (progressiveRenderStateKey !== progressiveRenderCycleKey) {
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
    }
    if (progressiveEntryCount !== progressiveInitialEntryCount) {
      setProgressiveEntryCount(progressiveInitialEntryCount);
    }
  }, [
    progressiveEntryCount,
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCompactionActive,
    progressiveRenderCycleKey,
    progressiveRenderStateKey,
    retainedProgressiveWindowKey,
  ]);
  const progressiveEntryCountForCycle =
    progressiveRenderStateKey === progressiveRenderCycleKey
      ? progressiveRenderCompactionActive
        ? progressiveInitialEntryCount
        : progressiveEntryCount
      : null;
  const progressiveRenderRevealedForCycle =
    progressiveRenderStateKey === progressiveRenderCycleKey
      ? progressiveRenderRevealed
      : false;
  const progressiveRenderAlreadyCompleted =
    progressiveRenderAllowed &&
    progressiveCompletedRenderKeyRef.current === progressiveRenderCycleKey;
  const progressiveRevealActive =
    progressiveRenderAllowed &&
    !progressiveRenderAlreadyCompleted &&
    !progressiveRenderRevealedForCycle;
  const progressiveHydrationActive =
    progressiveRevealActive || retainedProgressiveWindowActive;
  const progressiveWindowActive =
    progressiveHydrationActive || progressiveRenderCompactionActive;
  const {
    effectiveEntryCount: effectiveProgressiveEntryCount,
    entries: progressiveTimelineEntries,
    percent: progressiveRenderPercent,
  } = useMemo(() => {
    return getProgressiveTimelineVisibility({
      entries: visibleTimelineEntries,
      entryCount: progressiveEntryCountForCycle,
      initialEntryCount: progressiveInitialEntryCount,
      revealActive: progressiveWindowActive,
    });
  }, [
    progressiveEntryCountForCycle,
    progressiveInitialEntryCount,
    progressiveWindowActive,
    visibleTimelineEntries,
  ]);
  const previousTimelineEntryRowsRef = useRef<
    readonly TimelineEntryDisplayRow<RenderTurnGroup, BtwAsideTimelineItem>[]
  >([]);
  const timelineEntryRows = useMemo(() => {
    const nextRows = buildTimelineEntryDisplayRows({
      entries: progressiveTimelineEntries,
      latestCorrectablePromptId: latestCorrectablePrompt?.id ?? null,
      latestVisibleTimestampMs,
      nowMs,
    });
    return stabilizeTimelineEntryDisplayRows(
      previousTimelineEntryRowsRef.current,
      nextRows,
    );
  }, [
    progressiveTimelineEntries,
    latestCorrectablePrompt?.id,
    latestVisibleTimestampMs,
    nowMs,
  ]);
  useEffect(() => {
    previousTimelineEntryRowsRef.current = timelineEntryRows;
  }, [timelineEntryRows]);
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
  const firstPromptActionId = useMemo(() => {
    for (const row of timelineEntryRows) {
      if (row.kind === "user" && row.allowsPromptActions) {
        return row.item.id;
      }
      if (row.kind !== "assistant") continue;
      const prompt = row.rows.find(
        (candidate) =>
          candidate.kind === "item" && candidate.allowsPromptActions,
      );
      if (prompt?.kind === "item") return prompt.item.id;
    }
    return null;
  }, [timelineEntryRows]);
  const canForkBeforePrompt = useCallback(
    (messageId: string) =>
      !historySearchRenderIds.has(messageId) &&
      (messageId !== firstPromptActionId ||
        hasOlderMessages ||
        clientTailActive ||
        conversationWindow.hiddenTurnCount > 0),
    [
      clientTailActive,
      conversationWindow.hiddenTurnCount,
      firstPromptActionId,
      hasOlderMessages,
      historySearchRenderIds,
    ],
  );
  const canTrimHistoryAnchor = useCallback(
    (messageId: string) => !historySearchRenderIds.has(messageId),
    [historySearchRenderIds],
  );
  useEffect(() => {
    if (!progressiveRenderAllowed) {
      // Isearch temporarily shows its filtered rows. Do not reset the
      // progressive cycle here: closing search used to restart from the tail,
      // unmounting the selected match before Enter could jump to it.
      if (searchActive) {
        return;
      }
      progressiveActiveRenderKeyRef.current = null;
      setRetainedProgressiveWindowKey(null);
      setProgressiveRenderStateKey(null);
      setProgressiveEntryCount(null);
      setProgressiveRenderRevealed(true);
      return;
    }

    if (
      !retainedProgressiveWindowActive &&
      progressiveCompletedRenderKeyRef.current === progressiveRenderCycleKey
    ) {
      progressiveActiveRenderKeyRef.current = null;
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
      setProgressiveEntryCount(visibleTimelineEntries.length);
      setProgressiveRenderRevealed(true);
      return;
    }

    if (progressiveActiveRenderKeyRef.current === progressiveRenderCycleKey) {
      return;
    }

    progressiveActiveRenderKeyRef.current = progressiveRenderCycleKey;
    setProgressiveRenderStateKey(progressiveRenderCycleKey);
    setProgressiveEntryCount(progressiveInitialEntryCount);
    setProgressiveRenderRevealed(false);
  }, [
    progressiveInitialEntryCount,
    progressiveRenderAllowed,
    progressiveRenderCycleKey,
    retainedProgressiveWindowActive,
    searchActive,
    visibleTimelineEntries.length,
  ]);
  useEffect(() => {
    if (
      progressiveRenderPaused ||
      !progressiveHydrationActive ||
      effectiveProgressiveEntryCount >= visibleTimelineEntries.length
    ) {
      return;
    }

    const resumeDelayMs =
      retainedProgressiveWindowActive &&
      retainedProgressiveHydrationStartedKeyRef.current !==
        progressiveRenderCycleKey
        ? PROGRESSIVE_RETAINED_RESUME_DELAY_MS
        : PROGRESSIVE_RENDER_BATCH_DELAY_MS;
    const timer = setTimeout(() => {
      if (
        progressiveRenderPauseSignal?.current ||
        isSessionViewerTranscriptFrozen(sessionViewerSessionId)
      ) {
        return;
      }
      if (retainedProgressiveWindowActive) {
        retainedProgressiveHydrationStartedKeyRef.current =
          progressiveRenderCycleKey;
      }
      startTransition(() => {
        setProgressiveEntryCount((current) => {
          if (
            progressiveRenderPauseSignal?.current ||
            isSessionViewerTranscriptFrozen(sessionViewerSessionId)
          ) {
            return current;
          }
          return getNextProgressiveEntryCount(
            visibleTimelineEntries,
            current ?? progressiveInitialEntryCount,
            retainedProgressiveWindowActive
              ? PROGRESSIVE_RETAINED_RENDER_ITEM_BATCH_TARGET
              : PROGRESSIVE_RENDER_ITEM_BATCH_TARGET,
          );
        });
      });
    }, resumeDelayMs);

    return () => clearTimeout(timer);
  }, [
    effectiveProgressiveEntryCount,
    progressiveInitialEntryCount,
    progressiveHydrationActive,
    progressiveRenderPaused,
    progressiveRenderPauseSignal,
    progressiveRenderCycleKey,
    retainedProgressiveWindowActive,
    sessionViewerSessionId,
    visibleTimelineEntries,
  ]);
  useEffect(() => {
    if (
      progressiveRenderPaused ||
      !progressiveHydrationActive ||
      effectiveProgressiveEntryCount < visibleTimelineEntries.length
    ) {
      return;
    }

    const timer = setTimeout(() => {
      if (
        progressiveRenderPauseSignal?.current ||
        isSessionViewerTranscriptFrozen(sessionViewerSessionId)
      ) {
        return;
      }
      if (retainedProgressiveWindowActive) {
        setRetainedProgressiveWindowKey(null);
      } else {
        progressiveCompletedRenderKeyRef.current = progressiveRenderCycleKey;
        progressiveActiveRenderKeyRef.current = null;
      }
      setProgressiveRenderStateKey(progressiveRenderCycleKey);
      setProgressiveEntryCount(visibleTimelineEntries.length);
      setProgressiveRenderRevealed(true);
    }, PROGRESSIVE_RENDER_REVEAL_DELAY_MS);

    return () => clearTimeout(timer);
  }, [
    effectiveProgressiveEntryCount,
    progressiveHydrationActive,
    progressiveRenderCycleKey,
    progressiveRenderPaused,
    progressiveRenderPauseSignal,
    retainedProgressiveWindowActive,
    sessionViewerSessionId,
    visibleTimelineEntries.length,
  ]);
  useLayoutEffect(() => {
    const wasProgressiveRevealActive =
      previousProgressiveRevealActiveRef.current;
    previousProgressiveRevealActiveRef.current = progressiveHydrationActive;

    if (
      !wasProgressiveRevealActive ||
      progressiveHydrationActive ||
      !shouldAutoScrollRef.current
    ) {
      return;
    }

    const container = containerRef.current?.parentElement;
    if (container) {
      scrollToBottom(container);
    }
  }, [progressiveHydrationActive, scrollToBottom, shouldAutoScrollRef]);

  const { publishScrollSnapshot, scheduleSettledScrollState } =
    useTranscriptScrollSnapshotPublishing({
      activeWindowTrimRevision,
      containerRef,
      follow,
      inert,
      onScrollSnapshotChange,
      progressiveHydrationActive,
      snapshot: scrollSnapshot,
    });

  const getThinkingItemExpanded = useCallback(
    (item: RenderItem) =>
      item.type === "thinking" && resolveThinkingItemExpanded(item.id),
    [resolveThinkingItemExpanded],
  );

  const toggleThinkingItemExpanded = useCallback(
    (item: RenderItem) => {
      if (item.type !== "thinking") {
        return;
      }
      // Absolute write against the currently-resolved state, never cleared:
      // toggling open from the auto state pins it open permanently.
      const next = !resolveThinkingItemExpanded(item.id);
      setThinkingExpansionOverrides((previous) => ({
        ...previous,
        [item.id]: next,
      }));
    },
    [resolveThinkingItemExpanded],
  );

  const noopToggleThinkingExpanded = useCallback(() => {}, []);

  const { captureReadingPosition, preserveScrollAfterTranscriptHeightChange } =
    useTranscriptHeightPreservation({
      containerRef,
      conversationViewStateKey,
      follow,
    });

  useEffect(
    () =>
      subscribeConversationViewPreference(() => {
        preserveScrollAfterTranscriptHeightChange(() => {
          setConversationViewEnabled(getConversationViewPreference());
        });
      }),
    [preserveScrollAfterTranscriptHeightChange],
  );

  useEffect(
    () =>
      subscribeConversationViewTurnLimit(() => {
        preserveScrollAfterTranscriptHeightChange(() => {
          setConversationViewTurnLimit(getConversationViewTurnLimit());
          setConversationWindowExpansion((previous) => ({
            stateKey: conversationViewStateKey,
            bounded:
              previous.stateKey === conversationViewStateKey
                ? previous.bounded
                : false,
            additionalTurns: 0,
          }));
        });
      }),
    [conversationViewStateKey, preserveScrollAfterTranscriptHeightChange],
  );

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

  const toggleConversationActivity = useCallback(
    (itemId: string) => {
      stopFollowingForUserScroll(containerRef.current?.parentElement);
      preserveScrollAfterTranscriptHeightChange(
        () => {
          setExpandedConversationActivityIds((previous) => {
            const next = new Set(previous);
            if (next.has(itemId)) {
              next.delete(itemId);
            } else {
              next.add(itemId);
            }
            return next;
          });
        },
        itemId,
        true,
      );
    },
    [preserveScrollAfterTranscriptHeightChange, stopFollowingForUserScroll],
  );

  const toggleThinkingItemsVisible = useCallback(() => {
    preserveScrollAfterTranscriptHeightChange(() => {
      const next = !thinkingItemsVisible;
      if (next) {
        setConversationThinkingPreviewState({
          stateKey: conversationViewStateKey,
          collapsedSlots: new Set(),
          dismissedSlots: new Set(),
        });
      }
      setThinkingItemsVisible(next);
      saveSessionThinkingVisible(next);
    });
  }, [
    conversationViewStateKey,
    preserveScrollAfterTranscriptHeightChange,
    thinkingItemsVisible,
  ]);

  const toggleConversationThinkingPreview = useCallback(
    (slot: ConversationThinkingPreviewSlot) => {
      preserveScrollAfterTranscriptHeightChange(() => {
        setConversationThinkingPreviewState((previous) => {
          const collapsedSlots = new Set(
            previous.stateKey === conversationViewStateKey
              ? previous.collapsedSlots
              : [],
          );
          if (collapsedSlots.has(slot)) {
            collapsedSlots.delete(slot);
          } else {
            collapsedSlots.add(slot);
          }
          return {
            stateKey: conversationViewStateKey,
            collapsedSlots,
            dismissedSlots:
              previous.stateKey === conversationViewStateKey
                ? previous.dismissedSlots
                : new Set(),
          };
        });
      });
    },
    [conversationViewStateKey, preserveScrollAfterTranscriptHeightChange],
  );

  const dismissConversationThinkingPreview = useCallback(
    (slot: ConversationThinkingPreviewSlot) => {
      preserveScrollAfterTranscriptHeightChange(() => {
        setConversationThinkingPreviewState((previous) => {
          const dismissedSlots = new Set(
            previous.stateKey === conversationViewStateKey
              ? previous.dismissedSlots
              : [],
          );
          dismissedSlots.add(slot);
          return {
            stateKey: conversationViewStateKey,
            collapsedSlots:
              previous.stateKey === conversationViewStateKey
                ? previous.collapsedSlots
                : new Set(),
            dismissedSlots,
          };
        });
        const hasRemainingPreview = Array.from(
          visibleConversationThinkingPreviewSlots,
        ).some((visibleSlot) => visibleSlot !== slot);
        if (!hasRemainingPreview) {
          setThinkingItemsVisible(false);
          saveSessionThinkingVisible(false);
        }
      });
    },
    [
      conversationViewStateKey,
      preserveScrollAfterTranscriptHeightChange,
      visibleConversationThinkingPreviewSlots,
    ],
  );

  // The explicit "show me everything" gesture: auto-expand every thinking
  // block currently in the transcript (historical blocks included, unlike the
  // all-new policy's since-mount seeding). Earlier manual collapses yield to
  // it; manual-open pins are unaffected. See
  // topics/thinking-expand-latest-only.md.
  const expandAllThinkingItems = useCallback(() => {
    setAutoExpandedThinkingItemIds(getThinkingItemIds(renderItems));
    setThinkingExpansionOverrides((previous) => {
      if (!Object.values(previous).includes(false)) return previous;
      return Object.fromEntries(
        Object.entries(previous).filter(([, open]) => open),
      );
    });
  }, [renderItems]);

  // Right-click / long-press on the thought-transcript toggle. From hidden or
  // latest-only it reveals thinking and expands the full history; from the
  // everything-expanded state it drops back to latest-only.
  const toggleThinkingLatestOnly = useCallback(() => {
    preserveScrollAfterTranscriptHeightChange(() => {
      if (!thinkingItemsVisible || thinkingLatestOnly) {
        if (!thinkingItemsVisible) {
          setThinkingItemsVisible(true);
          saveSessionThinkingVisible(true);
          setConversationThinkingPreviewState({
            stateKey: conversationViewStateKey,
            collapsedSlots: new Set(),
            dismissedSlots: new Set(),
          });
        }
        if (thinkingLatestOnly) {
          setThinkingLatestOnly(false);
          saveSessionThinkingLatestOnly(false);
        }
        expandAllThinkingItems();
        return;
      }
      setThinkingLatestOnly(true);
      saveSessionThinkingLatestOnly(true);
    });
  }, [
    expandAllThinkingItems,
    conversationViewStateKey,
    preserveScrollAfterTranscriptHeightChange,
    thinkingItemsVisible,
    thinkingLatestOnly,
  ]);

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

  const beginTurnNavigation = useCallback(() => {
    stopFollowingForUserScroll(containerRef.current?.parentElement);
    scheduleSettledScrollState();
  }, [stopFollowingForUserScroll, scheduleSettledScrollState]);

  const {
    beginSearchMatchReveal,
    clearSearchMatchHighlight,
    markSearchMatchLanded,
  } = useSearchMatchHighlight(inert);
  const revealSearchMatch = useCallback(
    (targetId: string, showMotionCue: boolean) => {
      const query = userTurnNavSearchState?.query ?? "";
      const caseSensitive = userTurnNavSearchState?.caseSensitive ?? false;
      const highlightSearchMatch = beginSearchMatchReveal();
      scrollToRenderId(
        targetId,
        "auto",
        "center",
        showMotionCue,
        undefined,
        (found) => {
          const row = findRenderRow(containerRef.current, targetId);
          const scrollport = containerRef.current?.parentElement;
          if (found && row && scrollport)
            highlightSearchMatch(row, scrollport, query, caseSensitive);
        },
      );
    },
    [beginSearchMatchReveal, scrollToRenderId, userTurnNavSearchState],
  );

  const jumpToSearchTarget = useCallback(
    (targetId: string, settle = true) => {
      beginTurnNavigation();
      revealSearchMatch(targetId, true);
      if (!settle) {
        return;
      }
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
      }
      settleSearchJumpFrameRef.current = requestAnimationFrame(() => {
        settleSearchJumpFrameRef.current = requestAnimationFrame(() => {
          settleSearchJumpFrameRef.current = null;
          // Recap/activity/synthetic rows often reflow after the first
          // geometry read. Re-center once on settled heights so the rail
          // preview and the landed viewport agree.
          revealSearchMatch(targetId, false);
        });
      });
    },
    [beginTurnNavigation, revealSearchMatch],
  );
  useEffect(
    () => () => {
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
        settleSearchJumpFrameRef.current = null;
      }
    },
    [],
  );

  const completeProgressiveReveal = useCallback(() => {
    progressiveCompletedRenderKeyRef.current = progressiveRenderCycleKey;
    progressiveActiveRenderKeyRef.current = null;
    setRetainedProgressiveWindowKey(null);
  }, [progressiveRenderCycleKey]);

  const closeSearchAtMatch = useCallback(
    (targetId: string) => {
      // A search landing at the tail may have re-acquired Follow before a
      // subsequent reader scroll event arrives. Own the anchor before closing
      // search can notify the content ResizeObserver.
      beginTurnNavigation();
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
        settleSearchJumpFrameRef.current = null;
      }
      flushSync(() => {
        completeProgressiveReveal();
        preserveScrollAfterTranscriptHeightChange(
          () => closeSearch(false),
          targetId,
          true,
        );
      });
      markSearchMatchLanded();
    },
    [
      beginTurnNavigation,
      closeSearch,
      completeProgressiveReveal,
      preserveScrollAfterTranscriptHeightChange,
      markSearchMatchLanded,
    ],
  );
  const commitSearchJump = useCallback(
    (targetId: string) => {
      closeSearchAtMatch(targetId);
      jumpToSearchTarget(targetId, false);
    },
    [closeSearchAtMatch, jumpToSearchTarget],
  );

  const startSearch = useCallback(
    (scope: SessionIsearchScope) => {
      clearSearchMatchHighlight();
      beginTurnNavigation();
      openSearch(scope);
    },
    [beginTurnNavigation, clearSearchMatchHighlight, openSearch],
  );

  const handleSearchMatchSelect = useCallback(
    (id: string, targetId: string, close = false) => {
      selectSearchMatch(id, targetId);
      const preparedTarget = prepareSearchTarget(id);
      const jump = close ? commitSearchJump : jumpToSearchTarget;
      if (preparedTarget instanceof Promise) {
        void preparedTarget.then((hydratedTargetId) => {
          if (!hydratedTargetId) return;
          requestAnimationFrame(() => jump(hydratedTargetId));
        });
      } else if (preparedTarget !== null) {
        jump(preparedTarget);
      }
    },
    [
      commitSearchJump,
      jumpToSearchTarget,
      prepareSearchTarget,
      selectSearchMatch,
    ],
  );

  const scrollToCurrent = useCallback(() => {
    clearSearchMatchHighlight();
    setNewOutputBelowVisible(false);
    cancelSearchTargetPreparation();
    clearHistorySearchWindow();
    forceScrollToCurrent(FOLLOW_CATCH_UP_DELAYS_MS, {
      allowThinkingDeltas: true,
    });
  }, [
    cancelSearchTargetPreparation,
    clearSearchMatchHighlight,
    clearHistorySearchWindow,
    forceScrollToCurrent,
    setNewOutputBelowVisible,
  ]);

  const navigateToAdjacentHiddenUserTurn = useCallback(
    (direction: "previous" | "next", requestOlderWhenMissing = true) => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!messageList || !scrollContainer) return;
      const targetId = getAdjacentHiddenUserTurnTarget(
        getNavigatorAnchors(),
        messageList,
        scrollContainer,
        direction,
        transcriptRenderWindow.getRenderIdTop,
      );
      if (!targetId) {
        if (direction === "previous" && requestOlderWhenMissing) {
          loadOlderOnDemandRef.current();
        }
        return;
      }
      reportFollowingBottom(false);
      scrollToRenderId(targetId, "auto", "start", true);
      scheduleSettledScrollState();
    },
    [
      getNavigatorAnchors,
      reportFollowingBottom,
      scheduleSettledScrollState,
      scrollToRenderId,
      transcriptRenderWindow.getRenderIdTop,
    ],
  );

  useEffect(() => {
    if (inert) {
      stopSearchArrowRepeat();
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "End" ||
          event.code === "End" ||
          event.key === "." ||
          event.code === "Period")
      ) {
        event.preventDefault();
        event.stopPropagation();
        scrollToCurrent();
        return;
      }
      const turnNavigationDirection = searchActive
        ? null
        : getUserTurnNavigationDirection(event);
      if (turnNavigationDirection) {
        event.preventDefault();
        event.stopPropagation();
        navigateToAdjacentHiddenUserTurn(
          turnNavigationDirection,
          !event.repeat,
        );
        return;
      }
      if (isCtrlKeyShortcut(event, "o", "KeyO")) {
        event.preventDefault();
        event.stopPropagation();
        toggleThinkingItemsVisible();
        return;
      }
      const requestedScope = getSessionIsearchShortcutScope(event);
      if (requestedScope) {
        event.preventDefault();
        event.stopPropagation();
        if (searchActive && searchScope === requestedScope) {
          moveSearchSelection("previous");
        } else {
          startSearch(requestedScope);
        }
        return;
      }
      if (!searchActive) {
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === "ArrowUp" ? "previous" : "next";
        handleSearchArrowKey(direction, event.repeat);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        stopSearchArrowRepeat();
        const committedTargetId = getCommittedSearchTargetId();
        if (committedTargetId) closeSearchAtMatch(committedTargetId);
        else closeSearch(true);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const selectedAnchorId = getSelectedSearchAnchorId();
        const selectedTargetId = getSelectedSearchTargetId();
        stopSearchArrowRepeat();
        if (selectedAnchorId && selectedTargetId) {
          // Same jump as clicking the highlighted match; then close while
          // pinning that row so unhiding non-matches cannot move it.
          const preparedTarget = prepareSearchTarget(selectedAnchorId);
          if (preparedTarget instanceof Promise) {
            void preparedTarget.then((hydratedTargetId) => {
              if (!hydratedTargetId) return;
              requestAnimationFrame(() => commitSearchJump(hydratedTargetId));
            });
          } else if (preparedTarget !== null) {
            commitSearchJump(preparedTarget);
          }
        } else {
          closeSearch(false);
        }
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        stopSearchArrowRepeat();
      }
    };
    // A plain click on the framed match row accepts it, as Enter does.
    // Controls and links inside the row keep their own actions, and a
    // click that ends a text selection is not an acceptance.
    const handleMatchRowClick = (event: MouseEvent) => {
      if (!searchActive || event.button !== 0 || event.defaultPrevented) return;
      const target = event.target as Element | null;
      const row = target?.closest<HTMLElement>('[data-search-match="true"]');
      if (!row || !containerRef.current?.contains(row)) return;
      if (target?.closest("a, button, input, select, textarea, summary"))
        return;
      if (!window.getSelection()?.isCollapsed) return;
      const selectedAnchorId = getSelectedSearchAnchorId();
      const selectedTargetId = getSelectedSearchTargetId();
      if (!selectedAnchorId || !selectedTargetId) return;
      event.preventDefault();
      stopSearchArrowRepeat();
      closeSearchAtMatch(selectedTargetId);
    };
    // The toolbar's search button: open in the last-used scope, or return
    // focus to the open search. The synchronous commit mounts the input
    // inside the tap, which is what lets a touch keyboard open.
    const handleOpenRequest = () => {
      if (searchActive) {
        openSearch(searchScope);
        return;
      }
      flushSync(() => startSearch(searchScope));
    };
    window.addEventListener("click", handleMatchRowClick);
    window.addEventListener(SESSION_ISEARCH_OPEN_EVENT, handleOpenRequest);

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    return () => {
      window.removeEventListener("click", handleMatchRowClick);
      window.removeEventListener(SESSION_ISEARCH_OPEN_EVENT, handleOpenRequest);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
    };
  }, [
    closeSearchAtMatch,
    closeSearch,
    commitSearchJump,
    getCommittedSearchTargetId,
    getSelectedSearchAnchorId,
    getSelectedSearchTargetId,
    handleSearchArrowKey,
    moveSearchSelection,
    navigateToAdjacentHiddenUserTurn,
    openSearch,
    prepareSearchTarget,
    scrollToCurrent,
    searchActive,
    searchScope,
    startSearch,
    stopSearchArrowRepeat,
    toggleThinkingItemsVisible,
    inert,
  ]);

  // Load older messages with scroll position preservation
  const handleLoadOlder = useCallback(() => {
    if (searchActiveRef.current || historySearchWindowRef.current) {
      return;
    }
    const revealsLoadedTurns =
      effectiveConversationViewEnabled &&
      conversationWindow.hiddenTurnCount > 0;
    const fetchesOlderMessages =
      !!onLoadOlderMessages &&
      hasOlderMessages &&
      !loadingOlder &&
      (!revealsLoadedTurns ||
        conversationWindow.hiddenTurnCount < conversationViewTurnLimit);
    if (!revealsLoadedTurns && !fetchesOlderMessages) {
      return;
    }

    if (fetchesOlderMessages) {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      pendingOlderPageScrollRef.current =
        messageList && scrollContainer
          ? {
              wasAtBottom: isNearScrollBottom(scrollContainer),
              scrollTop: scrollContainer.scrollTop,
              scrollHeight: scrollContainer.scrollHeight,
              anchor: getFirstVisibleRenderAnchor(messageList, scrollContainer),
            }
          : null;
    }

    preserveScrollAfterTranscriptHeightChange(() => {
      if (revealsLoadedTurns) {
        setConversationWindowExpansion((previous) => ({
          stateKey: conversationViewStateKey,
          bounded: true,
          additionalTurns:
            (previous.stateKey === conversationViewStateKey
              ? previous.additionalTurns
              : 0) + conversationViewTurnLimit,
        }));
      }
      if (fetchesOlderMessages) {
        try {
          const completion = onLoadOlderMessages();
          if (completion instanceof Promise) {
            const finishOlderPageLoad = () => {
              setOlderPageLoadCompletionRevision((previous) => previous + 1);
            };
            void completion.then(finishOlderPageLoad, finishOlderPageLoad);
          } else {
            pendingOlderPageScrollRef.current = null;
          }
        } catch (error) {
          pendingOlderPageScrollRef.current = null;
          throw error;
        }
      }
    });
  }, [
    conversationViewTurnLimit,
    conversationViewStateKey,
    conversationWindow.hiddenTurnCount,
    effectiveConversationViewEnabled,
    hasOlderMessages,
    loadingOlder,
    onLoadOlderMessages,
    preserveScrollAfterTranscriptHeightChange,
  ]);
  loadOlderOnDemandRef.current = () => {
    if (!pendingOlderPageScrollRef.current) {
      handleLoadOlder();
    }
  };

  const restorePendingOlderPageScroll = useCallback(
    (pending: NonNullable<typeof pendingOlderPageScrollRef.current>): void => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!messageList || !scrollContainer) return;
      isProgrammaticScrollRef.current = true;

      if (pending.wasAtBottom) {
        scrollToBottom(scrollContainer);
      } else {
        const anchorRow = pending.anchor
          ? findRenderRow(messageList, pending.anchor.id)
          : null;
        if (anchorRow && pending.anchor) {
          restoreScrollToAnchorRow(
            scrollContainer,
            anchorRow,
            pending.anchor.topOffset,
          );
        } else {
          scrollContainer.scrollTop = Math.max(
            0,
            pending.scrollTop +
              scrollContainer.scrollHeight -
              pending.scrollHeight,
          );
        }
      }
      lastHeightRef.current = scrollContainer.scrollHeight;
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    },
    [scrollToBottom, lastHeightRef, isProgrammaticScrollRef],
  );

  useLayoutEffect(() => {
    void chunkedTimelinePrepend.revision;
    const pending = pendingOlderPageScrollRef.current;
    if (!pending || !chunkedTimelinePrepend.active) return;
    restorePendingOlderPageScroll(pending);
  }, [
    chunkedTimelinePrepend.active,
    chunkedTimelinePrepend.revision,
    restorePendingOlderPageScroll,
  ]);

  useLayoutEffect(() => {
    if (
      olderPageLoadCompletionRevision === 0 ||
      chunkedTimelinePrepend.active
    ) {
      return;
    }
    const pending = pendingOlderPageScrollRef.current;
    pendingOlderPageScrollRef.current = null;
    if (!pending) return;
    restorePendingOlderPageScroll(pending);
  }, [
    chunkedTimelinePrepend.active,
    olderPageLoadCompletionRevision,
    restorePendingOlderPageScroll,
  ]);

  const automaticOlderLoadKey = useMemo(() => {
    const keys: string[] = [];
    if (
      effectiveConversationViewEnabled &&
      conversationWindow.hiddenTurnCount > 0
    ) {
      keys.push(
        `conversation:${conversationViewStateKey ?? "default"}:${conversationWindow.hiddenTurnCount}`,
      );
    }
    if (hasOlderMessages) {
      keys.push(`page:${olderMessagesCursor ?? "unkeyed"}`);
    }
    return keys.length > 0 ? keys.join("|") : null;
  }, [
    conversationViewStateKey,
    conversationWindow.hiddenTurnCount,
    effectiveConversationViewEnabled,
    hasOlderMessages,
    olderMessagesCursor,
  ]);

  useEffect(() => {
    if (
      inert ||
      loadingOlder ||
      searchActive ||
      historySearchWindow ||
      !automaticOlderLoadKey
    ) {
      return;
    }
    const boundary = loadOlderBoundaryRef.current;
    const scrollContainer = containerRef.current?.parentElement;
    const Observer = window.IntersectionObserver;
    if (!boundary || !scrollContainer || !Observer) return;

    const observer = new Observer(
      (entries) => {
        const entry = entries.find(
          (candidate) => candidate.target === boundary,
        );
        if (!entry) return;
        if (pendingOlderPageScrollRef.current) return;
        if (!entry.isIntersecting) {
          automaticOlderLoadRequiresExitRef.current = false;
          if (automaticOlderLoadAttemptRef.current === automaticOlderLoadKey) {
            automaticOlderLoadAttemptRef.current = null;
          }
          return;
        }
        if (automaticOlderLoadRequiresExitRef.current) return;
        if (automaticOlderLoadAttemptRef.current === automaticOlderLoadKey) {
          return;
        }
        automaticOlderLoadAttemptRef.current = automaticOlderLoadKey;
        automaticOlderLoadRequiresExitRef.current = true;
        handleLoadOlder();
      },
      { root: scrollContainer },
    );
    observer.observe(boundary);
    return () => observer.disconnect();
  }, [
    automaticOlderLoadKey,
    handleLoadOlder,
    historySearchWindow,
    inert,
    loadingOlder,
    searchActive,
  ]);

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
        newOutputBelow={newOutputBelowVisible}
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
          onNavigateStart={beginTurnNavigation}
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
          searchState={userTurnNavSearchState}
        />
        {renderSearchPanel(handleSearchMatchSelect)}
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
              percent={progressiveRenderPercent}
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
                conversationViewTurnLimit={conversationViewTurnLimit}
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
              collapsedConversationThinkingPreviewSlots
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
            hasThinkingItems={hasThinkingItems}
            onToggleThinkingItemsVisible={toggleThinkingItemsVisible}
            thinkingLatestOnly={thinkingLatestOnly}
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
