import {
  isClaudeProviderName,
  isLocalCommandEchoTurn,
  parseProviderSteeringState,
  type DurableLocalCommandMessage,
  type ProviderSteeringState,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ToolResultMediaMessageMaterializer } from "../media/ToolResultMediaMessageMaterializer.js";
import { isInputTakenNotice, takenInputIds } from "../sdk/input-taken.js";
import { observeProviderInputIds } from "../sdk/providers/creation-runtime-identity.js";
import type { SDKMessage } from "../sdk/types.js";
import type { AgentSessionPublisher } from "./agent-session-publisher.js";
import { withMessageTimestamp } from "./message-timestamp.js";
import {
  type NativeSessionBinding,
  NativeSessionBindingError,
} from "./native-session-binding.js";
import {
  isProviderToolResult,
  observeProviderUserTurn,
} from "./non-human-user-turn.js";
import type { ProcessEffortControl } from "./process-effort-control.js";
import type { ProcessInputAdmission } from "./process-input-admission.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProcessLiveTranscript } from "./process-live-transcript.js";
import type { ProcessModelSelection } from "./process-model-selection.js";
import type { ProcessRecaps } from "./process-recaps.js";
import type { ProcessTeardown } from "./process-teardown.js";
import type { ProcessToolApprovals } from "./process-tool-approvals.js";
import type { ProcessTurnBoundary } from "./process-turn-boundary.js";
import type { ProcessViewerLifecycle } from "./ProcessViewerLifecycle.js";
import type { ProviderCommandCatalog } from "./provider-command-catalog.js";
import {
  describeClaudeSdkApiError,
  isProcessTerminationError,
  providerFailureNotice,
} from "./provider-failure-classification.js";
import type { ProviderLivenessTracker } from "./provider-liveness-tracker.js";
import {
  getClaudeSessionStateChange,
  shouldEmitMessage,
} from "./provider-message-classification.js";
import {
  extractMessageText,
  isClaudeSdkApiErrorMessage,
} from "./provider-runtime-status.js";
import type { ProviderRuntimeStatusTracker } from "./provider-runtime-status-tracker.js";
import type { QueuedCompactionRun } from "./queued-compaction-run.js";

/** Every owner that learns something from a provider message. */
export interface ProviderMessageStreamHost {
  readonly identity: ProcessIdentity;
  /** The permanent YA identity, when one fences this provider's evidence. */
  readonly managedIdentity:
    | { observeProviderInput(uuid: string): void; ownerExited?(): void }
    | undefined;
  readonly lifecycle: ProcessLifecycleState;
  readonly admission: ProcessInputAdmission;
  readonly agentPublisher: Pick<AgentSessionPublisher, "publishSessionId">;
  readonly approvals: Pick<ProcessToolApprovals, "handleInputRequest">;
  readonly commands: Pick<ProviderCommandCatalog, "reportInventory" | "adopt">;
  readonly compaction: Pick<
    QueuedCompactionRun,
    "observe" | "fail" | "release"
  >;
  readonly effortControl: Pick<
    ProcessEffortControl,
    "configurationHold" | "effortBoundaryBlocked"
  >;
  readonly livenessTracker: Pick<
    ProviderLivenessTracker,
    "noteProviderMessage"
  >;
  readonly models: Pick<
    ProcessModelSelection,
    "observeReplyModel" | "observeModelUsage"
  >;
  readonly nativeBinding: NativeSessionBinding;
  readonly recaps: Pick<
    ProcessRecaps,
    "recordNativeRecap" | "pushRecentAssistantText"
  >;
  readonly runtimeStatus: Pick<
    ProviderRuntimeStatusTracker,
    "observe" | "clearRetrying"
  >;
  readonly teardown: ProcessTeardown;
  readonly transcript: ProcessLiveTranscript;
  readonly turns: Pick<
    ProcessTurnBoundary,
    "transitionToIdle" | "handleSessionStateChanged"
  >;
  readonly viewerLifecycle: Pick<
    ProcessViewerLifecycle,
    "beginTeardownVerification" | "hasUnverifiedProviderOwnership"
  >;
}

/**
 * Reads one provider's messages to the end. Every await sits in `run`, so
 * each handler sees, and leaves, the process state in one synchronous step.
 */
export class ProviderMessageStream {
  /** Monotonic marker for assistant output observed by this process. */
  private _assistantActivityVersion = 0;

