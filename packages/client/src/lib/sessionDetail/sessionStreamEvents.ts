import {
  normalizeRecapAfterSeconds,
  type ProviderName,
  type ProviderRuntimeStatus,
  type RecapMode,
  type SessionLivenessSnapshot,
  type SessionQueuedYaCommand,
} from "@yep-anywhere/shared";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { getStreamingEnabled } from "../../hooks/useStreamingEnabled";
import type { StreamingMarkdownCallbacks } from "../../hooks/useStreamingContent";
import type { IncrementalFetchTrigger } from "../../hooks/useSessionMessages";
import type { InputRequest, PermissionMode, SessionStatus } from "../../types";
import {
  isBrowserDebugPerformanceRecording,
  recordBrowserDebugPerformanceMetric,
} from "../browserDebugPerformance";
import { logSessionUiTrace } from "../diagnostics/uiTrace";
import { type ProcessState, parseProcessState } from "./processState";
import {
  applySessionStreamMessage,
  type SessionStreamEventData,
  type SessionStreamMessageContext,
} from "./sessionStreamMessage";
import { hasUnreconciledHeartbeatProgress } from "./streamLiveness";
import type { DeferredMessage } from "./userTurnEcho";

export interface SessionConfigurationFailure {
  setting: "effort";
  requestedValue?: string;
  message: string;
}

/** What the session stream reads and changes. */
export interface SessionStreamContext extends SessionStreamMessageContext {
  hasHandledConnectedEventRef: RefObject<boolean>;
  reconciledTranscriptRef: RefObject<{
    sessionId: string;
    updatedAt: string | undefined;
  }>;
  recapModeRef: RefObject<RecapMode | undefined>;
  streamingMarkdownCallbacks: StreamingMarkdownCallbacks | undefined;
  onConfigurationError:
    | ((failure: SessionConfigurationFailure) => void)
    | undefined;
  applyFinalMarkdownAugment: (messageId: string, html: string) => void;
  applyServerModeUpdate: (mode: PermissionMode, version: number) => void;
  fetchNewMessages: () => Promise<void>;
  /** Fetches now, or once more after the current throttle window. */
  throttledFetch: (trigger?: IncrementalFetchTrigger) => void;
  flushPendingStreamMessage: () => void;
  noteLifecycleObservation: () => void;
  reportProviderRuntimeStatus: (
    targetSessionId: string,
    providerRuntimeStatus: ProviderRuntimeStatus | undefined,
  ) => void;
  setActualSessionId: Dispatch<SetStateAction<string>>;
  /** Replaces the queue mirror, less the rows already seen delivered. */
  setDeferredMessages: (messages: DeferredMessage[]) => void;
  setPendingInputRequest: Dispatch<SetStateAction<InputRequest | null>>;
  setProcessState: Dispatch<SetStateAction<ProcessState>>;
  setSessionLiveness: Dispatch<SetStateAction<SessionLivenessSnapshot | null>>;
  setStatus: Dispatch<SetStateAction<SessionStatus>>;
}

function getKnownStreamPayloadChars(data: Record<string, unknown>): number {
  if (typeof data.html === "string") return data.html.length;
  if (typeof data.suggestion === "string") return data.suggestion.length;
  const event = data.event;
  if (!event || typeof event !== "object") return 0;
  const delta = (event as Record<string, unknown>).delta;
  if (!delta || typeof delta !== "object") return 0;
  const deltaRecord = delta as Record<string, unknown>;
  if (typeof deltaRecord.text === "string") return deltaRecord.text.length;
  if (typeof deltaRecord.thinking === "string") {
    return deltaRecord.thinking.length;
  }
  return 0;
}

function applyConfigurationError(
  data: SessionStreamEventData,
  { onConfigurationError }: SessionStreamContext,
): void {
  const setting = data.setting;
  const message = data.message;
  if (setting === "effort" && typeof message === "string") {
    onConfigurationError?.({
      setting,
      requestedValue:
        typeof data.requestedValue === "string"
          ? data.requestedValue
          : undefined,
      message,
    });
  }
}

