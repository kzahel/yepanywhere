import type { SessionContentDiagnostic } from "@yep-anywhere/shared";
import type { VisibleMessageText } from "./message-text.js";
import type { AppendSourceSegment } from "./transcript-append-source.js";

/** What a forward read of a transcript for issue text takes and returns. */

export interface IssueReadSegment extends AppendSourceSegment {
  /** Identify this segment's Codex records by their ordinal, not their offset. */
  ordinal?: boolean;
}

export interface IssueReadOptions {
  cursor?: string;
  signal: AbortSignal;
  maxRecords?: number;
  /** Also return `questions`, which only issue capture reads. */
  questions?: boolean;
}

export interface IssueTextBatch {
  messages: VisibleMessageText[];
  /** Questions put to the user through a tool; see `toolQuestionTexts`. */
  questions?: VisibleMessageText[];
  cursor: string;
  done: boolean;
  partial: boolean;
  bytesRead: number;
  /** Cumulative malformed/oversized records, excluding an unfinished live tail. */
  recordErrors?: boolean;
  restarted?: boolean;
  diagnostics?: SessionContentDiagnostic[];
}