  constructor(
    private readonly host: ProviderMessageStreamHost,
    private readonly messages: AsyncIterator<SDKMessage>,
    private _steering: ProviderSteeringState | undefined,
    private readonly materializer:
      | ToolResultMediaMessageMaterializer
      | undefined,
  ) {}

  get assistantActivityVersion(): number {
    return this._assistantActivityVersion;
  }

  get steering(): ProviderSteeringState | undefined {
    return this._steering;
  }

  async run(): Promise<void> {
    const { admission, commands, transcript } = this.host;
    try {
      while (!admission.streamEnded) {
        const result = await this.messages.next();
        if (admission.streamEnded) break;
        if (result.done) {
          this.handleCompleted();
          break;
        }

        let message = this.acceptIdentity(withMessageTimestamp(result.value));
        if (this.materializer) {
          message = await this.materializer.materializeMessage(message);
        }
        // A receipt reserves its visible position before awaiting disk. Let it
        // publish before provider output that arrived during that save.
        while (transcript.localNoticePublication !== null) {
          await transcript.localNoticePublication;
        }
        transcript.publishInputPlacement(
          transcript.inputOrder.taken(
            takenInputIds(message),
            transcript.replay.cursor,
          ),
        );
        // YA's own notice says nothing about provider activity.
        if (isInputTakenNotice(message)) continue;

        const receivedAt = new Date();
        this.observeReceipt(message, receivedAt);
        if (Array.isArray(message.slash_command_inventory)) {
          const inventory = message.slash_command_inventory as SlashCommand[];
          await commands.reportInventory(inventory);
          commands.adopt(inventory);
        }
        this.publish(message, receivedAt);
        if (this.endOnFatalApiError(message)) return;

        const turnEnd = this.handleTurnSignal(message);
        if (turnEnd !== undefined) await turnEnd;
      }
    } catch (error) {
      const err = error as Error;
      this.host.nativeBinding.reject(err);
      if (this.isExpectedFailure(err)) return;

      const { providerTerminated, verifyOwnership } = this.reportFailure(err);
      if (providerTerminated) {
        const failureNotice = this.failureInterruptsTurn()
          ? await transcript.publishLocalNotice(providerFailureNotice(err))
          : undefined;
        this.terminateFailedProvider(err, failureNotice, verifyOwnership);
        return;
      }

      const turnEnd = this.endTurnAfterFailure();
      if (turnEnd !== undefined) await turnEnd;
    } finally {
      this.releaseOwner();
    }
  }

  private handleCompleted(): void {
    const { admission, lifecycle, managedIdentity, nativeBinding, teardown } =
      this.host;
    admission.streamEnded = true;
    if (!nativeBinding.settled) {
      nativeBinding.reject(
        new Error("Provider session completed before reporting a session id"),
      );
    }
    // Reload ends this controller's iterator, not the hosted worker.
    // Its replacement owns the surviving provider and callbacks.
    if (teardown.isDetachingProvider) return;
    if (managedIdentity) {
      if (teardown.isAborting || teardown.isComplete) return;
      // Verify without awaiting this loop or promoting deferred input.
      void teardown
        .terminateAndWait("provider stream completed")
        .catch(() => undefined);
    } else if (lifecycle.state.type !== "waiting-input") {
      void this.host.turns.transitionToIdle({ applyPendingEffort: false });
    }
  }

  /** Check a message against the native binding and give it the YA id. */
  private acceptIdentity(received: SDKMessage): SDKMessage {
    const { identity, managedIdentity, nativeBinding } = this.host;
    let message = received;
    if (
      managedIdentity &&
      isClaudeSdkApiErrorMessage(identity.provider, message)
    ) {
      // Fatal native frames still publish their useful failure text. Close
      // both admissions before status/message listeners or materialization.
      this.host.admission.transportFailed = true;
      this.host.viewerLifecycle.beginTeardownVerification();
    }

    if (
      message.session_id &&
      (!nativeBinding.id ||
        (message.type === "system" && message.subtype === "init"))
    ) {
      nativeBinding.bind(message.session_id);
    }
    if (message.session_id) {
      if (message.session_id !== nativeBinding.id) {
        throw new NativeSessionBindingError(
          "Provider output does not match its native binding",
        );
      }
      message = { ...message, session_id: identity.sessionId };
    }
    if (
      managedIdentity &&
      message.type === "user" &&
      message.uuid &&
      !nativeBinding.id
    ) {
      throw new Error("Provider input arrived before native binding");
    }
    if (managedIdentity && nativeBinding.id) {
      observeProviderInputIds(
        message,
        isClaudeProviderName(identity.provider),
        (id) => managedIdentity.observeProviderInput(id),
      );
    }
    return message;
  }

