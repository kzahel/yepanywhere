/** What a forward read of a saved conversation takes and returns. */

export type ConversationRow = {
  /** Index into the batch's paths. */
  segment: number;
  /** Line in that file, from 1. */
  line: number;
} & (
  | {
      kind: "message";
      role: "user" | "assistant";
      id: string;
      timestamp?: string;
      text: string;
    }
  | { kind: "tool"; name: string }
  | { kind: "compaction"; timestamp?: string; summary?: string }
);

export interface ConversationRowQuery {
  cursor?: string;
  signal: AbortSignal;
}
export interface ConversationRowBatch {
  rows: ConversationRow[];
  /** The files the lines are in: a fork's ancestors, then its own. */
  paths: string[];
  cursor: string;
  /** Rows returned for earlier cursors are void. */
  restarted: boolean;
  /** Every finished record has been read. */
  done: boolean;
  /** The last record is still being written. */
  unfinished: boolean;
  /** A record has been skipped as damaged or too long. */
  skipped: boolean;
}
