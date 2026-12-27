import {
  SERVER_CAPABILITIES,
  type SlashCommandGoalDetails,
  serverHasCapability,
  type ThinkingOption,
  type UploadedFile,
} from "@yep-anywhere/shared";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { api } from "../api/client";
import type { useComposerBeacon } from "../hooks/useComposerBeacon";
import { getShowThinkingSetting } from "../hooks/useModelSettings";
import type { useSession } from "../hooks/useSession";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";
import type { LastComposerSubmission } from "./composerRecall";
import { logSessionUiTrace } from "./diagnostics/uiTrace";
import {
  getEstimatedServerOffsetMs,
  getServerClockTimestamp,
  measureServerLatencyMs,
  recordServerClockSample,
} from "./serverClock";
import {
  type ComposerAttachment,
  revokeAttachmentPreviewUrls,
} from "./sessionComposerAttachments";
import {
  createSessionComposerProjectQueue,
  type SessionComposerProjectQueueDeps,
} from "./sessionComposerProjectQueue";
import {
  buildResumeOptions,
  type ComposerSubmissionFallback,
  finalFailureNotice,
  firstSendFailureStep,
  planQueue,
  planSend,
  resolveComposerSubmission,
  shouldRetryWithResume,
} from "./sessionComposerSendDecisions";
import {
  ComposerAttachmentUploadError,
  type PreparedComposerSubmission,
} from "./sessionComposerSubmission";
import { recordSessionInteraction } from "./sessionInteractionOrder";
import { createSessionNavigationState } from "./sessionNavigationState";

type SessionState = ReturnType<typeof useSession>;

interface SessionCorrectionDraft {
  messageId: string;
  originalText: string;
  recalled?: boolean;
}

/**
 * The session page values the send paths read, over those its Project Queue
 * path reads. The page passes this render's values; refs are read through
 * `.current` when a path runs.
 */
export interface SessionComposerSendDeps
  extends SessionComposerProjectQueueDeps {
  syntheticDoneEnabled: boolean;
  status: SessionState["status"];
  processState: SessionState["processState"];
  isCompacting: SessionState["isCompacting"];
  setIsCompacting: SessionState["setIsCompacting"];
  setStatus: SessionState["setStatus"];
  setProcessState: SessionState["setProcessState"];
  addPendingMessage: SessionState["addPendingMessage"];
  removePendingMessage: SessionState["removePendingMessage"];
  isMessageDelivered: SessionState["isMessageDelivered"];
  updatePendingMessage: SessionState["updatePendingMessage"];
  setDeferredMessages: SessionState["setDeferredMessages"];
  reconnectStream: SessionState["reconnectStream"];
  goalDetails: SlashCommandGoalDetails | undefined;
  setScrollTrigger: Dispatch<SetStateAction<number>>;
  lastComposerSubmissionRef: RefObject<LastComposerSubmission | null>;
  routedSession: boolean;
  supportsBtwAsides: boolean;
  beginBeaconSubmission: ReturnType<typeof useComposerBeacon>;
  correctionDraft: SessionCorrectionDraft | null;
  setCorrectionDraft: Dispatch<SetStateAction<SessionCorrectionDraft | null>>;
  attachments: ComposerAttachment[];
  rememberSentSubmission: (text: string, id: string) => void;
  supportsManualCompact: boolean;
  supportsTurnEffort: boolean;
  setShowHandoffModal: Dispatch<SetStateAction<boolean>>;
  handleSyntheticSessionBoundary: (
    command: "done" | "archive" | "terminate",
  ) => Promise<void>;
  // Declared later in the page, so it passes wrappers that call this render's
  // callbacks when a send runs.
  handleCustomCommand: (command: string, argument?: string) => boolean;
  handleFileViewCommand: (argument: string) => Promise<void>;
  handleLocalTitleCommand: (title: string | null) => Promise<void>;
}

/** One send or queue attempt: what its requests carry, and when it began. */
interface ComposerAttempt {
  taskView?: ReturnType<SessionComposerSendDeps["captureCreationView"]>;
  /** The composer text as typed, for recall. */
  text: string;
  tempId: string;
  prepared: PreparedComposerSubmission;
  metadata: MessageSubmissionMetadata | undefined;
  thinking: ThinkingOption | undefined;
  showThinking: ReturnType<typeof getShowThinkingSetting>;
  actionAtMs: number;
  clientTimestamp: number;
  clientTimestampIso: string;
  /** Follows collection, so a failure restores what was collected so far. */
  attachments: ComposerAttachment[];
  uploadedAttachments: UploadedFile[];
}

