export interface UserExcerpt {
  createdAt: string | null;
  text: string;
  truncated: boolean;
}

/** What a caller learns about a session's readable conversation file. */
export interface ConversationFileState {
  path: string;
  bytes: number;
  /** When it was last brought up to date; null before the first time. */
  updatedAt: string | null;
  firstUserMessage: UserExcerpt | null;
  latestUserMessage: UserExcerpt | null;
  /** All finished records are in the file, and none is being written. */
  complete: boolean;
  skippedRecords: boolean;
}
