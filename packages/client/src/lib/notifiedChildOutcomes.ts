import type { ProviderChildStatus } from "@yep-anywhere/shared/provider-child-status";
import {
  isTaskNotificationMessage,
  parseTaskNotification,
} from "@yep-anywhere/shared/transcript/parseTaskNotification";
import { canonicalizeToolName } from "@yep-anywhere/shared/transcript/toolNames";
import type { ContentBlock, Message } from "../types";

/** How a background child's last run ended, as Claude told its parent. */
export interface NotifiedOutcome {
  status: ProviderChildStatus;
  atMs: number;
  /** The call that the notification names. */
  toolUseId: string;
  /** What that call did to the child; absent for any other task. */
  run?: "launched" | "messaged";
}

const STATUSES: ReadonlyMap<string | undefined, ProviderChildStatus> = new Map([
  ["completed", "completed"],
  ["failed", "failed"],
  ["killed", "interrupted"],
  ["stopped", "interrupted"],
]);

interface Facts {
  notified?: NotifiedOutcome & { childId: string };
  launches: string[];
  /** Calls that message a child, which gives an ended one another run. */
  messaged: Array<{ toolUseId: string; childId: string; atMs: number }>;
}

const NOTHING: Facts = { launches: [], messaged: [] };
/** Messages are immutable, so each is read once however often the list grows. */
const read = new WeakMap<Message, Facts>();

function readFacts(message: Message): Facts {
  const content = message.message?.content ?? message.content;
  const atMs = Date.parse(String(message.timestamp));
  if (typeof content === "string") {
    if (!isTaskNotificationMessage(message)) return NOTHING;
    const { taskId, toolUseId, status } = parseTaskNotification(content);
    const outcome = STATUSES.get(status);
    return taskId && toolUseId && outcome && Number.isFinite(atMs)
      ? {
          ...NOTHING,
          notified: { childId: taskId, toolUseId, status: outcome, atMs },
        }
      : NOTHING;
  }
  if (!Array.isArray(content)) return NOTHING;
  const facts: Facts = { launches: [], messaged: [] };
  for (const { type, id, name = "", input } of content as ContentBlock[]) {
    if (type !== "tool_use" || !id) continue;
    if (canonicalizeToolName(name) === "Task") facts.launches.push(id);
    const childId =
      name === "SendMessage" && (input as { to?: unknown } | undefined)?.to;
    if (typeof childId === "string")
      facts.messaged.push({ toolUseId: id, childId, atMs });
  }
  return facts.launches.length || facts.messaged.length ? facts : NOTHING;
}

/**
 * The saved outcome of each task's last run, by task id. The latest
 * notification counts, wherever it stands in the list, and none does once the
 * parent has messaged the child again.
 */
export function notifiedChildOutcomes(
  messages: readonly Message[],
): ReadonlyMap<string, NotifiedOutcome> {
  const latest = new Map<string, NonNullable<Facts["notified"]>>();
  const launches = new Set<string>();
  const messaged = new Map<string, string>();
  const messagedAt = new Map<string, number>();
  for (const message of messages) {
    let facts = read.get(message);
    if (!facts) {
      facts = readFacts(message);
      read.set(message, facts);
    }
    if (facts === NOTHING) continue;
    const { notified } = facts;
    const known = notified && latest.get(notified.childId);
    if (notified && !(known && known.atMs > notified.atMs))
      latest.set(notified.childId, notified);
    for (const id of facts.launches) launches.add(id);
    for (const { toolUseId, childId, atMs } of facts.messaged) {
      messaged.set(toolUseId, childId);
      if (atMs > (messagedAt.get(childId) ?? 0)) messagedAt.set(childId, atMs);
    }
  }
  const outcomes = new Map<string, NotifiedOutcome>();
  for (const [childId, { toolUseId, status, atMs }] of latest) {
    if ((messagedAt.get(childId) ?? 0) > atMs) continue;
    const run = launches.has(toolUseId)
      ? "launched"
      : messaged.get(toolUseId) === childId
        ? "messaged"
        : undefined;
    outcomes.set(childId, { status, atMs, toolUseId, run });
  }
  return outcomes;
}
