import type { ClaudeSessionEntry, UrlProjectId } from "@yep-anywhere/shared";
import { buildDag } from "../sessions/dag.js";
import { warnClaudeResumeGuardFullRead } from "../sessions/full-read-fallback.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
} from "../sessions/types.js";

const CLAUDE_RESUME_API_ERROR_RECOVERY = "handoff-required";
const CLAUDE_RESUME_API_ERROR_MESSAGE =
  "Claude session cannot be safely resumed because the Claude SDK recorded an API-error response as the latest assistant message. Start a handoff session instead.";

export interface ClaudeResumeApiErrorBlocker {
  error: string;
  recovery: "handoff-required";
  messageId?: string;
  apiErrorStatus?: unknown;
  /**
   * Transcript UUID of the last assistant message before the API-error tail.
   * When present, the session is recoverable by resuming up to this message
   * (SDK `resumeSessionAt`) instead of requiring a handoff.
   */
  resumeAtMessageId?: string;
}

/**
 * Reads the current branch from its tip toward its root. The latest assistant
 * row decides whether resume is blocked; behind an API error, the walk goes on
 * to the last good assistant row, whose UUID is a safe prefix-resume point.
 */
class ClaudeResumeTailCheck {
  blocker: ClaudeResumeApiErrorBlocker | null = null;

  /** Returns true once older rows cannot change the answer. */
  readonly visit = (row: ClaudeSessionEntry): boolean => {
    if (row.type !== "assistant") return false;
    if (row.isApiErrorMessage !== true) {
      if (this.blocker) this.blocker.resumeAtMessageId = row.uuid;
      return true;
    }
    this.blocker ??= {
      error: CLAUDE_RESUME_API_ERROR_MESSAGE,
      recovery: CLAUDE_RESUME_API_ERROR_RECOVERY,
      messageId: row.message.id,
      apiErrorStatus: (row as { apiErrorStatus?: unknown }).apiErrorStatus,
      resumeAtMessageId: undefined,
    };
    return false;
  };
}

/**
 * Whether the session's saved tail blocks a resume. A bounded walk answers
 * when it can prove both rows it needs. Otherwise the complete transcript
 * decides, deliberately: a wrong answer would resume a conversation the
 * provider then refuses, or drop good turns from it.
 */
export async function getClaudeResumeBlockerFromReader(
  reader: ISessionReader,
  sessionId: string,
  projectId: UrlProjectId,
  options?: Pick<GetSessionOptions, "rewindRecords">,
): Promise<ClaudeResumeApiErrorBlocker | null> {
  const bounded = new ClaudeResumeTailCheck();
  // A reader that cannot walk has no index to walk from.
  const walk = (await reader.walkCurrentBranch?.(
    sessionId,
    bounded.visit,
    options,
  )) ?? { unknown: "index_unavailable" as const };
  if (walk === "absent") return null;
  if (typeof walk === "string") return bounded.blocker;

  const startedAt = performance.now();
  let session: LoadedSession | null = null;
  try {
    session = await reader.getSession(sessionId, projectId);
  } finally {
    // Also when that read fails too, or the walk's own error would be lost.
    warnClaudeResumeGuardFullRead({
      sessionId,
      walk,
      fileSize: session?.transcriptSourceVersion?.size ?? 0,
      durationMs: performance.now() - startedAt,
    });
  }
  if (!session) {
    return null;
  }
  switch (session.data.provider) {
    case "claude":
    case "claude-gateway":
    case "claude-ollama": {
      const complete = new ClaudeResumeTailCheck();
      const { activeBranch } = buildDag(session.data.session.messages);
      for (let i = activeBranch.length - 1; i >= 0; i--)
        if (complete.visit(activeBranch[i]!.raw)) break;
      return complete.blocker;
    }
    default:
      return null;
  }
}
