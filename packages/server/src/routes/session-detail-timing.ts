import type { UrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { PersistedAugmentDiagnostics } from "../sessions/persisted-augments.js";
import type { LoadedSession } from "../sessions/types.js";
import type { Process } from "../supervisor/Process.js";
import type { Session } from "../supervisor/types.js";
import type { SessionDetailQuery } from "./session-detail-query.js";
import { sessionDetailReadMode } from "./session-detail-read-mode.js";
import { DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS } from "./session-detail-window.js";

const SESSION_DETAIL_SLOW_LOG_MS = 250;
const LARGE_FULL_HISTORY_MESSAGE_THRESHOLD = 1000;

/** `performance.now()` at the end of each phase of a session-detail read. */
export interface SessionDetailPhaseMarks {
  requestStart: number;
  projectResolved: number;
  readEnd: number;
  normalizeEnd: number;
  sliceEnd: number;
  augmentEnd: number;
  responseReady: number;
  /** Duration of the metadata reads between normalize and slice. */
  metadataMs: number;
}

interface TrimDiagnostics {
  durationMs: number;
  trimmedMessages: number;
}

type SessionDetailTimings = Record<string, number>;

function roundedMs(value: number): number {
  return Math.round(value * 10) / 10;
}

export function sessionDetailTimings(
  marks: SessionDetailPhaseMarks,
  trim: TrimDiagnostics | undefined,
): SessionDetailTimings {
  const trimMs = trim?.durationMs ?? 0;
  return {
    augment: roundedMs(marks.augmentEnd - marks.sliceEnd - trimMs),
    metadata: roundedMs(marks.metadataMs),
    normalize: roundedMs(marks.normalizeEnd - marks.readEnd),
    project: roundedMs(marks.projectResolved - marks.requestStart),
    read: roundedMs(marks.readEnd - marks.projectResolved),
    route: roundedMs(marks.sliceEnd - marks.normalizeEnd - marks.metadataMs),
    total: roundedMs(marks.responseReady - marks.requestStart),
    ...(trim ? { trim: roundedMs(trimMs) } : {}),
  };
}

export function sessionDetailServerTiming(
  timings: SessionDetailTimings,
  augmentDiagnostics: PersistedAugmentDiagnostics | undefined,
  trim: TrimDiagnostics | undefined,
): string {
  const describe = (name: string): string => {
    if (name === "augment" && augmentDiagnostics)
      return `;desc="messages=${augmentDiagnostics.inputMessages} changed=${augmentDiagnostics.changedMessages} cache-hit=${augmentDiagnostics.cacheHits} cache-join=${augmentDiagnostics.cacheJoins} cache-miss=${augmentDiagnostics.cacheMisses}"`;
    if (name === "trim" && trim)
      return `;desc="trimmed=${trim.trimmedMessages}"`;
    return "";
  };
  return Object.entries(timings)
    .map(([name, duration]) => `ya-${name};dur=${duration}${describe(name)}`)
    .join(", ");
}

/** Warns about a read that was unbounded, unusually large, or slow. */
export function warnAboutCostlySessionDetail(read: {
  query: SessionDetailQuery;
  sessionId: string;
  projectId: UrlProjectId;
  transcriptProjectId: UrlProjectId;
  process: Process | undefined;
  loadedSession: LoadedSession;
  /** The session as it is returned. */
  session: Session;
  normalizedMessageCount: number;
  incrementalAnchorFound: boolean;
  augmentDiagnostics: PersistedAugmentDiagnostics | undefined;
  trim: TrimDiagnostics | undefined;
  timings: SessionDetailTimings;
  totalMs: number;
}): void {
  const { query, process, session, normalizedMessageCount, trim } = read;
  const { afterMessageId, publicShare, fullHistory } = query;
  const beforeMessageId = query.beforeMessageId ?? null;
  const fullHistoryReason = query.fullHistoryReason ?? null;
  const returnedMessageCount = session.messages.length;
  const common = {
    normalizedMessageCount,
    projectId: read.projectId,
    transcriptProjectId: read.transcriptProjectId,
    provider: session.provider,
    publicShare,
    returnedMessageCount,
    sessionId: read.sessionId,
    timings: Object.fromEntries(
      Object.entries(read.timings).map(([name, duration]) => [
        `${name}Ms`,
        duration,
      ]),
    ),
    totalMessageCount: session.messageCount,
  };
  if (
    query.unboundedRequestDefaultedToCompactTail &&
    normalizedMessageCount >= LARGE_FULL_HISTORY_MESSAGE_THRESHOLD
  ) {
    getLogger().warn(
      {
        beforeMessageId,
        defaultTailCompactions: DEFAULT_SESSION_DETAIL_TAIL_COMPACTIONS,
        event: "session_detail_unbounded_defaulted_to_tail",
        ...common,
      },
      "SESSION_DETAIL: defaulted unbounded request to compact tail",
    );
  }
  if (
    fullHistory &&
    returnedMessageCount >= LARGE_FULL_HISTORY_MESSAGE_THRESHOLD
  ) {
    getLogger().warn(
      {
        event: "session_detail_full_history_large",
        fullHistoryReason,
        ...common,
      },
      "SESSION_DETAIL: large explicit full-history request",
    );
  }
  if (read.totalMs >= SESSION_DETAIL_SLOW_LOG_MS) {
    getLogger().warn(
      {
        afterMessageId: afterMessageId ?? null,
        beforeMessageId,
        event: "session_detail_slow",
        defaultedToCompactTail: query.defaultedToCompactTail,
        fullHistory,
        fullHistoryReason,
        incrementalAnchorFound: afterMessageId
          ? read.incrementalAnchorFound
          : null,
        owned: Boolean(process),
        processState: process?.state.type ?? null,
        readMode: sessionDetailReadMode(read.loadedSession),
        augmentDiagnostics: read.augmentDiagnostics ?? null,
        tailCompactions: query.effectiveTailCompactions ?? null,
        tailTurns: query.requestedTailTurns ?? null,
        ...(trim ? { trimmedMessageCount: trim.trimmedMessages } : {}),
        ...common,
      },
      "SESSION_DETAIL: slow request",
    );
  }
}
