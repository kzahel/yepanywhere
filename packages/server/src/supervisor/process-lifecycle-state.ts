import type {
  ProviderName,
  SessionWakeReason,
  SessionWakeReasonSnapshot,
  UrlProjectId,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { SDKMessage } from "../sdk/types.js";
import {
  getSdkMessageSubtype,
  isProviderWorkWakeMessage,
} from "./provider-message-classification.js";
import type { ProcessEvent, ProcessState } from "./types.js";

type Listener = (event: ProcessEvent) => void | Promise<void>;

/** What names one live process in its events and log records. */
export interface ProcessIdentity {
  readonly id: string;
  readonly sessionId: string;
  readonly projectId: UrlProjectId;
  readonly projectPath: string;
  readonly provider: ProviderName;
}

/** Work the owner does around each published state change. */
export interface ProcessStateObserver {
  beforePublish(state: ProcessState): void;
  afterPublish(state: ProcessState): void;
}

/**
 * One process's state machine value and its event subscribers. Every state
 * change goes through `setState`, so the owner's timers and the published
 * event never disagree about the current state.
 */
export class ProcessLifecycleState {
  private current: ProcessState;
  private readonly listeners = new Set<Listener>();
  private stateChangedAt: Date;
  private wakeReason: SessionWakeReasonSnapshot | null = null;

  constructor(
    private readonly identity: ProcessIdentity,
    initialState: ProcessState,
    startedAt: Date,
    private readonly observer: ProcessStateObserver,
  ) {
    this.current = initialState;
    this.stateChangedAt = startedAt;
  }

  get state(): ProcessState {
    return this.current;
  }

  get isTerminated(): boolean {
    return this.current.type === "terminated";
  }

  /** Timestamp of the last state transition. */
  get lastStateChangeTime(): Date {
    return this.stateChangedAt;
  }

  get lastWakeReason(): SessionWakeReasonSnapshot | null {
    return this.wakeReason;
  }

  clearListeners(): void {
    this.listeners.clear();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setState(state: ProcessState): void {
    this.current = state;
    this.stateChangedAt = new Date();
    this.observer.beforePublish(state);
    this.emit({ type: "state-change", state });
    this.observer.afterPublish(state);
  }

  private recordWakeReason(
    reason: SessionWakeReason,
    message?: SDKMessage,
    at = new Date(),
  ): void {
    this.wakeReason = {
      at: at.toISOString(),
      fromState: this.current.type,
      reason,
      ...(message ? { messageType: message.type } : {}),
      ...(message && getSdkMessageSubtype(message)
        ? { messageSubtype: getSdkMessageSubtype(message) }
        : {}),
    };
  }

  transitionToInTurnForWake(
    reason: SessionWakeReason,
    message?: SDKMessage,
    at?: Date,
  ): void {
    if (this.current.type === "in-turn") {
      return;
    }
    this.recordWakeReason(reason, message, at);
    this.setState({ type: "in-turn" });
  }

  promoteIdleForProviderWork(message: SDKMessage, receivedAt: Date): void {
    if (this.current.type !== "idle" || !isProviderWorkWakeMessage(message)) {
      return;
    }
    this.transitionToInTurnForWake(
      "provider-message-after-idle",
      message,
      receivedAt,
    );
  }

  emit(event: ProcessEvent): void {
    if (event.type === "state-change") {
      getLogger().debug(
        {
          component: "process",
          sessionId: this.identity.sessionId,
          eventType: "state-change",
          listenerCount: this.listeners.size,
          newState: event.state.type,
        },
        `Emitting state-change to ${this.listeners.size} listeners`,
      );
    }
    for (const listener of this.listeners) {
      try {
        void Promise.resolve(listener(event)).catch((error: unknown) => {
          this.logListenerError(event, error);
        });
      } catch (error) {
        this.logListenerError(event, error);
      }
    }
  }

  private logListenerError(event: ProcessEvent, error: unknown): void {
    getLogger().warn(
      {
        event: "process_listener_error",
        sessionId: this.identity.sessionId,
        processId: this.identity.id,
        projectId: this.identity.projectId,
        provider: this.identity.provider,
        emittedEventType: event.type,
        error: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      },
      "Process listener failed",
    );
  }
}