interface SendAttempt extends ComposerAttempt {
  preserveComposer: boolean;
  localControl: boolean;
  completeBeacon: ReturnType<ReturnType<typeof useComposerBeacon>> | undefined;
}

interface QueueAttempt extends ComposerAttempt {
  completeBeacon: ReturnType<ReturnType<typeof useComposerBeacon>>;
}

interface SendOptions {
  preserveComposer?: boolean;
  preserveScroll?: boolean;
  localControl?: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Samples the server clock and gives a request's trace timing fields. */
function traceRequestTiming(
  { actionAtMs, clientTimestamp }: ComposerAttempt,
  requestSentAtMs: number,
  serverTimestamp: number,
) {
  const responseReceivedAtMs = Date.now();
  const timing = recordServerClockSample({
    clientRequestStartMs: requestSentAtMs,
    clientResponseEndMs: responseReceivedAtMs,
    serverTimestamp,
  });
  return {
    clientTimestamp,
    serverTimestamp,
    uploadWaitMs: requestSentAtMs - actionAtMs,
    requestRttMs: timing?.roundTripMs ?? null,
    estimatedServerOffsetMs: timing?.serverOffsetMs ?? null,
    clientToServerLatencyMs: measureServerLatencyMs(
      clientTimestamp,
      serverTimestamp,
    ),
  };
}

/**
 * The session page's send paths: prepare, send, deferred queue and Project
 * Queue. Plain functions, rebuilt on every render from that render's values.
 */
export function createSessionComposerSend(deps: SessionComposerSendDeps) {
  const {
    projectId,
    sessionId,
    t,
    showToast,
    basePath,
    sourceRuntime,
    versionInfo,
    syntheticDoneEnabled,
    navigate,
    session,
    status,
    processState,
    isCompacting,
    setIsCompacting,
    actualSessionId,
    setStatus,
    setProcessState,
    addPendingMessage,
    removePendingMessage,
    isMessageDelivered,
    updatePendingMessage,
    setDeferredMessages,
    reconnectStream,
    permissionMode,
    goalDetails,
    effectiveProvider,
    setScrollTrigger,
    draftControlsRef,
    lastComposerSubmissionRef,
    routedSession,
    supportsBtwAsides,
    beginBeaconSubmission,
    correctionDraft,
    setCorrectionDraft,
    attachments,
    attachmentsRef,
    pendingUploadsRef,
    rememberSentSubmission,
    setComposerAttachments,
    materializeComposerAttachments,
    supportsManualCompact,
    supportsTurnEffort,
    supportsRewind,
    supportsFileViewCommand,
    getImplicitComposerThinking,
    getResumeSettings,
    setShowHandoffModal,
    collectComposerAttachmentsForSubmission,
    handleSyntheticSessionBoundary,
    clearQuoteAnchors,
    handleCustomCommand,
    handleFileViewCommand,
    handleLocalTitleCommand,
  } = deps;

  const prepareComposerSubmission = (
    text: string,
    queueIntent = false,
  ): PreparedComposerSubmission | null => {
    const decision = resolveComposerSubmission(text, queueIntent, {
      correctionOriginalText: correctionDraft?.originalText ?? null,
      rewindSupported: supportsRewind,
      taskBoundarySupported: serverHasCapability(
        versionInfo,
        SERVER_CAPABILITIES.taskBoundary,
      ),
      manualCompactSupported: supportsManualCompact,
      queuedCompactionSupported: serverHasCapability(
        versionInfo,
        SERVER_CAPABILITIES.queuedSessionCompaction,
      ),
      syntheticDoneEnabled,
      fileViewCommandSupported: supportsFileViewCommand,
      btwAsidesSupported: supportsBtwAsides,
      turnEffortSupported: supportsTurnEffort,
      attachmentCount: attachmentsRef.current.length,
      pendingUploadCount: pendingUploadsRef.current.size,
      t,
    });
    const applyOutcome = (
      outcome: ComposerSubmissionFallback,
    ): PreparedComposerSubmission | null => {
      if (outcome.kind === "refuse") {
        draftControlsRef.current?.setDraft(outcome.restoreText);
        showToast(outcome.message, outcome.severity);
        return null;
      }
      return outcome.kind === "submit" ? outcome.prepared : null;
    };
    if (decision.kind === "local") {
      if (decision.endCorrectionFirst) setCorrectionDraft(null);
      const operation = decision.operation;
      if (operation.kind === "session-boundary") {
        void handleSyntheticSessionBoundary(operation.command);
      } else if (operation.kind === "title") {
        void handleLocalTitleCommand(operation.title);
      } else {
        void handleFileViewCommand(operation.argument);
      }
      return null;
    }
    if (decision.kind === "custom") {
      if (handleCustomCommand(decision.command, decision.argument)) {
        if (decision.endCorrectionIfHandled) setCorrectionDraft(null);
        return null;
      }
      return applyOutcome(decision.fallback);
    }
    return applyOutcome(decision);
  };

  const beginAttempt = (
    text: string,
    prepared: PreparedComposerSubmission,
    metadata: MessageSubmissionMetadata | undefined,
  ) => {
    const thinking = prepared.thinking ?? getImplicitComposerThinking();
    // Display preference for thinking rows; sent for compatibility while the
    // server requests provider summaries independently.
    const showThinking = getShowThinkingSetting();
    const actionAtMs = Date.now();
    const clientTimestamp = getServerClockTimestamp(actionAtMs);
    recordSessionInteraction(
      sourceRuntime.sourceKey,
      actualSessionId,
      actionAtMs,
    );
    return {
      text,
      prepared,
      taskView: prepared.taskBoundary ? deps.captureCreationView() : undefined,
      metadata,
      thinking,
      showThinking,
      actionAtMs,
      clientTimestamp,
      clientTimestampIso: new Date(clientTimestamp).toISOString(),
    };
  };

  const requestResume = (attempt: ComposerAttempt) => {
    const { prepared, uploadedAttachments } = attempt;
    // Saved settings stay server-owned; only deliberate edits override them.
    // Use effectiveProvider to ensure correct provider even if session data hasn't loaded
    // effectiveProvider = session?.provider ?? initialProvider (from navigation state)
    return api.resumeSession(
      projectId,
      sessionId,
      prepared.outgoingText,
      buildResumeOptions(getResumeSettings(prepared.thinking), {
        showThinking: attempt.showThinking,
        provider: effectiveProvider,
        executor: session?.executor,
      }),
      uploadedAttachments.length > 0 ? uploadedAttachments : undefined,
      attempt.tempId,
      attempt.clientTimestamp,
      attempt.metadata,
    );
  };

  const requestMessage = (attempt: ComposerAttempt, deferred?: true) => {
    const { uploadedAttachments } = attempt;
    // Queue to existing process with current permission mode and thinking setting
    return api.queueMessage(
      sessionId,
      attempt.prepared.outgoingText,
      permissionMode,
      uploadedAttachments.length > 0 ? uploadedAttachments : undefined,
      attempt.tempId,
      attempt.thinking,
      deferred,
      attempt.clientTimestamp,
      attempt.metadata,
      undefined, // serviceTier
      attempt.showThinking,
    );
  };

  /** Points the page at the resumed process, which connects its stream. */
  const adoptResumedProcess = (
    result: Awaited<ReturnType<typeof api.resumeSession>>,
  ) => {
    if ("queued" in result) {
      if (result.processId)
        setStatus({ owner: "self", processId: result.processId });
      return;
    }
    setStatus({
      owner: "self",
      processId: result.processId,
      permissionMode: result.permissionMode,
      appliedPermissionMode: result.appliedPermissionMode,
      modeVersion: result.modeVersion,
      recapAfterSeconds: result.recapAfterSeconds,
    });
  };

  const settleResumedSend = (
    event:
      | "composer-send-resume-success"
      | "composer-send-retry-resume-success",
    attempt: SendAttempt,
    requestSentAtMs: number,
    result: Awaited<ReturnType<typeof api.resumeSession>>,
  ) => {
    logSessionUiTrace(event, {
      sessionId,
      tempId: attempt.tempId,
      processId: result.processId,
      ...traceRequestTiming(attempt, requestSentAtMs, result.serverTimestamp),
    });
    adoptResumedProcess(result);
  };

  const settleRunningSend = (
    attempt: ComposerAttempt,
    requestSentAtMs: number,
    result: Awaited<ReturnType<typeof api.queueMessage>>,
  ) => {
    logSessionUiTrace("composer-send-queue-success", {
      sessionId,
      tempId: attempt.tempId,
      restarted: !!result.restarted,
      processId: result.processId ?? null,
      ...traceRequestTiming(attempt, requestSentAtMs, result.serverTimestamp),
    });
    if (result.compactQueued) {
      setIsCompacting(true);
    }
    // A rewind can replace the running process while keeping the session.
    const restartedProcessId =
      result.restarted ||
      (attempt.prepared.taskBoundary &&
        status.owner === "self" &&
        status.processId !== result.processId)
        ? result.processId
        : null;
    if (restartedProcessId) {
      setStatus((prev) =>
        prev.owner === "self"
          ? { ...prev, processId: restartedProcessId }
          : { owner: "self", processId: restartedProcessId },
      );
      reconnectStream();
    }
    // A send the server deferred (behind a queued compaction) shows in
    // the queue, as a queued message does.
    if (result.deferredMessages) {
      setDeferredMessages(result.deferredMessages);
    }
  };

  /** The last word on a failed attempt, once nothing is left to try. */
  const showFinalFailure = (finalError: unknown, path: "send" | "queue") => {
    // A routed session cannot hand off yet, so offer no handoff modal.
    const notice = finalFailureNotice({
      finalError,
      provider: effectiveProvider,
      routedSession,
      worktreePath: session?.worktreePath,
      versionInfo,
      path,
      t,
    });
    if (notice.openHandoffDialog) setShowHandoffModal(true);
    showToast(
      notice.message,
      "error",
      notice.offerMainProject && {
        label: t("sessionContinueInMainProject"),
        onClick: () => setShowHandoffModal(true),
      },
    );
  };

  /** Shows the message as sending and puts the session in its turn. */
  const beginSend = (
    base: ReturnType<typeof beginAttempt>,
    localControl: boolean,
    options: SendOptions,
  ): SendAttempt => {
    const { clientTimestamp, clientTimestampIso, prepared } = base;
    const { outgoingText, slashCommand } = prepared;
    const preserveComposer = options.preserveComposer === true;
    // Add to pending queue and get tempId to pass to server
    const { tempId } = addPendingMessage(
      outgoingText,
      undefined,
      clientTimestampIso,
    );
    const completeBeacon = !preserveComposer
      ? beginBeaconSubmission({
          tempId,
          content: outgoingText,
          timestamp: clientTimestampIso,
        })
      : undefined;
    if (!localControl) {
      setProcessState("in-turn"); // Optimistic: show processing indicator immediately
      if (!options.preserveScroll) setScrollTrigger((prev) => prev + 1);
    }
    logSessionUiTrace("composer-send-start", {
      sessionId,
      projectId,
      tempId,
      owner: status.owner,
      processId: status.owner === "self" ? status.processId : null,
      permissionMode,
      thinking: base.thinking,
      slashCommand: slashCommand ?? null,
      textLength: outgoingText.length,
      attachmentCount: preserveComposer ? 0 : attachments.length,
      hasCorrectionDraft: preserveComposer ? false : !!correctionDraft,
      clientTimestamp,
      serverOffsetMs: getEstimatedServerOffsetMs(),
    });
    return {
      ...base,
      tempId,
      preserveComposer,
      localControl,
      completeBeacon,
      attachments: preserveComposer ? [] : [...attachmentsRef.current],
      uploadedAttachments: [],
    };
  };

  const confirmSend = (attempt: SendAttempt): true => {
    attempt.completeBeacon?.("delivered");
    if (!attempt.preserveComposer) {
      rememberSentSubmission(attempt.text, attempt.tempId);
      draftControlsRef.current?.confirmInputClear();
      revokeAttachmentPreviewUrls(attempt.attachments);
      setCorrectionDraft(null);
      clearQuoteAnchors();
    }
    return true;
  };

  /**
   * The session went cold under the limited-user freshness cutoff: the
   * server refused the turn and says it belongs in a new session seeded
   * with a handoff of this one (topics/limited-users.md § Freshness).
   */
  const sendAsStaleHandoff = async (attempt: SendAttempt): Promise<void> => {
    const { tempId, uploadedAttachments } = attempt;
    const started = await api.staleHandoffSession(
      projectId,
      sessionId,
      attempt.prepared.outgoingText,
      {
        mode: permissionMode,
        tempId,
        clientTimestamp: attempt.clientTimestamp,
        messageMetadata: attempt.metadata,
      },
      uploadedAttachments.length > 0 ? uploadedAttachments : undefined,
    );
    removePendingMessage(tempId);
    if (!attempt.localControl) setProcessState("idle");
    confirmSend(attempt);
    if (!started.sessionId) {
      // Accepted but waiting for a free worker; it appears in the
      // session list when it starts.
      showToast(t("sessionStaleHandoffQueued"), "success");
      return;
    }
    showToast(t("sessionStaleHandoffStarted"), "success");
    void navigate(
      `${basePath}/projects/${started.projectId}/sessions/${started.sessionId}`,
      {
        state: createSessionNavigationState({
          initialStatus: {
            owner: "self",
            processId: started.processId,
            permissionMode: started.permissionMode,
            appliedPermissionMode: started.appliedPermissionMode,
            modeVersion: started.modeVersion,
            recapAfterSeconds: started.recapAfterSeconds,
          },
          initialTitle: started.title,
          initialModel: started.model,
          initialProvider: started.provider ?? effectiveProvider,
        }),
      },
    );
  };

  // A full reset can create a session. Don't bind its process or queue to
  // the old page, or navigate away from a page opened during admission.
  const followTaskSession = (
    attempt: SendAttempt | QueueAttempt,
    target: string | undefined,
  ) => {
    if (!attempt.taskView || !target || target === sessionId) return false;
    if (!deps.ownsCreationView(attempt.taskView)) return true;
    if ("localControl" in attempt) {
      removePendingMessage(attempt.tempId);
      if (!attempt.localControl) setProcessState("idle");
      confirmSend(attempt);
    } else {
      clearQueuedComposer(attempt, "delivered");
    }
    void navigate(
      `${basePath}/projects/${projectId}/sessions/${encodeURIComponent(target)}`,
    );
    return true;
  };

  /** Confirms, hands off or retries a failed send, else restores the draft. */
  const recoverSend = async (
    attempt: SendAttempt,
    err: unknown,
  ): Promise<boolean> => {
    const { tempId } = attempt;
    // An aborted HTTP response does not undo delivery already observed on
    // the session stream or in durable history. Never restore or retry it.
    const firstStep = firstSendFailureStep(
      err,
      isMessageDelivered({
        tempId,
        content: attempt.prepared.outgoingText,
        timestamp: attempt.clientTimestampIso,
      }),
    );
    if (firstStep === "delivered") {
      return confirmSend(attempt);
    }
    console.error("Failed to send:", err);
    let finalError: unknown = err;
    if (err instanceof ComposerAttachmentUploadError)
      attempt.attachments = err.attachments;
    logSessionUiTrace("composer-send-error", {
      sessionId,
      tempId,
      message: errorText(err),
    });

    if (firstStep === "stale-redirect") {
      try {
        await sendAsStaleHandoff(attempt);
        return true;
      } catch (redirectErr) {
        // Reported by the toast below, like any other send failure.
        finalError = redirectErr;
      }
    }

    // Check if process is dead (404) - auto-retry with resumeSession
    if (shouldRetryWithResume(err)) {
      try {
        const requestSentAtMs = Date.now();
        const result = await requestResume(attempt);
        if (followTaskSession(attempt, result.sessionId)) return true;
        settleResumedSend(
          "composer-send-retry-resume-success",
          attempt,
          requestSentAtMs,
          result,
        );
        return confirmSend(attempt);
      } catch (retryErr) {
        console.error("Failed to resume session:", retryErr);
        finalError = retryErr;
        logSessionUiTrace("composer-send-retry-resume-error", {
          sessionId,
          tempId,
          message: errorText(retryErr),
        });
        // Fall through to error handling below
      }
    }

    // Remove from pending queue and restore draft on error
    attempt.completeBeacon?.("error");
    removePendingMessage(tempId);
    if (!attempt.preserveComposer) {
      draftControlsRef.current?.restoreFromStorage();
      setComposerAttachments(attempt.attachments, { persistDraft: false });
    }
    if (!attempt.localControl) setProcessState("idle");
    showFinalFailure(finalError, "send");
    return false;
  };

  const handleSend = async (
    text: string,
    metadata?: MessageSubmissionMetadata,
    options: SendOptions = {},
  ): Promise<boolean> => {
    const prepared: PreparedComposerSubmission | null =
      options.localControl || options.preserveComposer
        ? { outgoingText: text }
        : prepareComposerSubmission(text);
    if (!prepared) {
      return false;
    }
    const plan = planSend({
      prepared,
      metadata,
      processState,
      isCompacting,
      goalActive: goalDetails?.goalStatus !== undefined,
      localControlRequested: options.localControl === true,
    });
    if (plan.kind === "queue-instead") {
      return handleQueue(text, metadata);
    }
    const attempt = beginSend(
      beginAttempt(text, prepared, plan.metadata),
      plan.localControl,
      options,
    );

    try {
      if (!attempt.preserveComposer) {
        attempt.attachments = await collectComposerAttachmentsForSubmission({
          pendingMessageId: attempt.tempId,
        });
        attempt.uploadedAttachments = await materializeComposerAttachments(
          attempt.attachments,
        );
      }
      if (attempt.uploadedAttachments.length > 0) {
        updatePendingMessage(attempt.tempId, {
          attachments: attempt.uploadedAttachments,
        });
      }

      const requestSentAtMs = Date.now();
      if (status.owner === "none") {
        const result = await requestResume(attempt);
        if (followTaskSession(attempt, result.sessionId)) return true;
        settleResumedSend(
          "composer-send-resume-success",
          attempt,
          requestSentAtMs,
          result,
        );
      } else {
        const result = await requestMessage(attempt);
        if (followTaskSession(attempt, result.sessionId)) return true;
        settleRunningSend(attempt, requestSentAtMs, result);
      }
      return confirmSend(attempt);
    } catch (err) {
      return recoverSend(attempt, err);
    }
  };

  const beginQueue = (base: ReturnType<typeof beginAttempt>): QueueAttempt => {
    const { clientTimestamp, prepared } = base;
    // The queue path is not optimistic: no "Sending..." pending chip. The
    // composer disables for the round-trip and the queued chip renders from the
    // server's deferred-queue state (SSE event + this POST response). We still
    // mint a tempId so the server can echo this message back by identity.
    const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const completeBeacon = beginBeaconSubmission({
      tempId,
      content: prepared.outgoingText,
      timestamp: base.clientTimestampIso,
    });
    setScrollTrigger((prev) => prev + 1);
    logSessionUiTrace("composer-deferred-start", {
      sessionId,
      tempId,
      owner: status.owner,
      processId: status.owner === "self" ? status.processId : null,
      permissionMode,
      thinking: base.thinking,
      slashCommand: prepared.slashCommand ?? null,
      textLength: prepared.outgoingText.length,
      attachmentCount: attachments.length,
      clientTimestamp,
      serverOffsetMs: getEstimatedServerOffsetMs(),
    });
    return {
      ...base,
      tempId,
      completeBeacon,
      attachments: [...attachmentsRef.current],
      uploadedAttachments: [],
    };
  };

  const clearQueuedComposer = (
    attempt: QueueAttempt,
    outcome: "delivered" | "queued",
  ) => {
    draftControlsRef.current?.confirmInputClear();
    revokeAttachmentPreviewUrls(attempt.attachments);
    setCorrectionDraft(null);
    clearQuoteAnchors();
    attempt.completeBeacon(outcome);
  };

  const settleQueued = (
    attempt: QueueAttempt,
    requestSentAtMs: number,
    result: Awaited<ReturnType<typeof api.queueMessage>>,
  ) => {
    const { tempId, text } = attempt;
    // Task boundaries are either refused or delivered immediately. They
    // never enter the deferred queue, even when submitted with Queue.
    if (attempt.prepared.taskBoundary) {
      settleRunningSend(attempt, requestSentAtMs, result);
      rememberSentSubmission(text, tempId);
      clearQueuedComposer(attempt, "delivered");
      return;
    }
    logSessionUiTrace("composer-deferred-result", {
      sessionId,
      tempId,
      deferred: result.deferred ?? null,
      promoted: result.promoted ?? null,
      position: result.position ?? null,
      deferredCount: result.deferredMessages?.length ?? null,
      ...traceRequestTiming(attempt, requestSentAtMs, result.serverTimestamp),
    });
    // Mirror the server's authoritative queue from the response. The
    // deferred-queue SSE event reports the same thing; whichever lands last
    // wins, and both are server truth, so there is nothing to reconcile.
    setDeferredMessages(result.deferredMessages ?? []);
    const sentNow = result.deferred === false || result.promoted;
    if (sentNow) {
      // Promoted straight into the active turn — treat it like a sent message
      // for composer recall.
      rememberSentSubmission(text, tempId);
    } else if (text.trim()) {
      lastComposerSubmissionRef.current = {
        kind: "queued",
        text: text.trim(),
        tempId,
      };
    }
    clearQueuedComposer(attempt, sentNow ? "delivered" : "queued");
  };

  /** Confirms or retries a failed queue request, else restores the draft. */
  const recoverQueue = async (
    attempt: QueueAttempt,
    err: unknown,
  ): Promise<boolean> => {
    const { prepared, tempId, text } = attempt;
    // As in send: a message the stream already shows as delivered is not
    // undone by a failed response. Look only when the request may have
    // reached the server (no HTTP refusal, no upload failure), since a
    // match can also be an identical earlier message.
    if (
      !(err instanceof ComposerAttachmentUploadError) &&
      (err as { status?: number } | null)?.status === undefined &&
      isMessageDelivered({
        tempId,
        content: prepared.outgoingText,
        timestamp: attempt.clientTimestampIso,
      })
    ) {
      rememberSentSubmission(text, tempId);
      clearQueuedComposer(attempt, "delivered");
      return true;
    }
    console.error("Failed to queue deferred message:", err);
    let finalError: unknown = err;
    if (err instanceof ComposerAttachmentUploadError)
      attempt.attachments = err.attachments;
    logSessionUiTrace("composer-deferred-error", {
      sessionId,
      tempId,
      message: errorText(err),
    });

    if (shouldRetryWithResume(err, prepared.queuedCompact === true)) {
      try {
        const result = await requestResume(attempt);
        if (followTaskSession(attempt, result.sessionId)) return true;
        logSessionUiTrace("composer-deferred-retry-resume-success", {
          sessionId,
          tempId,
          processId: result.processId,
        });
        adoptResumedProcess(result);
        rememberSentSubmission(text, tempId);
        clearQueuedComposer(attempt, "delivered");
        return true;
      } catch (retryErr) {
        console.error("Failed to resume session:", retryErr);
        finalError = retryErr;
        logSessionUiTrace("composer-deferred-retry-resume-error", {
          sessionId,
          tempId,
          message: errorText(retryErr),
        });
      }
    }

    draftControlsRef.current?.restoreFromStorage();
    setComposerAttachments(attempt.attachments, { persistDraft: false });
    attempt.completeBeacon("error");
    showFinalFailure(finalError, "queue");
    return false;
  };

  const handleQueue = async (
    text: string,
    metadata?: MessageSubmissionMetadata,
  ): Promise<boolean> => {
    const prepared = prepareComposerSubmission(text, true);
    if (!prepared) {
      return false;
    }
    const plan = planQueue({
      prepared,
      metadata,
    });
    const attempt = beginQueue(beginAttempt(text, prepared, plan.metadata));

    try {
      attempt.attachments = await collectComposerAttachmentsForSubmission();
      attempt.uploadedAttachments = await materializeComposerAttachments(
        attempt.attachments,
      );
      const requestSentAtMs = Date.now();
      const result = await requestMessage(attempt, true);
      if (followTaskSession(attempt, result.sessionId)) return true;
      settleQueued(attempt, requestSentAtMs, result);
      return true;
    } catch (err) {
      return recoverQueue(attempt, err);
    }
  };

  const queueComposerForProject = createSessionComposerProjectQueue(deps, {
    prepareComposerSubmission,
    endCorrection: () => setCorrectionDraft(null),
  });

  return {
    handleSend,
    handleQueue,
    queueComposerForProject,
  };
}
