/**
 * Turn-scoped Codex notifications that were queued before the turn they reach
 * started: which to suppress, and when to adopt a provider-announced turn id.
 */

import type { CodexAppServerClient } from "./codex-app-server-client.js";
import type { JsonRpcNotification } from "./codex-json-rpc.js";
import { log } from "./codex-log.js";
import type { CodexTurnRuntimeState } from "./codex-session-state.js";
import type { CodexThreadTurn } from "./codex-thread-params.js";

type CodexNotificationReceipt = NonNullable<
  ReturnType<CodexAppServerClient["getNotificationReceipt"]>
>;

/** The turn whose notifications are being read, as its consumer started it. */
interface CodexConsumedTurn {
  readonly sessionId: string;
  readonly turn: CodexThreadTurn;
  /** Receipts up to this sequence were queued before the turn started. */
  readonly notificationBarrierSequence: number;
  readonly runtimeState: CodexTurnRuntimeState;
}

function getCodexNotificationTurnStartedAt(
  notification: JsonRpcNotification,
): number | null {
  if (
    (notification.method !== "turn/started" &&
      notification.method !== "turn/completed") ||
    !notification.params ||
    typeof notification.params !== "object"
  ) {
    return null;
  }
  const turn = (notification.params as Record<string, unknown>).turn;
  if (!turn || typeof turn !== "object") return null;
  const startedAt = (turn as Record<string, unknown>).startedAt;
  return typeof startedAt === "number" && Number.isFinite(startedAt)
    ? startedAt
    : null;
}

/** Suppresses notifications of earlier turns and reports them as one batch. */
export class StaleTurnNotifications {
  private suppressed: {
    count: number;
    firstSequence: number;
    lastSequence: number;
    firstTurnId: string;
    lastTurnId: string;
    firstMethod: string;
    lastMethod: string;
    firstStartedAt: number | null;
    lastStartedAt: number | null;
    maxQueueAgeMs: number;
    maxQueuedAhead: number;
  } | null = null;

  constructor(private readonly consumed: CodexConsumedTurn) {}

  /** Whether the notification belongs to an earlier turn; records it if so. */
  suppress(
    notification: JsonRpcNotification,
    receipt: CodexNotificationReceipt | null,
    observedTurnId: string | null,
    activeTurnId: string,
  ): boolean {
    if (
      !observedTurnId ||
      observedTurnId === activeTurnId ||
      receipt === null ||
      receipt.sequence > this.consumed.notificationBarrierSequence
    )
      return false;
    // thread/resume normally replays the last turn's usage. It is not
    // stale live activity and needs no warning or active-id repair.
    if (notification.method === "thread/tokenUsage/updated") return true;
    const queueAgeMs = Math.max(0, Date.now() - receipt.receivedAtMs);
    const startedAt = getCodexNotificationTurnStartedAt(notification);
    const suppressed = this.suppressed;
    if (suppressed) {
      suppressed.count += 1;
      suppressed.lastSequence = receipt.sequence;
      suppressed.lastTurnId = observedTurnId;
      suppressed.lastMethod = notification.method;
      suppressed.lastStartedAt = startedAt;
      suppressed.maxQueueAgeMs = Math.max(suppressed.maxQueueAgeMs, queueAgeMs);
      suppressed.maxQueuedAhead = Math.max(
        suppressed.maxQueuedAhead,
        receipt.queuedAhead,
      );
    } else {
      this.suppressed = {
        count: 1,
        firstSequence: receipt.sequence,
        lastSequence: receipt.sequence,
        firstTurnId: observedTurnId,
        lastTurnId: observedTurnId,
        firstMethod: notification.method,
        lastMethod: notification.method,
        firstStartedAt: startedAt,
        lastStartedAt: startedAt,
        maxQueueAgeMs: queueAgeMs,
        maxQueuedAhead: receipt.queuedAhead,
      };
    }
    return true;
  }

  /** Logs the batch suppressed so far, if any, and starts a new one. */
  report(reason: string): void {
    if (!this.suppressed) return;
    const { sessionId, turn, notificationBarrierSequence, runtimeState } =
      this.consumed;
    log.warn(
      {
        sessionId,
        expectedTurnId: runtimeState.activeTurnId ?? turn.id,
        expectedTurnStartedAt: turn.startedAt,
        notificationBarrierSequence,
        ...this.suppressed,
        reason,
      },
      "Suppressed stale Codex notifications queued before turn start",
    );
    this.suppressed = null;
  }
}

/**
 * Follow a live notification that names another turn. Resume replays token
 * usage for the last persisted turn, possibly after turn/start's receipt
 * barrier. Usage attribution is not an active-turn announcement; adopting its
 * id retargets live controls.
 */
export function adoptObservedTurnId(
  { sessionId, notificationBarrierSequence, runtimeState }: CodexConsumedTurn,
  notification: JsonRpcNotification,
  receipt: CodexNotificationReceipt | null,
  observedTurnId: string | null,
): void {
  if (
    !observedTurnId ||
    observedTurnId === runtimeState.activeTurnId ||
    notification.method === "thread/tokenUsage/updated"
  )
    return;
  log.warn(
    {
      sessionId,
      expectedTurnId: runtimeState.activeTurnId,
      actualTurnId: observedTurnId,
      notificationMethod: notification.method,
      notificationBarrierSequence,
      notificationReceiptSequence: receipt?.sequence ?? null,
      notificationQueueAgeMs: receipt
        ? Math.max(0, Date.now() - receipt.receivedAtMs)
        : null,
      notificationQueuedAhead: receipt?.queuedAhead ?? null,
      notificationSource: receipt?.source ?? null,
      notificationTurnStartedAt:
        getCodexNotificationTurnStartedAt(notification),
    },
    "Resynchronized Codex turn id from provider notification",
  );
  runtimeState.activeTurnId = observedTurnId;
}
