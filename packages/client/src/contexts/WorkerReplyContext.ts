import { createContext } from "react";
import type { WorkerAsk } from "../lib/workerQuestions";

/**
 * Turns the page's composer into a reply to a session under this boss, for the
 * question card with this id. Null where the composer cannot take one now.
 */
export const WorkerReplyContext = createContext<
  ((ask: WorkerAsk, questionId: string) => void) | null
>(null);
