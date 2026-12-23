import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import {
  isTaskNotificationMessage,
  parseTaskNotification,
} from "@yep-anywhere/shared/transcript/parseTaskNotification";
import type { Message } from "../types";

/** How a background child ended, as Claude told its parent. */
export interface NotifiedOutcome {
  status: ProviderChildStatus;
  atMs: number;
}

const STATUSES: ReadonlyMap<string | undefined, ProviderChildStatus> = new Map([
  ["completed", "completed"],
  ["failed", "failed"],
  ["killed", "interrupted"],
  ["stopped", "interrupted"],
]);

type Notified = (NotifiedOutcome & { childId: string }) | null;

/** Messages are immutable, so each is read once however often the list grows. */
const parsed = new WeakMap<Message, Notified>();

function readNotification(message: Message): Notified {
  if (!isTaskNotificationMessage(message)) return null;
  const content = message.message?.content ?? message.content;
  if (typeof content !== "string") return null;
  const { taskId, toolUseId, status } = parseTaskNotification(content);
  const outcome = STATUSES.get(status);
  const atMs = Date.parse(String(message.timestamp));
  // A shell's task has a call id too; only a child's id is ever looked up.
  return taskId && toolUseId && outcome && Number.isFinite(atMs)
    ? { childId: taskId, status: outcome, atMs }
    : null;
}

/** The latest saved outcome of each background task, by task id. */
export function notifiedChildOutcomes(
  messages: readonly Message[],
): ReadonlyMap<string, NotifiedOutcome> {
  const outcomes = new Map<string, NotifiedOutcome>();
  for (const message of messages) {
    let notified = parsed.get(message);
    if (notified === undefined) {
      notified = readNotification(message);
      parsed.set(message, notified);
    }
    if (notified) outcomes.set(notified.childId, notified);
  }
  return outcomes;
}
