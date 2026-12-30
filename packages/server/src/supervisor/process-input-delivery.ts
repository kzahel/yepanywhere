import {
  type BusyComposerDefaultAction,
  isClaudeProviderName,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import {
  apiInputIds,
  concatUserMessages,
  formatUserMessageText,
  INTERRUPT_PREAMBLE,
} from "../sdk/messageQueue.js";
import { expandSlashCommandEmulation } from "../sdk/slashCommandEmulation.js";
import type {
  HeldNote,
  PermissionMode,
  SDKMessage,
  UserMessage,
} from "../sdk/types.js";
import { publishRendezUserTurn } from "../services/rendezActivity.js";
import { applyComposeAnchor, applyTurnTimestamp } from "./composeTimeAnchor.js";
import type { ConfigurationHold } from "./configurationHold.js";
import {
  type DeferredDeliveryOptions,
  resolveDeferredDelivery,
} from "./deferredDeliverySettings.js";
import { hasTempId } from "./input-order.js";
import { withMessageTimestamp } from "./message-timestamp.js";
import type { NativeSessionBinding } from "./native-session-binding.js";
import { buildNonHumanUserTurn } from "./non-human-user-turn.js";
import type { ProcessInputAdmission } from "./process-input-admission.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProcessLiveTranscript } from "./process-live-transcript.js";
import type { ProviderCommandCatalog } from "./provider-command-catalog.js";
import {
  isHiddenInjectedMessage,
  providerInput,
  providerUserEchoContent,
} from "./provider-input.js";
import { shouldEmitMessage } from "./provider-message-classification.js";
import { SteerHandoff } from "./steer-handoff.js";

export interface ProcessInputOptions {
  /**
   * Function to steer an active turn with additional user input.
   * Returns false when steering is unavailable and caller should enqueue.
   */
  steerFn?: (message: UserMessage) => Promise<boolean>;
  steerUsesMessageQueue?: boolean;
  /** Adds what YA owes this session to a message about to be sent. */
  prepareInputFn?: (
    sessionId: string,
    message: UserMessage,
    commands: readonly SlashCommand[] | null | undefined,
  ) => UserMessage;
  /** The provider read a message's `heldNote`, or never will. */
  noteSettledFn?: (sessionId: string, note: string, read: boolean) => void;
  /** Override deferred-delivery toggles (tests); defaults from server config. */
  deferredDelivery?: DeferredDeliveryOptions;
}

/** What input delivery reads from, and tells, the rest of its process. */
export interface ProcessInputHost {
  readonly identity: ProcessIdentity;
  readonly lifecycle: ProcessLifecycleState;
  readonly transcript: ProcessLiveTranscript;
  readonly messageQueue: AgentMessageQueue;
  readonly admission: ProcessInputAdmission;
  readonly commands: Pick<ProviderCommandCatalog, "cached">;
  readonly nativeBinding: Pick<NativeSessionBinding, "settlement">;
  readonly configurationHold: Pick<ConfigurationHold, "reason">;
  readonly approvals: { readonly permissionMode: PermissionMode };
  resumeRecapsAfterUserTurn(): void;
  /** Ends a turn that waited for a steer which no longer needs one. */
  releaseHeldTurnBoundary(): void;
  /** The running turn answered a steer, or one was cancelled. */
  observeSteerSettled(): void;
  /** Queue again a refused steer that the provider's queue did not take. */
  restoreRefusedInput(message: UserMessage, error: string): void;
  /** Queue again the other messages of a joined turn that lost one. */
  restoreJoinedInput(
    turn: UserMessage,
    cancelledTempId: string,
    options?: CancelSteerOptions,
  ): UserMessage[];
}

export interface CancelSteerOptions {
  /** The messages that were joined with it are still to be steered. */
  keepSteering?: boolean;
}

export type InputDeliveryResult = {
  success: boolean;
  position?: number;
  error?: string;
};

/**
 * Hands user input to one provider: as a steer into the running turn or
 * through its message queue, with a matching transcript echo either way, and
 * tracks what the provider has read, refused or lost.
 */
export class ProcessInputDelivery {
  /** Carried by an input the provider has not read. */
  private heldNote: HeldNote | undefined;

  /** Input behind `heldNote`'s message, while that is in the provider queue. */
  private behindNote: Set<string> | undefined;

  readonly steerHandoff = new SteerHandoff();

  /** API submissions this process accepted, oldest first, bounded. */
  private readonly acceptedApiInputs = new Set<string>();

  private readonly apiInputCancelled = new Set<(id: string) => void>();

  private readonly apiInputPushRejected = new Set<
    (id: string, error: string, requeued: boolean) => void
  >();

  /** Monotonic marker for accepted real user turns. */
  private _userTurnVersion = 0;

  /** How the user last chose to send while a turn was running. */
  private _lastBusySendAction: BusyComposerDefaultAction | undefined;

  constructor(
    private readonly host: ProcessInputHost,
    private readonly options: ProcessInputOptions,
  ) {}

  /** The mode of input that names none. */
  get permissionMode(): PermissionMode {
    return this.host.approvals.permissionMode;
  }

  get canSteer(): boolean {
    return this.options.steerFn !== undefined;
  }

  /** Whether the running turn has yet to answer a steer. */
  get steerUnanswered(): boolean {
    return this.steerHandoff.hasUnanswered;
  }

  /**
   * Whether a steer now could reach the agent ahead of an earlier one: that one
   * is still being offered to the running turn, or was refused and waits for
   * the next. A provider that steers through its message queue keeps the order.
   */
  get steerUnsettled(): boolean {
    return !this.steersThroughQueue && this.steerHandoff.pending;
  }

  /** Acceptance into a queue does not say that the running turn takes it. */
  private get steersThroughQueue(): boolean {
    return (
      !!this.options.steerUsesMessageQueue &&
      !!this.host.messageQueue.subscribeYielded
    );
  }

  get userTurnVersion(): number {
    return this._userTurnVersion;
  }

  get lastBusySendAction(): BusyComposerDefaultAction | undefined {
    return this._lastBusySendAction;
  }

  /** The provider can no longer read a note it was handed. */
  settleHeldNoteUnread(): void {
    this.settleNote({ text: "", heldNote: this.heldNote }, false);
  }

  /** An interrupt drains the queue, so nothing waits behind the note. */
  forgetInputBehindNote(): void {
    this.behindNote = undefined;
  }

  /** The provider took these messages from its queue. */
  settleTakenInput(messages: readonly UserMessage[]): void {
    for (const message of messages) this.settleNote(message, true);
    this.steerHandoff.taken(messages);
    // A queue is read in order, so the message with the note was refused.
    if (messages.some(({ uuid }) => uuid && this.behindNote?.has(uuid)))
      this.settleHeldNoteUnread();
  }

  /** Announce the turn those messages began, and who sent them. */
  publishTakenTurn(messages: readonly UserMessage[]): void {
    const external = [...messages]
      .reverse()
      .find(
        (message) =>
          Boolean(message.metadata?.sourceSessionId) &&
          message.metadata?.sourceSessionId !== this.host.identity.sessionId &&
          !isHiddenInjectedMessage(message),
      );
    if (external && messages[0]?.uuid) {
      this.emitNonHumanUserTurn(external, messages[0].uuid);
    }
    const turnKind = messages.some(
      (message) =>
        !isHiddenInjectedMessage(message) &&
        message.automaticSource === undefined &&
        message.metadata?.serverReceivedAt !== undefined,
    )
      ? "human"
      : messages.some(
            (message) =>
              !isHiddenInjectedMessage(message) &&
              message.automaticSource !== undefined,
          )
        ? "automatic"
        : undefined;
    if (turnKind) {
      this.host.lifecycle.emit({
        type: "provider-turn-started",
        startedAtMs: Date.now(),
        turnKind,
      });
    }
  }

  /** Record the choice a human send made; internal re-deferrals do not. */
  noteBusySendAction(message: UserMessage): void {
    if (
      message.metadata?.origin !== "user" ||
      message.automaticSource !== undefined
    ) {
      return;
    }
    const intent = message.metadata.deliveryIntent;
    if (intent === "steer") this._lastBusySendAction = "steer";
    else if (intent === "deferred" || intent === "patient") {
      this._lastBusySendAction = "queue";
    }
  }

  /**
   * Add initial user message to history without queuing to SDK.
   * Used for real SDK sessions where the initial message is passed directly
   * to the SDK but needs to be in history for SSE replay to late-joining clients.
   *
   * @param message - The user message, including attachments for replay
   * @param uuid - The UUID to use (should match what was passed to SDK)
   * @param tempId - Optional client temp ID for optimistic UI tracking
   */
  addInitialUserMessage(
    message: UserMessage,
    uuid: string,
    tempId?: string,
  ): void {
    this.recordApiInput(message, uuid);
    const sdkMessage = withMessageTimestamp({
      type: "user",
      uuid,
      tempId,
      messageMetadata: message.metadata,
      message: {
        role: "user",
        content: providerUserEchoContent(
          this.host.identity.provider,
          formatUserMessageText(message),
          message.images,
        ),
      },
    } as SDKMessage);

    this.host.transcript.replay.append(sdkMessage);
    this.host.lifecycle.emit({ type: "message", message: sdkMessage });
  }

  /**
   * Concatenate multiple UserMessages into one, joined by `--------` separators.
   * Used by interrupt to deliver all queued messages as a single batch.
   */
  concatMessages(
    messages: UserMessage[],
    options?: { interrupted?: boolean; preamble?: string },
  ): UserMessage {
    return concatUserMessages(
      messages.map((message) =>
        message.metadata?.sourceSessionId === this.host.identity.sessionId ||
        isHiddenInjectedMessage(message)
          ? {
              ...message,
              metadata: { ...message.metadata, sourceSessionId: undefined },
            }
          : message,
      ),
      options?.preamble ??
        (options?.interrupted ? INTERRUPT_PREAMBLE : undefined),
    );
  }

  prepareProviderMessage(
    message: UserMessage,
    composeAnchor?: string | null,
  ): UserMessage {
    const prepared = applyComposeAnchor(
      applyTurnTimestamp(
        this.expandEmulatedSlashCommand(message),
        resolveDeferredDelivery(this.options.deferredDelivery).turnTimestamps,
      ),
      composeAnchor,
    );
    return {
      ...prepared,
      mode: prepared.mode ?? this.host.approvals.permissionMode,
    };
  }

  acceptRecapResumeSignal(message: UserMessage): UserMessage {
    if (message.recapResumeHandled === true) {
      return message;
    }

    if (
      !isHiddenInjectedMessage(message) &&
      message.automaticSource === undefined &&
      message.metadata?.serverReceivedAt !== undefined
    ) {
      const receivedAtMs = Date.parse(message.metadata.serverReceivedAt);
      if (
        message.metadata.origin === "user" &&
        (isClaudeProviderName(this.host.identity.provider) ||
          this.host.identity.provider === "codex" ||
          this.host.identity.provider === "codex-oss")
      ) {
        const harness = isClaudeProviderName(this.host.identity.provider)
          ? "claude"
          : "codex";
        void this.host.nativeBinding.settlement.then(
          (providerSessionId) => {
            publishRendezUserTurn({
              projectPath: this.host.identity.projectPath,
              harness,
              sessionId: this.host.identity.sessionId,
              providerSessionId,
              receivedAt: Number.isFinite(receivedAtMs)
                ? receivedAtMs
                : Date.now(),
            });
          },
          () => undefined,
        );
      }
      this._userTurnVersion += 1;
      this.host.resumeRecapsAfterUserTurn();
      this.host.lifecycle.emit({
        type: "user-turn-accepted",
        startedAtMs: Number.isFinite(receivedAtMs) ? receivedAtMs : Date.now(),
      });
    }
    return { ...message, recapResumeHandled: true };
  }

  /**
   * Queue already-expanded provider text. The emitted user echo and the SDK
   * queue entry must be the same logical turn so live SSE and later transcript
   * catch-up deduplicate cleanly.
   */
  queuePreparedMessage(
    providerMessage: UserMessage,
    options?: { allowSteer?: boolean },
  ): InputDeliveryResult {
    const inputError =
      this.host.admission.rejectionError() ??
      this.host.configurationHold.reason;
    if (inputError) {
      this.settleNote(providerMessage, false);
      return { success: false, error: inputError };
    }

    const messageWithUuid = providerInput(
      providerMessage,
      this.host.approvals.permissionMode,
    );
    const { uuid } = messageWithUuid;

    // Build content that matches what the SDK will write to JSONL.
    // This ensures SSE/history messages can be deduplicated against JSONL.
    const text = formatUserMessageText(providerMessage);
    const content = providerUserEchoContent(
      this.host.identity.provider,
      text,
      providerMessage.images,
    );

    const sdkMessage = withMessageTimestamp({
      type: "user",
      uuid,
      tempId: providerMessage.tempId,
      // Carry every bundled chunk id so the client clears all delivered queued
      // chips by identity (a merged turn keeps only first.tempId otherwise).
      ...(providerMessage.tempIds?.length
        ? { tempIds: providerMessage.tempIds }
        : {}),
      messageMetadata: providerMessage.metadata,
      message: { role: "user", content },
    } as SDKMessage);

    // YA-injected control messages (e.g. the `/compact` we queue for
    // compaction) carry no user echo — native auto-compaction shows none.
    const hidden = isHiddenInjectedMessage(providerMessage);
    // If provider supports in-turn steering, prefer that over queue-after-turn behavior.
    const steerFn =
      this.host.lifecycle.state.type === "in-turn" &&
      options?.allowSteer !== false
        ? this.options.steerFn
        : null;
    if (steerFn && !hidden)
      this.host.transcript.publishInputPlacement(
        this.host.transcript.inputOrder.steerSent(uuid),
      );
    // Add to history for SSE replay to late-joining clients.
    // The client-side deduplication (mergeSSEMessage, mergeJSONLMessages) handles
    // any duplicates when JSONL is later fetched. This is especially important
    // for the two-phase flow (createSession + queueMessage) where the client
    // may connect before the JSONL is written.
    if (!hidden && shouldEmitMessage(sdkMessage)) {
      // Check for duplicates before adding
      // This prevents duplicates if the provider echoes the message back with the same UUID
      const isDuplicate = this.host.transcript.replay
        .messages()
        .some((m) => m.uuid && m.uuid === sdkMessage.uuid);
      if (!isDuplicate) {
        this.host.transcript.replay.append(sdkMessage);
      }
    }

    // Emit to current SSE subscribers so other clients see it immediately
    // Include the session ID so client can associate it correctly
    // The provider will echo this message back, but if we ensure UUIDs match,
    // the client will merge them.
    if (!hidden && shouldEmitMessage(sdkMessage)) {
      this.host.lifecycle.emit({
        type: "message",
        message: { ...sdkMessage, session_id: this.host.identity.sessionId },
      });
    }

    if (steerFn) {
      if (!hidden && shouldEmitMessage(sdkMessage))
        this.host.transcript.publishInputPlacement(
          this.host.transcript.inputOrder.retain(uuid, sdkMessage),
        );
      const steerMessage: UserMessage = {
        ...messageWithUuid,
        // Mirror MessageQueue's attachment expansion for steer payloads.
        text,
        attachments: undefined,
      };
      void this.sendSteer(steerFn, steerMessage, messageWithUuid, uuid).catch(
        (error) =>
          this.logSteerFailure(
            "process_steer_settle_failed",
            error,
            "Could not deliver queued work after a steer",
          ),
      );
      this.recordApiInput(messageWithUuid, uuid);
      return { success: true, position: 0 };
    }

    // Transition to running if we were idle
    if (this.host.lifecycle.state.type === "idle") {
      this.host.lifecycle.transitionToInTurnForWake("user-message");
    }
    // Pass message with UUID so SDK uses the same UUID we emitted via SSE
    const position = this.pushInput(messageWithUuid);
    // A queue that cannot say when it is read counts as read.
    if (!this.host.messageQueue.subscribeYielded)
      this.settleNote(messageWithUuid, true);
    this.recordApiInput(messageWithUuid, uuid);
    return { success: true, position };
  }

  settleNote({ heldNote }: UserMessage, read: boolean): void {
    if (!heldNote) return;
    if (this.heldNote?.id === heldNote.id) {
      this.heldNote = undefined;
      this.behindNote = undefined;
    }
    this.options.noteSettledFn?.(
      this.host.identity.sessionId,
      heldNote.id,
      read,
    );
  }

  /**
   * Cancel a self-sent steering message that YA has accepted but the provider
   * has not consumed yet. Messages it was joined with are queued again.
   */
  cancelUnconfirmedSteerMessage(
    tempId: string,
    options?: CancelSteerOptions,
  ): boolean {
    const removed = this.host.messageQueue.removeByTempId(tempId);
    if (!removed.length) return false;
    for (const message of removed) this.settleNote(message, false);
    const apiInputs = removed.flatMap(apiInputIds);
    for (const id of apiInputs) this.acceptedApiInputs.delete(id);
    const restored = removed.flatMap((turn) =>
      this.host.restoreJoinedInput(turn, tempId, options),
    );
    for (const message of restored)
      this.notifyApiInputPushRejected(message, "Queued again", true);
    const requeued = new Set(restored.flatMap(apiInputIds));
    for (const id of apiInputs) {
      if (requeued.has(id)) continue;
      for (const listener of Array.from(this.apiInputCancelled)) {
        try {
          listener(id);
        } catch {
          /* Cancellation must release all observers. */
        }
      }
    }

    const echoed = this.host.transcript
      .getMessageHistory()
      .filter((message) => hasTempId(message, tempId));
    this.host.transcript.replay.remove(echoed);
    const ids = [...removed, ...echoed].flatMap(({ uuid }) => uuid ?? []);
    for (const id of ids) this.host.transcript.inputOrder.forget(id);
    this.host.lifecycle.emit({
      type: "inputs-cancelled",
      ids: [...new Set(ids)],
    });
    this.steerHandoff.dequeued(removed);
    this.host.releaseHeldTurnBoundary();
    this.host.observeSteerSettled();
    return true;
  }

  observeApiInputCancelled(listener: (id: string) => void): () => void {
    this.apiInputCancelled.add(listener);
    return () => {
      this.apiInputCancelled.delete(listener);
    };
  }

  observeApiInputPushRejected(
    listener: (id: string, error: string, requeued: boolean) => void,
  ): () => void {
    this.apiInputPushRejected.add(listener);
    return () => {
      this.apiInputPushRejected.delete(listener);
    };
  }

  /**
   * Undo optimistic local state when a remote worker rejects a pushed input. The
   * caller restores the input before it releases a turn end held for it.
   */
  revertRejectedPush(message: UserMessage): void {
    this.settleNote(message, false);
    this.steerHandoff.dequeued([message]);
    for (const id of apiInputIds(message)) {
      this.acceptedApiInputs.delete(id);
    }
    const echoed = this.host.transcript
      .getMessageHistory()
      .filter(
        (candidate) =>
          (message.uuid && candidate.uuid === message.uuid) ||
          (message.tempId && hasTempId(candidate, message.tempId)),
      );
    if (echoed.length > 0) {
      this.host.transcript.replay.remove(echoed);
      const ids = [
        ...(message.uuid ? [message.uuid] : []),
        ...echoed.flatMap(({ uuid }) => uuid ?? []),
      ];
      for (const id of ids) this.host.transcript.inputOrder.forget(id);
      this.host.lifecycle.emit({
        type: "inputs-cancelled",
        ids: [...new Set(ids)],
      });
    }
  }

  notifyApiInputPushRejected(
    message: UserMessage,
    error: string,
    requeued: boolean,
  ): void {
    for (const id of apiInputIds(message)) {
      for (const listener of Array.from(this.apiInputPushRejected)) {
        try {
          listener(id, error, requeued);
        } catch {
          /* Rejection must release all observers. */
        }
      }
    }
  }

  hasAcceptedApiInput(id: string) {
    return this.acceptedApiInputs.has(id);
  }

  /** Native input consumption, distinct from YA's optimistic user echo. */
  hasConsumedApiInput(id: string): boolean {
    return this.host.messageQueue.hasYieldedApiInput?.(id) ?? false;
  }

  observeApiInputConsumed(listener: (id: string) => void): () => void {
    return (
      this.host.messageQueue.subscribeYielded?.((messages) => {
        for (const message of messages) {
          for (const id of apiInputIds(message)) listener(id);
        }
      }) ?? (() => {})
    );
  }

  private recordApiInput(message: UserMessage, uuid: string) {
    const ids = apiInputIds({ ...message, uuid: message.uuid ?? uuid });
    for (const id of ids) {
      this.acceptedApiInputs.add(id);
      while (this.acceptedApiInputs.size > 512)
        this.acceptedApiInputs.delete(
          this.acceptedApiInputs.values().next().value!,
        );
    }
  }

  private emitNonHumanUserTurn(message: UserMessage, uuid: string): void {
    const turn = buildNonHumanUserTurn(
      this.host.identity.sessionId,
      message,
      uuid,
      isHiddenInjectedMessage(message),
    );
    if (turn) this.host.lifecycle.emit({ type: "non-human-user-turn", turn });
  }

  private expandEmulatedSlashCommand(message: UserMessage): UserMessage {
    const commands = this.host.commands.cached;
    const expanded = expandSlashCommandEmulation(message, commands);
    // Input about to be refused must not use up what the session is owed.
    if (!this.options.prepareInputFn || this.host.admission.rejectionError())
      return expanded;
    const prepared = this.options.prepareInputFn(
      this.host.identity.sessionId,
      expanded,
      commands,
    );
    if (prepared.heldNote) this.heldNote = prepared.heldNote;
    return prepared;
  }

  private pushInput(message: UserMessage, isSteer = false): number {
    if (message.heldNote) this.behindNote = new Set();
    else if (message.uuid) this.behindNote?.add(message.uuid);
    this.steerHandoff.enqueued(message, isSteer);
    try {
      const position = this.host.messageQueue.push(message);
      // A queue that cannot say when it is read counts as read.
      if (!this.host.messageQueue.subscribeYielded)
        this.steerHandoff.taken([message]);
      return position;
    } catch (error) {
      this.steerHandoff.dequeued([message]);
      throw error;
    }
  }

  /** Offers a steer to the running turn; a refused one is the next turn. */
  private async sendSteer(
    steerFn: NonNullable<ProcessInputOptions["steerFn"]>,
    steerMessage: UserMessage,
    message: UserMessage,
    uuid: string,
  ): Promise<void> {
    const viaQueue = this.steersThroughQueue;
    if (viaQueue) this.steerHandoff.enqueued(message, true);
    else this.steerHandoff.offered(uuid);
    const steered = await this.offerSteer(steerFn, steerMessage);
    this.steerHandoff.answered(uuid);
    if (!steered) {
      if (viaQueue) this.steerHandoff.dequeued([message]);
      this.queueRefusedSteer(message);
    } else if (!this.options.steerUsesMessageQueue) {
      this.settleNote(message, true);
      this.emitNonHumanUserTurn(message, uuid);
    }
    this.host.releaseHeldTurnBoundary();
    this.host.observeSteerSettled();
  }

  private async offerSteer(
    steerFn: NonNullable<ProcessInputOptions["steerFn"]>,
    message: UserMessage,
  ): Promise<boolean> {
    try {
      return await steerFn(message);
    } catch (error) {
      this.logSteerFailure(
        "process_steer_failed",
        error,
        "Steer failed; falling back to queued message",
      );
      return false;
    }
  }

  private queueRefusedSteer(message: UserMessage): void {
    try {
      const inputError = this.host.admission.rejectionError();
      if (inputError) throw new Error(inputError);
      this.pushInput(message, true);
    } catch (error) {
      this.logSteerFailure(
        "process_steer_not_queued",
        error,
        "The provider's queue did not take a refused steer",
      );
      this.host.restoreRefusedInput(
        message,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private logSteerFailure(event: string, error: unknown, text: string): void {
    getLogger().warn(
      {
        event,
        sessionId: this.host.identity.sessionId,
        processId: this.host.identity.id,
        provider: this.host.identity.provider,
        error: error instanceof Error ? error.message : String(error),
      },
      text,
    );
  }
}