function applyStatusEvent(
  data: SessionStreamEventData,
  {
    flushPendingStreamMessage,
    noteLifecycleObservation,
    reportProviderRuntimeStatus,
    sessionId,
    setActualSessionId,
    setPendingInputRequest,
    setProcessState,
    setSessionLiveness,
  }: SessionStreamContext,
): void {
  const statusData = data as {
    eventType: string;
    sessionId?: string;
    state: string;
    request?: InputRequest;
    liveness?: SessionLivenessSnapshot;
    providerRuntimeStatus?: ProviderRuntimeStatus;
  };
  reportProviderRuntimeStatus(
    statusData.sessionId ?? statusData.request?.sessionId ?? sessionId,
    statusData.providerRuntimeStatus,
  );
  if (statusData.liveness) {
    setSessionLiveness(statusData.liveness);
  }
  // Track process state (in-turn, idle, waiting-input)
  if (
    statusData.state === "idle" ||
    statusData.state === "in-turn" ||
    statusData.state === "waiting-input"
  ) {
    noteLifecycleObservation();
    if (statusData.state !== "in-turn") {
      flushPendingStreamMessage();
    }
    logSessionUiTrace("stream-status", {
      sessionId,
      state: statusData.state,
      hasRequest: !!statusData.request,
    });
    setProcessState(statusData.state as ProcessState);
  }
  // Capture pending input request when waiting for user input
  if (statusData.state === "waiting-input" && statusData.request) {
    setPendingInputRequest(statusData.request);
    // Also update actualSessionId from request in case it differs from URL
    // This handles the temp→real ID transition when state-change arrives
    // after the connected event (which may have had the temp ID)
    if (
      statusData.request.sessionId &&
      statusData.request.sessionId !== sessionId
    ) {
      setActualSessionId(statusData.request.sessionId);
    }
  } else {
    // Clear pending request when state changes away from waiting-input
    setPendingInputRequest(null);
  }
}

function applyHeartbeat(
  data: SessionStreamEventData,
  {
    noteLifecycleObservation,
    reconciledTranscriptRef,
    setPendingInputRequest,
    setProcessState,
    setSessionLiveness,
    throttledFetch,
  }: SessionStreamContext,
): void {
  const heartbeatData = data as {
    eventType: string;
    liveness?: SessionLivenessSnapshot;
  };
  if (heartbeatData.liveness) {
    setSessionLiveness(heartbeatData.liveness);
    if (
      hasUnreconciledHeartbeatProgress(
        heartbeatData.liveness,
        reconciledTranscriptRef.current.updatedAt,
      )
    ) {
      throttledFetch({
        route: "session-heartbeat-progress",
        lastProviderMessageAt: heartbeatData.liveness.lastProviderMessageAt,
        reconciledTranscriptUpdatedAt:
          reconciledTranscriptRef.current.updatedAt,
      });
    }
    const heartbeatProcessState = parseProcessState(
      heartbeatData.liveness.state,
    );
    if (heartbeatProcessState) {
      noteLifecycleObservation();
      setProcessState(heartbeatProcessState);
      if (heartbeatProcessState !== "waiting-input") {
        setPendingInputRequest(null);
      }
    }
  }
}

function applyDeferredQueue(
  data: SessionStreamEventData,
  {
    sessionId,
    sessionProvider,
    deliveredDeferredTempIdsRef,
    setDeferredMessages,
    throttledFetch,
  }: SessionStreamContext,
): void {
  const deferredData = data as {
    eventType: string;
    messages: DeferredMessage[];
    reason?: "queued" | "cancelled" | "edited" | "promoted";
    tempId?: string;
    yaCommand?: SessionQueuedYaCommand;
  };
  logSessionUiTrace("stream-deferred-queue", {
    sessionId,
    reason: deferredData.reason ?? null,
    tempId: deferredData.tempId ?? null,
    yaCommand: deferredData.yaCommand ?? null,
    count: deferredData.messages?.length ?? 0,
  });
  // A message handed over earlier can be queued again, so show it again.
  if (deferredData.reason === "queued" && deferredData.tempId)
    deliveredDeferredTempIdsRef.current.delete(deferredData.tempId);
  // Mirror the server's authoritative queue wholesale.
  setDeferredMessages(deferredData.messages ?? []);
  const needsDeferredPromotionCatchUp =
    deferredData.reason === "promoted" &&
    (deferredData.yaCommand === "done" ||
      ((deferredData.messages?.length ?? 0) === 0 &&
        sessionProvider !== "codex" &&
        sessionProvider !== "codex-oss"));
  if (needsDeferredPromotionCatchUp) {
    throttledFetch();
    // A second call asks the existing throttle for a trailing catch-up in
    // case the provider user echo lands just after the promotion event.
    throttledFetch();
  }
}

