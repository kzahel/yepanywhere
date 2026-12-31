import { z } from "zod";
import type { WorkerAsk } from "./workerQuestions";

/** A reply to another session that the page's composer holds. */
export interface WorkerReply {
  ask: WorkerAsk;
  questionId: string;
  /** The boss's draft it replaced, which comes back after it. */
  held: string;
}

const schema = z.object({
  ask: z.object({
    sessionId: z.string(),
    projectId: z.string(),
    sessionTitle: z.string().optional(),
    pointer: z.templateLiteral([z.enum(["ask", "request"]), "=", z.string()]),
    question: z.string(),
    request: z
      .object({ id: z.string(), key: z.string(), multiSelect: z.boolean() })
      .optional(),
  }),
  questionId: z.string(),
  held: z.string(),
});

const keyFor = (sourceKey: string, sessionId: string) =>
  `yep-worker-reply:${sourceKey}:${sessionId}`;

/** Kept in this browser, so that a reload neither loses a draft nor sends the
 * reply to the boss. */
export function readWorkerReply(
  sourceKey: string,
  sessionId: string,
): WorkerReply | null {
  try {
    const raw = localStorage.getItem(keyFor(sourceKey, sessionId));
    const parsed = raw ? schema.safeParse(JSON.parse(raw)) : undefined;
    return parsed?.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeWorkerReply(
  sourceKey: string,
  sessionId: string,
  reply: WorkerReply | null,
): void {
  try {
    const key = keyFor(sourceKey, sessionId);
    if (reply) localStorage.setItem(key, JSON.stringify(reply));
    else localStorage.removeItem(key);
  } catch {
    /* The reply still works until the page is left. */
  }
}
