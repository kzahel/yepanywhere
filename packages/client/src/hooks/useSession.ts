import {
  type ProviderRuntimeStatus,
  type RecapMode,
  type SlashCommand,
  type UploadedFile,
  normalizeRecapAfterSeconds,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { markReloadPerfPhase } from "../lib/diagnostics/reloadPerfProbe";
import { logSessionUiTrace } from "../lib/diagnostics/uiTrace";
import { createStreamDispatchCoalescer } from "../lib/streamDispatchCoalescer";
import {
  hasUnconfirmedSelfSends,
  ownedSessionShouldFetchDurableTranscript,
  PENDING_SEND_RECONCILE_MS,
} from "../lib/deliveryState";
import { extractSessionIdFromFileEvent } from "../lib/sessionFile";
import {
  sessionModelPick,
  sessionPermissionModePick,
} from "../lib/sessionPickStorage";
import type { InputRequest, Message, PermissionMode } from "../types";
import {
  type FileChangeEvent,
  type ProcessStateEvent,
  type SessionMetadataChangedEvent,
  type SessionStatusEvent,
  type SessionUpdatedEvent,
  useFileActivity,
} from "./useFileActivity";
import {
  type IncrementalFetchTrigger,
  type SessionLoadResult,
  useSessionMessages,
} from "./useSessionMessages";
import { useRuntimeReads } from "./useRuntimeReads";
import { useUnmatchedLaunchChildren } from "./useUnmatchedLaunchChildren";
import { useSessionMetadataRead } from "./useSessionMetadataRead";
import { useSessionStream } from "./useSessionStream";
import {
  type SessionWatchChangeEvent,
  useSessionWatchStream,
} from "./useSessionWatchStream";
import {
  type StreamingMarkdownCallbacks,
  useStreamingContent,
} from "./useStreamingContent";
import {
  mergeSessionMetadataRefresh,
  shouldRefreshSessionMetadata,
} from "../lib/sessionDetail/sessionMetadataRefresh";
import {
  type ProcessState,
  parseProcessState,
} from "../lib/sessionDetail/processState";
import {
  buildSessionFileChangePerfDetail,
  type RecentSessionFileFacts,
  recordSessionFileChangeFact,
} from "../lib/sessionDetail/sessionFileChangeFacts";
import {
  applySessionMetadataChangedEvent,
  applySessionUpdatedEvent,
} from "../lib/sessionDetail/sessionMetadataEvents";
import {
  applySessionStreamEvent,
  type SessionConfigurationFailure,
} from "../lib/sessionDetail/sessionStreamEvents";
import type { SessionStreamEventData } from "../lib/sessionDetail/sessionStreamMessage";
import {
  type DeferredMessage,
  type PendingMessage,
  removeDeliveredPendingMessages,
  userTurnMatchesPending,
} from "../lib/sessionDetail/userTurnEcho";
import { useAwayRecap } from "./useAwayRecap";
import { useSessionCompacting } from "./useSessionCompacting";
import { useSessionStreamActivity } from "./useSessionStreamActivity";

const THROTTLE_MS = 500;

export function useSession(
  projectId: string,
  sessionId: string,
  initialStatus?: {
    owner: "self";
    processId: string;
    permissionMode?: PermissionMode;
    appliedPermissionMode?: PermissionMode;
    modeVersion?: number;
    recapAfterSeconds?: number;
    recapMode?: RecapMode;
  },
  streamingMarkdownCallbacks?: StreamingMarkdownCallbacks,
  options?: {
    tailTurns?: number;
    tailFrom?: string;
    detailedLoadingProgress?: boolean;
    backgroundEffectsPaused?: boolean;
    onConfigurationError?: (failure: SessionConfigurationFailure) => void;
  },
) {
  const sourceSummary = useCurrentSourceRuntime().summary;
  const readSessionMetadata = useSessionMetadataRead(projectId, sessionId);
  const backgroundEffectsPaused = options?.backgroundEffectsPaused === true;
  useEffect(() => {
    markReloadPerfPhase("session_background_effects_changed", {
      mounted: true,
      sessionId,
      paused: backgroundEffectsPaused,
    });
    return () => {
      markReloadPerfPhase("session_background_effects_changed", {
        mounted: false,
        sessionId,
        paused: backgroundEffectsPaused,
      });
    };
  }, [backgroundEffectsPaused, sessionId]);
  // If we have initial status, assume process is in-turn (just started)
  const [processState, setProcessState] = useState<ProcessState>(
    initialStatus ? "in-turn" : "idle",
  );
  const hasOptimisticInitialStatus = initialStatus !== undefined;
  const [pendingInputRequest, setPendingInputRequest] =
    useState<InputRequest | null>(null);
  const handleNoProcess = useCallback(() => {
    setProcessState("idle");
    setPendingInputRequest(null);
  }, []);
  // Navigation can supply the first status, which connects the stream at once.
  const {
    status,
    setStatus,
    setObservedStatus,
    updateSessionRef,
    noteLifecycleObservation,
    beginRuntimeSnapshot,
    isRuntimeSnapshotCurrent,
    publishRead,
    settleOwnership,
    settleLoad,
    noteStreamFailed,
    noteSnapshotFailed,
  } = useRuntimeReads({
    projectId,
    sessionId,
    initialStatus,
    onNoProcess: handleNoProcess,
  });
  const setObservedProcessState = useCallback<typeof setProcessState>(
    (nextProcessState) => {
      noteLifecycleObservation();
      setProcessState(nextProcessState);
    },
    [noteLifecycleObservation],
  );
  const setObservedPendingInputRequest = useCallback<
    typeof setPendingInputRequest
  >(
    (nextPendingInputRequest) => {
      noteLifecycleObservation();
      setPendingInputRequest(nextPendingInputRequest);
    },
    [noteLifecycleObservation],
  );
  const [error, setError] = useState<Error | null>(null);
  const reconciledTranscriptRef = useRef<{
    sessionId: string;
    updatedAt: string | undefined;
  }>({ sessionId, updatedAt: undefined });
  if (reconciledTranscriptRef.current.sessionId !== sessionId) {
    reconciledTranscriptRef.current = { sessionId, updatedAt: undefined };
  }
  const handleTranscriptReconciled = useCallback(
    (updatedAt: string) => {
      setError(null);
      if (reconciledTranscriptRef.current.sessionId === sessionId) {
        reconciledTranscriptRef.current.updatedAt = updatedAt;
      }
    },
    [sessionId],
  );

  const reportProviderRuntimeStatus = useCallback(
    (
      targetSessionId: string,
      providerRuntimeStatus: ProviderRuntimeStatus | undefined,
    ) => {
      sourceSummary.reportProviderRuntimeStatusSnapshot({
        sessionId: targetSessionId,
        projectId,
        providerRuntimeStatus: providerRuntimeStatus ?? null,
      });
    },
    [projectId, sourceSummary],
  );

  // Actual session ID from server (may differ from URL sessionId during temp→real ID transition)
  // This happens when createSession returns before the SDK sends the real session ID
  const [actualSessionId, setActualSessionId] = useState<string>(sessionId);

  const {
    lastStreamActivityAt,
    noteStreamActivity,
    noteStreamProgressLiveness,
    sessionLiveness,
    setSessionLiveness,
  } = useSessionStreamActivity({ noteLifecycleObservation });

  // Pending messages queue - messages waiting for server confirmation
  // These are displayed separately from the main message list
  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>([]);

  // Deferred messages queue — a mirror of the server's queue summary. Server
  // snapshots replace it wholesale; delivered user echoes may remove rows by
  // tempId so a missed queue event cannot leave accepted messages visible.
  const [deferredMessages, setDeferredMessagesState] = useState<
    DeferredMessage[]
  >([]);
  const deliveredDeferredTempIdsRef = useRef<Set<string>>(new Set());
  const setDeferredMessages = useCallback((messages: DeferredMessage[]) => {
    const deliveredTempIds = deliveredDeferredTempIdsRef.current;
    setDeferredMessagesState(
      deliveredTempIds.size === 0
        ? messages
        : messages.filter(
            (message) =>
              !message.tempId || !deliveredTempIds.has(message.tempId),
          ),
    );
  }, []);

  // Reset when switching sessions; the server's connected event repopulates it.
  useEffect(() => {
    void sessionId;
    deliveredDeferredTempIdsRef.current.clear();
    setDeferredMessagesState([]);
  }, [sessionId]);

  // Permission mode state: localMode is UI-selected, serverMode is confirmed by server.
  // A live process's mode (from initialStatus) stays authoritative; only when there
  // is no live-process mode do we restore the user's last choice from storage instead
  // of dropping to "default".
  const initialPermissionMode =
    initialStatus?.permissionMode ??
    sessionPermissionModePick.load(sessionId) ??
    "default";
  const initialModeVersion = initialStatus?.modeVersion ?? 0;
  const [localMode, setLocalMode] = useState<PermissionMode>(
    initialPermissionMode,
  );
  // Browser restoration is a display fallback, not an explicit resume request.
  const [permissionModeOverride, setPermissionModeOverride] = useState<{
    sessionId: string;
    mode: PermissionMode;
  } | null>(null);
  const [, setServerMode] = useState<PermissionMode>(initialPermissionMode);
  const [modeVersion, setModeVersion] = useState<number>(initialModeVersion);
  const localModeRef = useRef<PermissionMode>(localMode);
  // In-place session switches reuse this hook instance (page reloads remount it and
  // use the initializer above). Restore the switched-to session's stored mode, but
  // skip the initial mount so a live process's authoritative mode is not clobbered.
  const restoredModeSessionRef = useRef(sessionId);
  useEffect(() => {
    if (restoredModeSessionRef.current === sessionId) {
      return;
    }
    restoredModeSessionRef.current = sessionId;
    setPermissionModeOverride(null);
    setLocalMode(sessionPermissionModePick.load(sessionId) ?? "default");
  }, [sessionId]);
  // Track whether we've already processed a stream "connected" event in this mount.
  // For Codex providers, the first connected-event catch-up fetch can duplicate
  // freshly streamed messages because JSONL and stream IDs are not yet aligned.
  const hasHandledConnectedEventRef = useRef(false);

  // Reset connected-event tracking when switching sessions.
  useEffect(() => {
    void sessionId;
    hasHandledConnectedEventRef.current = false;
    noteLifecycleObservation();
    setSessionLiveness(null);
  }, [noteLifecycleObservation, sessionId, setSessionLiveness]);

  const recapModeRef = useAwayRecap({ projectId, sessionId, status });

  // Slash commands available for this session (from init message)
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  // Tools available for this session (from init message)
  const [sessionTools, setSessionTools] = useState<string[]>([]);
  // MCP servers available for this session (from init message)
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null);
  const lastKnownModeVersionRef = useRef<number>(initialModeVersion);

  useEffect(() => {
    localModeRef.current = localMode;
  }, [localMode]);

  // Apply server mode update only if version is >= our last known version
  // This syncs local mode only when the server update is authoritative.
  const applyServerModeUpdate = useCallback(
    (mode: PermissionMode, version: number) => {
      if (version >= lastKnownModeVersionRef.current) {
        lastKnownModeVersionRef.current = version;
        setServerMode(mode);
        setModeVersion(version);
        localModeRef.current = mode;
        setLocalMode(mode);
        sessionPermissionModePick.save(sessionId, mode);
        setPermissionModeOverride((pending) =>
          pending?.sessionId === sessionId && pending.mode === mode
            ? null
            : pending,
        );
      }
    },
    [sessionId],
  );

  // One light read of who owns the process and its state. The same answer names
  // the children, which must not wait behind the process that they belong to.
  const reconcileSessionRuntime = useCallback(
    async (options?: { ignoreIfLiveSnapshotHandled?: boolean }) => {
      const snapshotToken = beginRuntimeSnapshot();
      let data: Awaited<ReturnType<typeof readSessionMetadata>>;
      try {
        data = await readSessionMetadata();
      } catch (error) {
        noteSnapshotFailed(snapshotToken, error);
        throw error;
      }
      if (
        options?.ignoreIfLiveSnapshotHandled &&
        hasHandledConnectedEventRef.current
      ) {
        return;
      }
      if (!isRuntimeSnapshotCurrent(snapshotToken)) {
        return;
      }
      updateSessionRef.current?.((prev) =>
        mergeSessionMetadataRefresh(prev, data.session ?? {}),
      );
      reportProviderRuntimeStatus(sessionId, data.providerRuntimeStatus);
      setDeferredMessages(data.deferredMessages ?? []);
      const metadataProcessState = parseProcessState(data.processState);
      if (metadataProcessState) {
        setProcessState(metadataProcessState);
      }
      if (!data.ownership) return;
      publishRead(data.ownership, snapshotToken.askedAt);
      if (data.ownership.owner === "none") return;
      if (
        metadataProcessState === "waiting-input" &&
        data.pendingInputRequest
      ) {
        setPendingInputRequest(data.pendingInputRequest);
      } else if (
        metadataProcessState &&
        metadataProcessState !== "waiting-input"
      ) {
        setPendingInputRequest(null);
      }
    },
    [
      beginRuntimeSnapshot,
      isRuntimeSnapshotCurrent,
      noteSnapshotFailed,
      publishRead,
      readSessionMetadata,
      reportProviderRuntimeStatus,
      sessionId,
      setDeferredMessages,
      updateSessionRef,
    ],
  );

  // Handle initial load completion from useSessionMessages
  const handleLoadComplete = useCallback(
    (result: SessionLoadResult) => {
      setError(null);
      settleLoad(result.status);

      // Sync permission mode from server if owned
      if (
        result.status.owner === "self" &&
        result.status.permissionMode &&
        result.status.modeVersion !== undefined
      ) {
        applyServerModeUpdate(
          result.status.permissionMode,
          result.status.modeVersion,
        );
      }
      // Set pending input request from API response immediately
      // This fixes race condition where stream connection is delayed but tool approval is pending
      if (result.pendingInputRequest) {
        setPendingInputRequest(result.pendingInputRequest as InputRequest);
      }
      // Set slash commands from API response so the "/" button appears reliably.
      // The SSE init message that normally carries these is discarded after
      // ~30s; stopped providers with static commands also rely on this payload.
      setSlashCommands(result.slashCommands ?? []);
      setDeferredMessages(result.deferredMessages ?? []);

      // Navigation status is an optimistic seed for a newly started session.
      // Browser history can later replay that same seed after the process has
      // become idle, while the full session-detail response carries ownership
      // but not process state. Reconcile through the lightweight runtime
      // snapshot so a missed stream/activity event cannot leave false activity.
      if (hasOptimisticInitialStatus && !hasHandledConnectedEventRef.current) {
        void reconcileSessionRuntime({
          ignoreIfLiveSnapshotHandled: true,
        }).catch(() => {});
      }

      // Focusing a non-running session: its list/hover preview gets no live
      // session-updated events, so recompute it once (the server pushes the
      // result). Owned/external sessions are tracked live. See
      // topics/session-hovercard-recent-activity.md.
      if (result.status.owner === "none") {
        void api.refreshSessionPreview(projectId, sessionId).catch(() => {});
      }
    },
    [
      applyServerModeUpdate,
      hasOptimisticInitialStatus,
      projectId,
      reconcileSessionRuntime,
      sessionId,
      setDeferredMessages,
      settleLoad,
    ],
  );

  // Handle initial load error
  const handleLoadError = useCallback((err: Error) => {
    setError(err);
  }, []);

  // Use the session messages hook for message state and stream buffering
  const {
    messages,
    toolUseToAgent,
    markdownAugments,
    applyFinalMarkdownAugment,
    loading,
    sessionLoadProgress,
    session,
    updateSession,
    handleStreamingUpdate,
    handleStreamMessageEvent,
    flushPendingStreamMessage,
    registerToolUseAgent,
    clearStreamingPlaceholders,
    removeUnconfirmedSelfSend,
    fetchNewMessages,
    pagination,
    activeWindowTrimRevision,
    loadingOlder,
    olderLoadContinuationRequired,
    loadOlderMessages,
    readOlderSearchPage,
    initialScrollSnapshot,
    updateRouteScrollSnapshot,
    updateActiveWindowFollowingBottom,
    restoredFromSnapshot,
    refreshTranscriptTail,
    messageHydration,
    fetchSessionMetadata,
  } = useSessionMessages({
    projectId,
    sessionId,
    tailTurns: options?.tailTurns,
    tailFrom: options?.tailFrom,
    detailedLoadingProgress: options?.detailedLoadingProgress,

    onSessionRead: settleOwnership,
    onLoadComplete: handleLoadComplete,
    onTranscriptReconciled: handleTranscriptReconciled,
    onLoadError: handleLoadError,
  });
  updateSessionRef.current = updateSession;

  // Keep the last server-owned choice through the dormant -> owned transition,
  // before the replacement process's stream publishes its first mode event.
  const savedPermissionMode = session?.effectiveLaunchSettings?.permissionMode;
  useEffect(() => {
    if (
      status.owner === "self" ||
      !savedPermissionMode ||
      permissionModeOverride
    )
      return;
    localModeRef.current = savedPermissionMode;
    setLocalMode(savedPermissionMode);
    sessionPermissionModePick.save(sessionId, savedPermissionMode);
  }, [savedPermissionMode, permissionModeOverride, sessionId, status.owner]);

  const messagesRef = useRef<Message[]>(messages);
  const messagesLoadingRef = useRef(loading);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    messagesLoadingRef.current = loading;
  }, [loading]);

  const { isCompacting, setIsCompacting } = useSessionCompacting({
    sessionId,
    status,
    messages,
    messagesRef,
    messagesLoadingRef,
  });

  const nextClientOrderRef = useRef(0);

  useEffect(() => {
    void sessionId;
    nextClientOrderRef.current = 0;
  }, [sessionId]);

  // Optimistic pending sends (the normal-send flow) reconcile against the
  // transcript by content. Deferred rows reconcile only by explicit tempId in
  // the live echo; queue snapshots remain authoritative for every other change.
  useEffect(() => {
    setPendingMessages((prev) =>
      removeDeliveredPendingMessages(prev, messages),
    );
  }, [messages]);

  // Tracks whether any self-sent turn is still awaiting its durable
  // transcript copy (delivery-state "sent"); read by handleFileChange via ref
  // so the handler identity stays stable. pendingCountRef is the prior
  // stage: Sending chips that have not received a live echo yet.
  const hasUnconfirmedSendsRef = useRef(false);
  const pendingCountRef = useRef(0);
  useEffect(() => {
    hasUnconfirmedSendsRef.current = hasUnconfirmedSelfSends(messages);
  }, [messages]);
  useEffect(() => {
    pendingCountRef.current = pendingMessages.length;
  }, [pendingMessages]);

  // Update local mode (UI selection) and sync to server if process is active
  const setPermissionMode = useCallback(
    async (mode: PermissionMode) => {
      setPermissionModeOverride({ sessionId, mode });
      localModeRef.current = mode;
      setLocalMode(mode);
      sessionPermissionModePick.save(sessionId, mode);

      // If there's an active process, immediately sync to server
      if (status.owner === "self" || status.owner === "external") {
        try {
          const result = await api.setPermissionMode(sessionId, mode);
          // Update server-confirmed mode
          if (result.modeVersion >= lastKnownModeVersionRef.current) {
            lastKnownModeVersionRef.current = result.modeVersion;
            setServerMode(result.permissionMode);
            setModeVersion(result.modeVersion);
            setPermissionModeOverride((pending) =>
              pending?.sessionId === sessionId &&
              pending.mode === result.permissionMode
                ? null
                : pending,
            );
          }
          if (result.appliedPermissionMode) {
            setStatus((prev) =>
              prev.owner === "self"
                ? {
                    ...prev,
                    appliedPermissionMode: result.appliedPermissionMode,
                  }
                : prev,
            );
          }
        } catch (err) {
          // If API fails (e.g., no active process), mode will be sent on next message
          console.warn("Failed to sync permission mode:", err);
        }
      }
    },
    [sessionId, setStatus, status.owner],
  );

  // Throttle state for incremental fetching
  const throttleRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    pending: boolean;
    pendingTrigger?: IncrementalFetchTrigger;
  }>({ timer: null, pending: false });
  const recentSessionFileFactsRef = useRef<RecentSessionFileFacts>(new Map());

  // Add a message to the pending queue
  // Generates a tempId that will be sent to the server and echoed back in stream
  const addPendingMessage = useCallback(
    (
      content: string,
      attachments?: UploadedFile[],
      timestamp = new Date().toISOString(),
    ): { tempId: string; clientOrder: number } => {
      const clientOrder = nextClientOrderRef.current++;
      const tempId = `temp-${Date.now()}-${clientOrder}`;
      logSessionUiTrace("pending-add", {
        sessionId,
        tempId,
        clientOrder,
        textLength: content.length,
      });
      setPendingMessages((prev) => [
        ...prev,
        {
          tempId,
          content,
          timestamp,
          clientOrder,
          ...(attachments?.length ? { attachments } : {}),
        },
      ]);
      return { tempId, clientOrder };
    },
    [sessionId],
  );

  const isMessageDelivered = useCallback(
    (pending: PendingMessage) =>
      messagesRef.current.some((message) =>
        userTurnMatchesPending(message, pending),
      ),
    [],
  );

  // Remove a pending message by tempId (used when server confirms or send fails)
  const removePendingMessage = useCallback(
    (tempId: string) => {
      logSessionUiTrace("pending-remove", { sessionId, tempId });
      setPendingMessages((prev) => prev.filter((p) => p.tempId !== tempId));
    },
    [sessionId],
  );

  // Update a pending message's fields (e.g. status text)
  const updatePendingMessage = useCallback(
    (tempId: string, updates: Partial<PendingMessage>) => {
      logSessionUiTrace("pending-update", {
        sessionId,
        tempId,
        hasStatus: updates.status !== undefined,
      });
      setPendingMessages((prev) =>
        prev.map((p) => (p.tempId === tempId ? { ...p, ...updates } : p)),
      );
    },
    [sessionId],
  );

  useUnmatchedLaunchChildren({
    projectId,
    sessionId,
    messages,
    providerChildren: session?.providerChildren,
    childIdByCall: toolUseToAgent,
    ready: !loading && !options?.backgroundEffectsPaused,
    registerToolUseAgent,
  });

  // Leading + trailing edge throttle:
  // - Leading: fires immediately on first call
  // - Trailing: fires again after timeout if events came during window
  // This ensures no updates are lost
  const throttledFetch = useCallback(
    (trigger?: IncrementalFetchTrigger) => {
      const ref = throttleRef.current;

      if (!ref.timer) {
        // No active throttle - fire immediately (LEADING EDGE)
        markReloadPerfPhase("session_incremental_fetch_requested", trigger);
        void fetchNewMessages(trigger);
        ref.timer = setTimeout(() => {
          ref.timer = null;
          if (ref.pending) {
            const pendingTrigger = ref.pendingTrigger;
            ref.pending = false;
            ref.pendingTrigger = undefined;
            throttledFetch(pendingTrigger); // Fire again (TRAILING EDGE)
          }
        }, THROTTLE_MS);
      } else {
        // Throttled - mark as pending for trailing edge
        ref.pending = true;
        ref.pendingTrigger = trigger;
      }
    },
    [fetchNewMessages],
  );

  // Live user-echo is the fast ack. If that notice is dropped while the
  // tab stays connected, fetch durable history until the chip can match.
  useEffect(() => {
    if (pendingMessages.length === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      throttledFetch({ route: "pending-send-reconcile" });
    }, PENDING_SEND_RECONCILE_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [pendingMessages.length, throttledFetch]);

  // Handle file changes - for non-owned sessions only
  // For owned sessions, stream provides real-time messages and session-updated events
  // provide metadata (title, messageCount), so we don't need to poll the API
  const handleFileChange = useCallback(
    (event: FileChangeEvent) => {
      // Only care about session files
      if (event.fileType !== "session") {
        return;
      }

      // Check if file matches current session (exact match to avoid false positives)
      // File format is: projects/<projectId>/<sessionId>.jsonl
      const fileSessionId = extractSessionIdFromFileEvent(event);
      if (fileSessionId !== sessionId) {
        return;
      }

      // For owned sessions: messages come via the stream, metadata via the
      // session-updated event — skip file-change processing, EXCEPT while a
      // self-send is still awaiting its live echo (Sending chip) or its
      // durable copy. Then the durable rows are what confirms the send, so
      // fetch them mid-turn. Self-limiting: once nothing is pending or
      // unconfirmed, owned sessions go back to skipping.
      if (
        status.owner === "self" &&
        !ownedSessionShouldFetchDurableTranscript({
          hasUnconfirmedSelfSends: hasUnconfirmedSendsRef.current,
          pendingSendCount: pendingCountRef.current,
        })
      ) {
        return;
      }

      const perfDetail = buildSessionFileChangePerfDetail(
        "broad-file-watch",
        event,
      );
      const deduped = recordSessionFileChangeFact(
        recentSessionFileFactsRef.current,
        event,
        "broad-file-watch",
      );
      markReloadPerfPhase("session_file_change_received", {
        ...perfDetail,
        deduped,
      });
      if (deduped) return;

      // For external/idle sessions: fetch both messages and metadata via API
      throttledFetch(perfDetail);
    },
    [sessionId, status.owner, throttledFetch],
  );

  // Handle session content updates via stream (title, messageCount, updatedAt, contextUsage)
  const handleSessionUpdated = useCallback(
    (event: SessionUpdatedEvent) => {
      if (event.sessionId !== sessionId) return;

      // Update session metadata from stream event (no API call needed)
      updateSession((prev) => applySessionUpdatedEvent(prev, event));
    },
    [sessionId, updateSession],
  );

  const handleSessionMetadataChange = useCallback(
    (event: SessionMetadataChangedEvent) => {
      if (event.sessionId !== sessionId) return;

      updateSession((prev) => applySessionMetadataChangedEvent(prev, event));
      if (shouldRefreshSessionMetadata(event)) void fetchSessionMetadata();
      if (event.recapAfterSeconds !== undefined) {
        setStatus((prev) =>
          prev.owner === "self"
            ? {
                ...prev,
                recapAfterSeconds: normalizeRecapAfterSeconds(
                  event.recapAfterSeconds,
                ),
              }
            : prev,
        );
      }
    },
    [sessionId, setStatus, updateSession, fetchSessionMetadata],
  );

  // Listen for session status changes via stream
  const handleSessionStatusChange = useCallback(
    (event: SessionStatusEvent) => {
      if (event.sessionId !== sessionId) return;
      noteLifecycleObservation();

      const ownershipDropped =
        status.owner !== "none" && event.ownership.owner === "none";

      logSessionUiTrace("activity-session-status", {
        sessionId,
        previousOwner: status.owner,
        nextOwner: event.ownership.owner,
        processId:
          event.ownership.owner === "self" ? event.ownership.processId : null,
        permissionMode:
          event.ownership.owner === "self"
            ? event.ownership.permissionMode
            : null,
      });
      setStatus(event.ownership);

      if (ownershipDropped) {
        setProcessState("idle");
        setPendingInputRequest(null);
        throttledFetch();
      }
    },
    [
      noteLifecycleObservation,
      sessionId,
      setStatus,
      status.owner,
      throttledFetch,
    ],
  );

  // Listen for process state changes via activity bus as a backup for session stream
  // This handles the race condition where the session stream might miss a status event
  // (e.g., when backgrounding the tab quickly after starting a session)
  const handleProcessStateChange = useCallback(
    async (event: ProcessStateEvent) => {
      if (event.sessionId !== sessionId) return;

      // Update process state from activity bus
      if (
        event.activity === "idle" ||
        event.activity === "in-turn" ||
        event.activity === "waiting-input"
      ) {
        noteLifecycleObservation();
        logSessionUiTrace("activity-process-state", {
          sessionId,
          activity: event.activity,
          pendingInputType: event.pendingInputType ?? null,
        });
        setProcessState(event.activity);

        // Activity and session content travel over separate subscriptions. An
        // idle event therefore cannot prove that the client received the final
        // assistant message. Reconcile against the durable transcript at this
        // boundary, with a trailing pass for providers that finish persistence
        // just after reporting idle.
        if (event.activity === "idle") {
          setPendingInputRequest(null);
          throttledFetch();
          throttledFetch();
        }
      }

      // If activity bus says waiting-input but we don't have the request,
      // fetch it via REST as a backup
      if (
        event.activity === "waiting-input" &&
        event.pendingInputType &&
        !pendingInputRequest
      ) {
        const snapshotToken = beginRuntimeSnapshot();
        void readSessionMetadata().then((result) => {
          if (!isRuntimeSnapshotCurrent(snapshotToken)) {
            return;
          }
          settleOwnership(result, snapshotToken.askedAt);
          reportProviderRuntimeStatus(sessionId, result.providerRuntimeStatus);
          setDeferredMessages(result.deferredMessages ?? []);
          if (result.pendingInputRequest) {
            setPendingInputRequest(result.pendingInputRequest);
          }
        });
      }
    },
    [
      beginRuntimeSnapshot,
      isRuntimeSnapshotCurrent,
      pendingInputRequest,
      readSessionMetadata,
      reportProviderRuntimeStatus,
      noteLifecycleObservation,
      sessionId,
      setDeferredMessages,
      settleOwnership,
      throttledFetch,
    ],
  );

  // Handle activity bus reconnection (e.g., after phone screen wake).
  // Catches up on messages and ownership changes that occurred while disconnected.
  // Without this, a session that completed while the screen was off would show stale
  // data because the session stream unsubscribes when ownership becomes "none" and
  // nobody triggers fetchNewMessages().
  const handleActivityReconnect = useCallback(async () => {
    void fetchNewMessages();
    try {
      await reconcileSessionRuntime();
    } catch {
      // Any later read names the owner too; the throttle makes two more tries.
      throttledFetch({ route: "reconnect-read-failed" });
      throttledFetch({ route: "reconnect-read-failed" });
    }
  }, [fetchNewMessages, reconcileSessionRuntime, throttledFetch]);

  useFileActivity({
    enabled: !backgroundEffectsPaused,
    onSessionStatusChange: handleSessionStatusChange,
    onFileChange: handleFileChange,
    onSessionMetadataChange: handleSessionMetadataChange,
    onSessionUpdated: handleSessionUpdated,
    onProcessStateChange: handleProcessStateChange,
    onReconnect: handleActivityReconnect,
  });

  // Focused watch stream for non-owned sessions.
  // This is a targeted server-side watch of the currently viewed session file,
  // independent from broad global activity-tree watch behavior.
  const handleSessionWatchChange = useCallback(
    (event: SessionWatchChangeEvent) => {
      if (status.owner === "self") return;
      const perfDetail = buildSessionFileChangePerfDetail(
        "focused-session-watch",
        event,
      );
      const deduped = recordSessionFileChangeFact(
        recentSessionFileFactsRef.current,
        event,
        "focused-session-watch",
      );
      markReloadPerfPhase("session_file_change_received", {
        ...perfDetail,
        deduped,
      });
      if (deduped) return;
      throttledFetch(perfDetail);
    },
    [status.owner, throttledFetch],
  );

  const {
    connected: sessionWatchConnected,
    resubscribing: sessionWatchResubscribing,
  } = useSessionWatchStream(
    !backgroundEffectsPaused && status.owner !== "self"
      ? {
          sessionId,
          projectId,
          provider: session?.provider,
        }
      : null,
    {
      onChange: handleSessionWatchChange,
      onOpen: () => {
        if (messagesLoadingRef.current) return;
        throttledFetch({ route: "focused-session-watch-open" });
      },
      onReconnect: () => {
        if (messagesLoadingRef.current) return;
        throttledFetch({ route: "focused-session-watch-reconnect" });
      },
    },
  );

  // Cleanup throttle timers
  useEffect(() => {
    return () => {
      if (throttleRef.current.timer) {
        clearTimeout(throttleRef.current.timer);
      }
    };
  }, []);

  // Use streaming content hook for handling stream_event stream messages
  const {
    handleStreamEvent,
    clearStreaming,
    cleanup: cleanupStreaming,
  } = useStreamingContent({
    onUpdateMessage: handleStreamingUpdate,
    streamingMarkdownCallbacks,
  });

  // Cleanup streaming timers on unmount
  useEffect(() => {
    return () => {
      cleanupStreaming();
    };
  }, [cleanupStreaming]);

  // Subscribe to live updates
  const handleStreamMessage = useCallback(
    (data: SessionStreamEventData) =>
      applySessionStreamEvent(data, {
        sessionId,
        sessionProvider: session?.provider,
        sessionModel: session?.model,
        deliveredDeferredTempIdsRef,
        hasHandledConnectedEventRef,
        reconciledTranscriptRef,
        recapModeRef,
        streamingMarkdownCallbacks,
        onConfigurationError: options?.onConfigurationError,
        applyFinalMarkdownAugment,
        applyServerModeUpdate,
        clearStreaming,
        clearStreamingPlaceholders,
        fetchNewMessages,
        flushPendingStreamMessage,
        handleStreamEvent,
        handleStreamMessageEvent,
        noteLifecycleObservation,
        noteStreamActivity,
        noteStreamProgressLiveness,
        registerToolUseAgent,
        removePendingMessage,
        reportProviderRuntimeStatus,
        setActualSessionId,
        setDeferredMessages,
        setDeferredMessagesState,
        setIsCompacting,
        setMcpServers,
        setPendingInputRequest,
        setPendingMessages,
        setProcessState,
        setPromptSuggestion,
        setSessionLiveness,
        setSessionTools,
        setSlashCommands,
        setStatus,
        throttledFetch,
        updateSession,
      }),
    [
      applyFinalMarkdownAugment,
      applyServerModeUpdate,
      sessionId,
      handleStreamEvent,
      noteStreamActivity,
      noteStreamProgressLiveness,
      noteLifecycleObservation,
      clearStreaming,
      removePendingMessage,
      streamingMarkdownCallbacks,
      handleStreamMessageEvent,
      flushPendingStreamMessage,
      registerToolUseAgent,
      clearStreamingPlaceholders,
      setIsCompacting,
      setDeferredMessages,
      setStatus,
      updateSession,
      fetchNewMessages,
      throttledFetch,
      reportProviderRuntimeStatus,
      session?.provider,
      session?.model,
      options?.onConfigurationError,
      recapModeRef,
      setSessionLiveness,
    ],
  );

  // Handle stream errors by checking if process is still alive
  // If process died (idle timeout), transition to idle state
  // Uses lightweight metadata endpoint to avoid re-fetching all messages
  const handleStreamError = useCallback(() => {
    noteStreamFailed();
    return reconcileSessionRuntime().catch(() => {});
  }, [noteStreamFailed, reconcileSessionRuntime]);

  // Coalesce stream events before they reach React state. A late-join replay
  // or a busy turn on a large transcript otherwise commits once per event;
  // once commits fall behind arrivals React 19 treats the run as an infinite
  // update loop and throws (lib/streamDispatchCoalescer.ts).
  const handleStreamMessageRef = useRef(handleStreamMessage);
  handleStreamMessageRef.current = handleStreamMessage;
  const streamDispatchCoalescerRef = useRef<ReturnType<
    typeof createStreamDispatchCoalescer<SessionStreamEventData>
  > | null>(null);
  if (!streamDispatchCoalescerRef.current) {
    streamDispatchCoalescerRef.current =
      createStreamDispatchCoalescer<SessionStreamEventData>((data) =>
        handleStreamMessageRef.current(data),
      );
  }
  const dispatchStreamMessage = useCallback((data: SessionStreamEventData) => {
    streamDispatchCoalescerRef.current?.dispatch(data);
  }, []);
  // SessionPage is the only caller and mounts one instance per session id, so
  // unmount is the session boundary; queued events never outlive the session.
  useEffect(() => {
    const coalescer = streamDispatchCoalescerRef.current;
    return () => coalescer?.dispose();
  }, []);

  // Only connect to session stream when we own the session
  // External sessions are tracked via the activity stream instead
  const {
    connected,
    reconnect: reconnectStream,
    resubscribing: sessionStreamResubscribing,
  } = useSessionStream(
    !backgroundEffectsPaused && status.owner === "self" ? sessionId : null,
    { onMessage: dispatchStreamMessage, onError: handleStreamError },
  );

  const sessionUpdatesConnected =
    status.owner === "self"
      ? connected
      : status.owner === "external"
        ? sessionWatchConnected
        : false;
  const sessionUpdatesResubscribing =
    status.owner === "self"
      ? sessionStreamResubscribing
      : status.owner === "external"
        ? sessionWatchResubscribing
        : false;

  // Restore the user's last per-session model pick when reopening a session
  // that no self-owned process is running, mirroring the permission-mode restore
  // above. A live process's model stays authoritative (its config arrives via the
  // stream), so we only overlay the stored pick when idle, and only once per
  // loaded session id so later metadata updates and the stream can still move it.
  const restoredModelSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!session) return;
    if (restoredModelSessionRef.current === sessionId) return;
    restoredModelSessionRef.current = sessionId;
    if (status.owner === "self") return;
    const stored = sessionModelPick.load(sessionId);
    if (stored && stored !== session.model) {
      updateSession((prev) => (prev ? { ...prev, model: stored } : prev));
    }
  }, [session, sessionId, status.owner, updateSession]);

  // Allow external model update (e.g., after /model command switches mid-session).
  // Persist the pick per session so reopening an idle session restores it
  // instead of falling back to the JSONL-derived model — the model change only
  // reaches the server at the next turn, so an abandoned pick would otherwise be
  // lost (mirrors the per-session permission-mode persistence above).
  const setSessionModel = useCallback(
    (model: string) => {
      sessionModelPick.save(sessionId, model);
      updateSession((prev) => (prev ? { ...prev, model } : prev));
    },
    [sessionId, updateSession],
  );

  return {
    session,
    updateSession,
    setSessionModel,
    /** Replace the loaded window with the server's projection of the tail. */
    refreshTranscriptTail,
    messageHydration, // Fetches bodies that trimmed loading left out
    refreshSessionMetadata: fetchSessionMetadata,
    messages,
    toolUseToAgent, // Launch call to child id, where no summary names the call
    markdownAugments, // Pre-rendered markdown HTML from REST response (keyed by blockId)
    status,
    processState,
    sessionLiveness,
    isCompacting, // True when context is being compressed
    pendingInputRequest,
    setIsCompacting,
    actualSessionId, // Real session ID from server (may differ from URL during temp→real transition)
    permissionMode: localMode, // UI-selected mode (sent with next message)
    permissionModeOverride:
      permissionModeOverride?.sessionId === sessionId
        ? permissionModeOverride.mode
        : undefined,
    modeVersion,
    loading,
    sessionLoadProgress,
    error,
    connected,
    sessionWatchConnected,
    sessionUpdatesConnected,
    sessionUpdatesResubscribing,
    lastStreamActivityAt, // Last stream message timestamp for engagement tracking
    setStatus: setObservedStatus,
    setProcessState: setObservedProcessState,
    setPendingInputRequest: setObservedPendingInputRequest,
    setPermissionMode,
    pendingMessages, // Messages waiting for server confirmation
    addPendingMessage, // Add to pending queue, returns tempId
    removePendingMessage, // Remove from pending by tempId
    isMessageDelivered, // Live delivery evidence, including after a late request failure
    updatePendingMessage, // Update pending message fields (e.g. status)
    deferredMessages, // Server-authoritative queued-message mirror
    setDeferredMessages, // Replace the mirror from a server queue/cancel response
    removeUnconfirmedSelfSend, // Remove a cancelled optimistic steering echo
    slashCommands, // Available slash commands from init message
    sessionTools, // Available tools from init message
    mcpServers, // Available MCP servers from init message
    promptSuggestion, // Predicted next user prompt from prompt_suggestion SDK message
    dismissPromptSuggestion: () => setPromptSuggestion(null),
    pagination, // Compact-boundary pagination metadata
    activeWindowTrimRevision, // Ephemeral accepted auto-trim render signal
    loadingOlder, // Whether older messages are being loaded
    olderLoadContinuationRequired, // Safety pause before the preceding user turn
    loadOlderMessages, // Load through older chunks to a user-turn boundary
    readOlderSearchPage, // Search-only bounded history read; does not grow the active window
    initialScrollSnapshot, // Retained same-tab route scroll anchor
    updateRouteScrollSnapshot, // Update retained same-tab route scroll anchor
    updateActiveWindowFollowingBottom, // Immediate active-window follow intent
    restoredFromSnapshot, // Initial render came from retained same-tab data
    reconnectStream, // Force session stream reconnection (e.g., after process restart)
    fetchNewMessages, // Fetch durable YA/provider rows added since the visible tail
  };
}