function applyComplete(
  data: SessionStreamEventData,
  {
    flushPendingStreamMessage,
    noteLifecycleObservation,
    reportProviderRuntimeStatus,
    sessionId,
    setPendingInputRequest,
    setProcessState,
    setSessionLiveness,
    setStatus,
    throttledFetch,
  }: SessionStreamContext,
): void {
  const completeData = data as {
    eventType: string;
    sessionId?: string;
    providerRuntimeStatus?: ProviderRuntimeStatus;
    ownership?: SessionStatus;
  };
  noteLifecycleObservation();
  logSessionUiTrace("stream-complete", { sessionId });
  reportProviderRuntimeStatus(
    completeData.sessionId ?? sessionId,
    completeData.providerRuntimeStatus,
  );
  flushPendingStreamMessage();
  setProcessState("idle");
  setStatus(completeData.ownership ?? { owner: "none" });
  setSessionLiveness(null);
  setPendingInputRequest(null);
  throttledFetch();
}

interface ConnectedEventData {
  eventType: string;
  sessionId?: string;
  state?: string;
  permissionMode?: PermissionMode;
  appliedPermissionMode?: PermissionMode;
  modeVersion?: number;
  request?: InputRequest;
  provider?: ProviderName;
  model?: string;
  recapAfterSeconds?: number;
  recapMode?: RecapMode;
  deferredMessages?: DeferredMessage[];
  liveness?: SessionLivenessSnapshot;
  providerRuntimeStatus?: ProviderRuntimeStatus;
}

function applyConnectedIdentity(
  connectedData: ConnectedEventData,
  {
    reportProviderRuntimeStatus,
    sessionId,
    setActualSessionId,
    setStatus,
  }: SessionStreamContext,
): void {
  // Update actual session ID if server reports a different one
  // This handles the temp→real ID transition when createSession returns
  // before the SDK sends the real session ID
  // Check both the connected event's sessionId and the request's sessionId
  const serverSessionId =
    connectedData.sessionId ?? connectedData.request?.sessionId;
  reportProviderRuntimeStatus(
    serverSessionId ?? sessionId,
    connectedData.providerRuntimeStatus,
  );
  logSessionUiTrace("stream-connected", {
    sessionId,
    serverSessionId: serverSessionId ?? null,
    state: connectedData.state ?? null,
    permissionMode: connectedData.permissionMode ?? null,
    appliedPermissionMode: connectedData.appliedPermissionMode ?? null,
    modeVersion: connectedData.modeVersion ?? null,
    provider: connectedData.provider ?? null,
    model: connectedData.model ?? null,
    recapAfterSeconds: connectedData.recapAfterSeconds ?? null,
    deferredCount: connectedData.deferredMessages?.length ?? 0,
  });
  if (connectedData.recapAfterSeconds !== undefined) {
    setStatus((prev) =>
      prev.owner === "self"
        ? {
            ...prev,
            recapAfterSeconds: normalizeRecapAfterSeconds(
              connectedData.recapAfterSeconds,
            ),
          }
        : prev,
    );
  }
  if (serverSessionId && serverSessionId !== sessionId) {
    setActualSessionId(serverSessionId);
  }
}

function applyConnectedProcessState(
  connectedData: ConnectedEventData,
  {
    noteLifecycleObservation,
    setPendingInputRequest,
    setProcessState,
  }: SessionStreamContext,
): void {
  // Sync process state so watching tabs see "processing" indicator
  if (
    connectedData.state === "idle" ||
    connectedData.state === "in-turn" ||
    connectedData.state === "waiting-input"
  ) {
    noteLifecycleObservation();
    setProcessState(connectedData.state as ProcessState);
  }
  // Restore pending input request if state is waiting-input, clear if not
  // (handles reconnection after another tab already approved/denied)
  if (connectedData.state === "waiting-input" && connectedData.request) {
    setPendingInputRequest(connectedData.request);
  } else {
    setPendingInputRequest(null);
  }
}

