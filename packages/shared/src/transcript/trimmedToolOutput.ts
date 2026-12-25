export interface ToolOutputFacts {
  sessionId?: string;
  cellId?: string;
  launchId?: string;
  launchIsSession?: boolean;
  exited?: boolean;
}

/**
 * What Conversation View reads from a tool result body, recorded on the
 * `tool_result` block (`_trimmedOutput`) when that body is trimmed. A consumer
 * must report these instead of measuring the text left in the block; an absent
 * fact means the complete body did not state it.
 */
export interface TrimmedToolOutput extends ToolOutputFacts {
  /** Non-blank output lines. */
  lineCount?: number;
  /** Matches in a content-mode search result. */
  matchCount?: number;
  /** Local app links the session offers, where each first and last appears. */
  appUrls?: string[];
  /** Runtime stated only by the shell output envelope. */
  wallTime?: string;
}