  private observeReceipt(message: SDKMessage, receivedAt: Date): void {
    if (
      message.type === "system" &&
      message.subtype === "init" &&
      message.steering
    )
      this._steering = parseProviderSteeringState(message.steering);
    this.host.livenessTracker.noteProviderMessage(message, receivedAt);
    this.host.recaps.recordNativeRecap(message, receivedAt);
    this.host.runtimeStatus.observe(message, receivedAt);
  }

  private publish(message: SDKMessage, receivedAt: Date): void {
    const { lifecycle } = this.host;
    const isDuplicateUserEcho = this.observeUserTurn(message);
    // Buffer non-stream_event messages for replay; retire steer echoes once emitted.
    if (
      shouldEmitMessage(message) &&
      message.type !== "stream_event" &&
      !isDuplicateUserEcho
    )
      this.host.transcript.replay.append(message);

    this.recordAssistantText(message, receivedAt);
    this.reportSessionId(message);
    if (!this.host.effortControl.configurationHold.active)
      this.host.models.observeReplyModel(message);

    this.host.compaction.observe(message);
    lifecycle.promoteIdleForProviderWork(message, receivedAt);

    // See shouldEmitMessage() for why we never filter provider-stream
    // messages by content. Skip only a same-uuid user re-yield: sending
    // that copy again lets the client replace the optimistic echo and
    // drop tempId, after which Grok's differently-id'd jsonl user row
    // cannot confirm it and both bubbles stay.
    if (shouldEmitMessage(message) && !isDuplicateUserEcho) {
      lifecycle.emit({ type: "message", message });
    }
  }

  /** Whether the provider only repeated a user turn YA already echoed. */
  private observeUserTurn(message: SDKMessage): boolean {
    if (message.type !== "user" || isProviderToolResult(message)) return false;
    const { lifecycle, transcript } = this.host;
    const observation = observeProviderUserTurn(
      message,
      [transcript.replay.messages()],
      transcript.inputOrder.steerEchoes,
    );
    if (observation.resolvedTurnId) {
      lifecycle.emit({
        type: "non-human-user-turn-id-resolved",
        ...observation.resolvedTurnId,
      });
    }
    return observation.isDuplicateUserEcho;
  }

  /**
   * Capture completed assistant text for recaps (topics/recaps.md),
   * excluding local slash-command output from recaps and activity counts.
   */
  private recordAssistantText(message: SDKMessage, receivedAt: Date): void {
    if (message.type !== "assistant" || isLocalCommandEchoTurn(message)) return;
    this._assistantActivityVersion += 1;
    const text = extractMessageText(message);
    if (text) {
      this.host.recaps.pushRecentAssistantText(text, receivedAt.getTime());
    }
  }

  /** The provider's init names its session, so waiters can proceed. */
  private reportSessionId(message: SDKMessage): void {
    if (
      message.type !== "system" ||
      message.subtype !== "init" ||
      !message.session_id
    )
      return;
    const { identity, nativeBinding } = this.host;
    const log = getLogger();
    nativeBinding.report(nativeBinding.id ?? identity.sessionId);

    log.info(
      {
        event: "session_id_received",
        sessionId: identity.sessionId,
        nativeSessionId: nativeBinding.id,
        processId: identity.id,
        projectId: identity.projectId,
      },
      `Session ID received from SDK: ${identity.sessionId}`,
    );

    this.host.agentPublisher.publishSessionId(identity.sessionId);
  }

  /** Whether this message was a Claude API error that ends the provider. */
  private endOnFatalApiError(message: SDKMessage): boolean {
    if (!isClaudeSdkApiErrorMessage(this.host.identity.provider, message))
      return false;
    const { managedIdentity, teardown } = this.host;
    const reason = "Claude SDK API error; restart required";
    if (!managedIdentity) teardown.requestProviderAbortWithoutWaiting(reason);
    teardown.markTerminated(
      reason,
      new Error(describeClaudeSdkApiError(message)),
    );
    if (managedIdentity) {
      void teardown.terminateAndWait(reason).catch(() => undefined);
    }
    return true;
  }