function applyConnectedSettings(
  connectedData: ConnectedEventData,
  { applyServerModeUpdate, setStatus, updateSession }: SessionStreamContext,
): void {
  if (connectedData.permissionMode && connectedData.modeVersion !== undefined) {
    applyServerModeUpdate(
      connectedData.permissionMode,
      connectedData.modeVersion,
    );
  }
  if (connectedData.appliedPermissionMode) {
    setStatus((prev) =>
      prev.owner === "self"
        ? {
            ...prev,
            appliedPermissionMode: connectedData.appliedPermissionMode,
          }
        : prev,
    );
  }

  // Update session with provider/model from connected event (belt-and-suspenders)
  // This ensures the ProviderBadge shows even if the initial session load returned
  // incomplete data (e.g., JSONL not yet written for new sessions)
  const sseProvider = connectedData.provider;
  const sseModel = connectedData.model;
  if (sseProvider) {
    updateSession((prev) => {
      if (!prev) return prev;
      // Always update model if the connected event has a resolved model
      // (provider won't change, but model resolves from undefined/"Default" to actual name)
      return {
        ...prev,
        provider: prev.provider || sseProvider,
        ...(sseModel && { model: sseModel }),
      };
    });
  }
}

/** Syncs everything a new subscription reports about the session. */
function applyConnected(
  data: SessionStreamEventData,
  context: SessionStreamContext,
): void {
  const {
    fetchNewMessages,
    hasHandledConnectedEventRef,
    recapModeRef,
    sessionProvider,
    setDeferredMessages,
    setSessionLiveness,
  } = context;
  const connectedData = data as SessionStreamEventData & ConnectedEventData;
  setSessionLiveness(connectedData.liveness ?? null);
  if (connectedData.recapMode) {
    recapModeRef.current = connectedData.recapMode;
  }

  applyConnectedIdentity(connectedData, context);
  applyConnectedProcessState(connectedData, context);
  applyConnectedSettings(connectedData, context);

  // Mirror the server's authoritative queue from the connected event.
  // This is why a refresh, a new tab, or another device all converge on
  // the same queue: the server reports it and the client renders it.
  setDeferredMessages(connectedData.deferredMessages ?? []);

  // Fetch messages from JSONL since last known message.
  // For Codex providers, skip the very first connected-event fetch because
  // it can duplicate fresh stream messages (ID mismatch between stream and
  // early JSONL normalization). Reconnects still fetch as normal.
  const connectedProvider = connectedData.provider ?? sessionProvider;
  const isCodexProvider =
    connectedProvider === "codex" || connectedProvider === "codex-oss";
  const isFirstConnectedEvent = !hasHandledConnectedEventRef.current;
  hasHandledConnectedEventRef.current = true;

  if (!(isFirstConnectedEvent && isCodexProvider)) {
    void fetchNewMessages();
  }
}

function applyModeChange(
  data: SessionStreamEventData,
  { applyServerModeUpdate }: SessionStreamContext,
): void {
  // Handle mode change from another tab/client
  const modeData = data as {
    eventType: string;
    permissionMode?: PermissionMode;
    modeVersion?: number;
  };
  if (modeData.permissionMode && modeData.modeVersion !== undefined) {
    applyServerModeUpdate(modeData.permissionMode, modeData.modeVersion);
  }
}

function applyModeApplied(
  data: SessionStreamEventData,
  { setStatus }: SessionStreamContext,
): void {
  const modeData = data as {
    eventType: string;
    appliedPermissionMode?: PermissionMode;
  };
  if (modeData.appliedPermissionMode) {
    setStatus((prev) =>
      prev.owner === "self"
        ? {
            ...prev,
            appliedPermissionMode: modeData.appliedPermissionMode,
          }
        : prev,
    );
  }
}

