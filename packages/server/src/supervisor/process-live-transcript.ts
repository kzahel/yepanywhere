import { randomUUID } from "node:crypto";
import type {
  DurableLocalCommandMessage,
  DurableRecapMessage,
} from "@yep-anywhere/shared";
import type { SDKMessage } from "../sdk/types.js";
import { toDurableRecapMessage } from "../sessions/recap-overlays.js";
import { InputOrder, type InputPlacement } from "./input-order.js";
import { type LocalNotice, buildLocalNoticeMessage } from "./local-notice.js";
import { withMessageTimestamp } from "./message-timestamp.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import { ReplayBuffer } from "./replay-buffer.js";

/**
 * The part of a session's transcript only the live process holds: replayable
 * rows, where the provider took each input, the text now streaming, and the
 * rows YA itself adds.
 */
export class ProcessLiveTranscript {
  readonly replay = new ReplayBuffer();

  /** Retained steer echoes, and where the provider took each input. */
  readonly inputOrder: InputOrder;

  /** Accumulated streaming text for catch-up when clients connect mid-stream */
  private _streamingText = "";

  /** Message ID for current streaming response */
  private _streamingMessageId: string | null = null;

  /** Preserve provider/notice ordering while a local notice is saved. */
  localNoticePublication: Promise<void> | null = null;

  constructor(
    private readonly identity: ProcessIdentity,
    private readonly lifecycle: Pick<ProcessLifecycleState, "emit">,
    reportsTakenInputs: () => boolean,
  ) {
    this.inputOrder = new InputOrder(reportsTakenInputs);
  }

  get streamingText(): string {
    return this._streamingText;
  }

  publishInputPlacement(ids: string[]): void {
    if (ids.length > 0) this.lifecycle.emit({ type: "inputs-placed", ids });
  }

  releaseActiveSteerEchoes(): void {
    const buffered = this.replay.messages();
    for (const message of this.inputOrder.expiredSteerEchoes(buffered))
      this.replay.append(message);
    this.inputOrder.steerEchoes.clear();
    this.publishInputPlacement(this.inputOrder.turnEnded(this.replay.cursor));
  }

  /**
   * Publish a YA local notice row into the live transcript, after the latest
   * turn content (or the message still streaming). Publications run one at a
   * time in call order, and a notice with `persist` is shown only once
   * persisted, so a reload never shows less than the live view did.
   */
  async publishLocalNotice(
    notice: LocalNotice,
    persist?: (message: DurableLocalCommandMessage) => Promise<void>,
  ): Promise<DurableLocalCommandMessage> {
    const previousPublication = this.localNoticePublication;
    let releasePublication!: () => void;
    const publication = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    this.localNoticePublication = publication;
    if (previousPublication !== null) await previousPublication;
    try {
      const placementAfterMessageId =
        this._streamingMessageId ??
        this.getMessageHistory()
          .reverse()
          .find(
            (message) =>
              typeof message.uuid === "string" &&
              !message.isSynthetic &&
              (message.type === "assistant" || message.type === "user"),
          )?.uuid;
      const message = buildLocalNoticeMessage(
        notice,
        this.identity.sessionId,
        placementAfterMessageId,
      );
      await persist?.(message);
      this.replay.append(message as SDKMessage);
      this.lifecycle.emit({ type: "message", message: message as SDKMessage });
      return message;
    } finally {
      releasePublication();
      if (this.localNoticePublication === publication)
        this.localNoticePublication = null;
    }
  }

  /**
   * Get recent message history for SSE replay.
   *
   * Ordinary messages remain available for 15-30 seconds. In-turn steer
   * echoes remain available through the provider turn so a reconnect cannot
   * lose an accepted user message before its durable row exists.
   */
  getMessageHistory(): SDKMessage[] {
    const buffered = this.replay.messages();
    return [...this.inputOrder.expiredSteerEchoes(buffered), ...buffered];
  }

  /** `getMessageHistory()` with each input where the provider took it. */
  getInputOrderedHistory(): SDKMessage[] {
    return this.inputOrder.arrange(
      this.getMessageHistory(),
      (message) => this.getReplaySeq(message) ?? 0,
    );
  }

  /** Where an input's echo belongs; undefined leaves it where it was sent. */
  getInputPlacement(id: string): InputPlacement | undefined {
    return this.inputOrder.placement(id);
  }

  /** Replay position of a `getMessageHistory()` entry, if it was buffered. */
  getReplaySeq(message: SDKMessage): number | undefined {
    return this.replay.positionOf(message);
  }

  /** Replay position of the most recently buffered message (0 before any). */
  getReplayCursor(): number {
    return this.replay.cursor;
  }

  /**
   * Get accumulated streaming text for catch-up when clients connect mid-stream.
   * Returns the message ID and accumulated text, or null if not streaming.
   */
  getStreamingContent(): { messageId: string; text: string } | null {
    if (!this._streamingMessageId || !this._streamingText) {
      return null;
    }
    return {
      messageId: this._streamingMessageId,
      text: this._streamingText,
    };
  }

  /**
   * Keep catch-up text current: append native deltas or replace snapshots.
   * Called by subscriptions while processing provider messages.
   */
  accumulateStreamingText(
    messageId: string,
    text: string,
    mode: "delta" | "snapshot" = "delta",
  ): void {
    if (mode === "snapshot" || this._streamingMessageId !== messageId) {
      // A snapshot contains the whole message, including its previous prefix.
      this._streamingMessageId = messageId;
      this._streamingText = text;
    } else {
      this._streamingText += text;
    }
  }

  /**
   * Clear streaming text accumulator (called when stream ends).
   */
  clearStreamingText(): void {
    this._streamingText = "";
    this._streamingMessageId = null;
  }

  /**
   * Emit a synthetic system message (no provider involvement) into the
   * session's broadcast stream. Used for YA-side recaps so they reach SSE
   * subscribers via the same path as provider-emitted messages, without
   * touching the underlying JSONL transcript.
   */
  emitSyntheticSystemMessage(
    subtype: "away_summary",
    content: string,
  ): DurableRecapMessage {
    const synthetic = withMessageTimestamp<SDKMessage>({
      type: "system",
      subtype,
      content,
      session_id: this.identity.sessionId,
      uuid: randomUUID(),
      isMeta: false,
      isSynthetic: true,
    });
    this.replay.append(synthetic);
    this.lifecycle.emit({ type: "message", message: synthetic });
    const durable = toDurableRecapMessage(synthetic, "ya-synthetic");
    if (!durable) {
      throw new Error("failed to create durable synthetic recap message");
    }
    return durable;
  }
}