  /**
   * Follow the turn state a message reports. Deferred messages are
   * intentionally NOT promoted at completed tool-result boundaries. A queued
   * (`deferred`) item delivers at the end of the whole turn
   * (transitionToIdle), matching native Codex app queue semantics; injecting
   * into the live turn is the explicit `steer` action only. See
   * topics/message-control-steer-queue-btw-later-interrupt.md.
   */
  private handleTurnSignal(message: SDKMessage): Promise<void> | void {
    const claudeSessionState = getClaudeSessionStateChange(message);
    if (claudeSessionState) {
      return this.host.turns.handleSessionStateChanged(claudeSessionState);
    }
    if (message.type === "system" && message.subtype === "input_request") {
      // Legacy mock SDK behavior - handle input_request message
      this.host.approvals.handleInputRequest(message);
    } else if (message.type === "result") {
      this.host.models.observeModelUsage(message);
      return this.host.turns.transitionToIdle();
    }
  }

  /** A failure this server caused, by detaching or by tearing down. */
  private isExpectedFailure(err: Error): boolean {
    return (
      this.host.teardown.isDetachingProvider ||
      (this.host.viewerLifecycle.hasUnverifiedProviderOwnership &&
        isProcessTerminationError(err))
    );
  }

  /** Log and publish a stream failure, closing what it invalidates first. */
  private reportFailure(err: Error): {
    providerTerminated: boolean;
    verifyOwnership: boolean;
  } {
    const { admission, identity, lifecycle, managedIdentity } = this.host;
    const log = getLogger();

    log.error(
      {
        event: "process_error",
        sessionId: identity.sessionId,
        processId: identity.id,
        projectId: identity.projectId,
        errorMessage: err.message,
        errorStack: err.stack,
        currentState: lifecycle.state.type,
      },
      `Process error: ${identity.sessionId} - ${err.message}`,
    );

    // Listeners run synchronously and may submit input from the error event.
    // Close admission before publishing it or awaiting the failure notice.
    const verifyOwnership =
      Boolean(managedIdentity) || err instanceof NativeSessionBindingError;
    const providerTerminated =
      verifyOwnership || isProcessTerminationError(err);
    if (providerTerminated) admission.transportFailed = true;
    if (verifyOwnership) {
      // Close replacement ownership before synchronous error listeners run.
      this.host.viewerLifecycle.beginTeardownVerification();
    }
    this.host.runtimeStatus.clearRetrying();
    lifecycle.emit({ type: "error", error: err });
    return { providerTerminated, verifyOwnership };
  }

  /**
   * An unrequested provider death during a turn tears that turn down, and
   * some providers (Codex) then persist it as an ordinary interrupt. Publish
   * a notice row so the transcript attributes the stop; Supervisor persists it
   * with the session's local-command rows from the terminated event. A death
   * between turns interrupted nothing, so it gets no notice.
   */
  private failureInterruptsTurn(): boolean {
    const { type } = this.host.lifecycle.state;
    return (
      (type === "in-turn" || type === "waiting-input") &&
      !this.host.teardown.isAborting
    );
  }

  private terminateFailedProvider(
    err: Error,
    failureNotice: DurableLocalCommandMessage | undefined,
    verifyOwnership: boolean,
  ): void {
    const { teardown } = this.host;
    teardown.markTerminated("underlying process terminated", err, {
      failureNotice,
    });
    if (verifyOwnership) {
      // terminateAndWait retains/logs failed verification. Do not await here:
      // no-liveness adapters verify this same iterator's exit promise.
      void teardown
        .terminateAndWait("provider identity or managed stream failed")
        .catch(() => undefined);
    }
  }

  private endTurnAfterFailure(): Promise<void> | void {
    // The loop has left the iterator, so no queued steer can run.
    this.host.admission.streamEnded = true;
    // Don't transition to idle if we're waiting for input
    if (
      this.host.lifecycle.state.type !== "waiting-input" &&
      !this.host.effortControl.effortBoundaryBlocked
    ) {
      return this.host.turns.transitionToIdle();
    }
  }

  private releaseOwner(): void {
    this.host.compaction.fail(
      "Provider stream ended before compaction was confirmed",
    );
    this.host.compaction.release();
    try {
      this.host.managedIdentity?.ownerExited?.();
    } catch (error) {
      getLogger().error(
        {
          event: "creation_owner_exit_record_failed",
          sessionId: this.host.identity.sessionId,
          error,
        },
        "Could not record creation owner exit",
      );
    }
    // Resolve on every iterator exit so teardown can verify this loop without
    // circular waiting. markTerminated may already have resolved it.
    this.host.teardown.resolveExit();
  }
}
