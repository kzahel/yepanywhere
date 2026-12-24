import type { Stats } from "node:fs";
import { getLogger } from "../logging/logger.js";
import { boundedErrorMetadata } from "../logging/stall-recording.js";
import type { CurrentBranchUnknown, CurrentBranchWalk } from "./types.js";

/**
 * Reports a windowed Tier-1 read that read the whole transcript instead.
 *
 * Only a physical read of a file large enough to matter is reported, so a
 * retained transcript, a small file and a deliberate full-history request stay
 * quiet. Payloads carry a session ID and byte counts, never a path.
 */

/** Reading this much whole costs about what a window costs. */
export const SMALL_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

export type ClaudeFullReadReason =
  /** The transcript cache has no byte budget, so no index can be kept. */
  | "index_disabled"
  /** The index exists but cannot prove a window for this request. */
  | "window_unavailable"
  /** A known transcript became a different file, shrank, or changed in place. */
  | "source_replaced"
  | "source_truncated"
  | "source_rewritten"
  /** A known transcript grew, but its old bytes did not match the index. */
  | "append_unverified";

type SourceIdentity = Pick<Stats, "dev" | "ino" | "size">;

/** Why facts recorded for `previous` cannot serve the transcript as it is. */
export function changedSourceReason(
  previous: SourceIdentity,
  current: SourceIdentity,
): ClaudeFullReadReason {
  if (previous.dev !== current.dev || previous.ino !== current.ino)
    return "source_replaced";
  if (current.size < previous.size) return "source_truncated";
  return current.size > previous.size
    ? "append_unverified"
    : "source_rewritten";
}

export type CodexFullReadReason =
  | "missing_summary_hint"
  | "stale_summary_hint"
  | "reference_backed"
  | "compressed"
  /** Fewer compaction boundaries than the request asked for. */
  | "tail_window_unavailable"
  | "page_window_unavailable"
  /** The cursor or its tool context lies before the newest window. */
  | "catch_up_window_unavailable";

/** The window a complete rollout read stands in for. */
export interface CodexWindowFallback {
  reason: CodexFullReadReason;
  tailCompactions: number;
}

interface FullReadFallback<Reason> {
  sessionId: string;
  reason: Reason;
  fileSize: number;
  durationMs: number;
}

export function warnClaudeFullReadFallback(
  read: FullReadFallback<ClaudeFullReadReason>,
): void {
  if (read.fileSize <= SMALL_TRANSCRIPT_BYTES) return;
  getLogger().warn(
    {
      event: "claude_full_read_fallback",
      sessionId: read.sessionId,
      reason: read.reason,
      fileSize: read.fileSize,
      durationMs: Math.round(read.durationMs),
    },
    "CLAUDE_READER: windowed read fell back to the whole transcript",
  );
}

/**
 * Reports a resume guard that read the whole transcript because its bounded
 * walk proved nothing. A failed walk is reported at any size, by code only:
 * its message can hold a path.
 */
export function warnClaudeResumeGuardFullRead(
  read: Omit<FullReadFallback<CurrentBranchUnknown>, "reason"> & {
    walk: Extract<CurrentBranchWalk, object>;
  },
): void {
  const { walk } = read;
  if (walk.unknown !== "error" && read.fileSize <= SMALL_TRANSCRIPT_BYTES)
    return;
  getLogger().warn(
    {
      event: "claude_full_read_fallback",
      consumer: "resume_guard",
      sessionId: read.sessionId,
      reason: walk.unknown,
      ...(walk.unknown === "error" ? boundedErrorMetadata(walk.error) : {}),
      fileSize: read.fileSize,
      durationMs: Math.round(read.durationMs),
    },
    "CLAUDE_READER: resume guard fell back to the whole transcript",
  );
}

export function warnCodexFullReadFallback(
  read: FullReadFallback<CodexFullReadReason> & CodexWindowFallback,
): void {
  // The rollout reader serves these whole by design, at the same bound.
  if (read.fileSize <= SMALL_TRANSCRIPT_BYTES * read.tailCompactions) return;
  getLogger().warn(
    {
      event: "codex_full_read_fallback",
      sessionId: read.sessionId,
      reason: read.reason,
      fileSize: read.fileSize,
      durationMs: Math.round(read.durationMs),
      tailCompactions: read.tailCompactions,
    },
    "CODEX_READER: windowed read fell back to the whole rollout",
  );
}