function applyMarkdownAugment(
  data: SessionStreamEventData,
  {
    applyFinalMarkdownAugment,
    streamingMarkdownCallbacks,
  }: SessionStreamContext,
): void {
  // Handle markdown augment events (server-rendered)
  const augmentData = data as {
    eventType: string;
    blockIndex?: number;
    html: string;
    type?: string;
    messageId?: string;
  };

  // Two types of markdown-augment events:
  // 1. Final message augment: has messageId (uuid), no blockIndex
  //    → Store in markdownAugments for completed message rendering
  // 2. Streaming block augment: has blockIndex and type
  //    → Dispatch to streaming context for live rendering
  if (
    augmentData.messageId &&
    augmentData.blockIndex === undefined &&
    augmentData.html
  ) {
    applyFinalMarkdownAugment(augmentData.messageId, augmentData.html);
  } else if (augmentData.blockIndex !== undefined && getStreamingEnabled()) {
    // Streaming block augment - dispatch to context
    streamingMarkdownCallbacks?.onAugment?.({
      blockIndex: augmentData.blockIndex,
      html: augmentData.html,
      type: augmentData.type ?? "text",
      messageId: augmentData.messageId,
    });
  }
}

function applyPendingMarkdown(
  data: SessionStreamEventData,
  { streamingMarkdownCallbacks }: SessionStreamContext,
): void {
  // Handle streaming markdown pending text events
  const pendingData = data as {
    eventType: string;
    html: string;
  };
  if (getStreamingEnabled()) {
    streamingMarkdownCallbacks?.onPending?.({
      html: pendingData.html,
    });
  }
}

function applySessionIdChange(
  data: SessionStreamEventData,
  {
    sessionId,
    setActualSessionId,
    setPendingInputRequest,
  }: SessionStreamContext,
): void {
  // Handle session ID change (temp ID → real SDK ID)
  // This event means the URL should be updated to use the new session ID
  const changeData = data as {
    eventType: string;
    oldSessionId: string;
    newSessionId: string;
  };
  if (changeData.newSessionId && changeData.newSessionId !== sessionId) {
    setActualSessionId(changeData.newSessionId);
    // Also update pendingInputRequest.sessionId if it matches the old ID
    // This prevents approval panel from hiding due to ID mismatch after
    // the temp→real transition
    setPendingInputRequest((prev) => {
      if (prev && prev.sessionId === changeData.oldSessionId) {
        return { ...prev, sessionId: changeData.newSessionId };
      }
      return prev;
    });
  }
}

/** Applies one event of an owned session's live stream. */
export function applySessionStreamEvent(
  data: SessionStreamEventData,
  context: SessionStreamContext,
): void {
  if (isBrowserDebugPerformanceRecording()) {
    recordBrowserDebugPerformanceMetric("session-stream.event", {
      category: data.eventType,
      chars: getKnownStreamPayloadChars(data),
    });
  }
  logSessionUiTrace("session-stream-dispatch", {
    sessionId: context.sessionId,
    eventType: data.eventType,
    sdkType: typeof data.type === "string" ? data.type : undefined,
    subtype: typeof data.subtype === "string" ? data.subtype : undefined,
    state: typeof data.state === "string" ? data.state : undefined,
    tempId: typeof data.tempId === "string" ? data.tempId : undefined,
  });
  switch (data.eventType) {
    case "message":
      applySessionStreamMessage(data, context);
      return;
    case "configuration-error":
      applyConfigurationError(data, context);
      return;
    case "status":
      applyStatusEvent(data, context);
      return;
    case "heartbeat":
      applyHeartbeat(data, context);
      return;
    case "deferred-queue":
      applyDeferredQueue(data, context);
      return;
    case "complete":
      applyComplete(data, context);
      return;
    case "connected":
      applyConnected(data, context);
      return;
    case "mode-change":
      applyModeChange(data, context);
      return;
    case "mode-applied":
      applyModeApplied(data, context);
      return;
    case "markdown-augment":
      applyMarkdownAugment(data, context);
      return;
    case "pending":
      applyPendingMarkdown(data, context);
      return;
    case "session-id-changed":
      applySessionIdChange(data, context);
      return;
  }
}
