import type {
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  providerChildStatus,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import { normalizedJsonEqual } from "./clientSummaryEquality";
import { isReportedLiveness } from "./providerChildStatus";

export interface LiveProviderChildrenInput {
  children: ProviderChildSessionSummary[];
  liveness: SessionLivenessSnapshot | null | undefined;
  /** The process this server runs for the session; null without one. */
  processId: string | null;
  /** The session stream is open, so the process can report. */
  streamConnected: boolean;
}

export interface LiveProviderChildren {
  /** The children to show. Equal results keep their identity. */
  shown: ProviderChildSessionSummary[];
  summaries: ProviderChildSessionSummary[];
  /** The process that ran when `summaries` arrived. */
  summariesProcessId: string | null;
  processId: string | null;
  /** The process, while its stream is open. */
  stream: string | null;
  record: ProviderChildEvidence | undefined;
  /** A record from before the stream's last break or change of process. */
  stale: ProviderChildEvidence | undefined;
  /** The last current record since `summaries` arrived. */
  last: ProviderChildEvidence | undefined;
}

/** What the open session's live process says about its children, if any. */
function reportedRecord({
  liveness,
  processId,
}: LiveProviderChildrenInput): ProviderChildEvidence | undefined {
  return processId !== null &&
    isReportedLiveness(liveness) &&
    liveness.processAlive !== false &&
    liveness.state !== "terminated"
    ? liveness.providerRetention
    : undefined;
}

/** Summaries with no current record: reported ends stand, claims to run do not. */
function withoutRecord(
  summaries: ProviderChildSessionSummary[],
  last: ProviderChildEvidence | undefined,
  processEnded: boolean,
): ProviderChildSessionSummary[] {
  return summaries.map((child) => {
    const reported = last ? providerChildStatus(child.id, last) : {};
    const end = reported.status !== "running" && reported;
    if (end && (end.status || end.settled)) {
      const { status: _status, settled: _settled, ...summary } = child;
      return { ...summary, ...end };
    }
    if (!processEnded || child.status !== "running") return child;
    const { status: _status, ...summary } = child;
    return summary;
  });
}

/**
 * The open session's children under its live process's record. Within one
 * process and one connection the record is the authority. It belongs to both:
 * after a reconnect, a new process or a lost one, it is dropped until the
 * stream reports again. The summaries then stand, except that an end the
 * record had reported is not taken back, and `running` from a process that is
 * gone is. Newer summaries replace all of that.
 *
 * A record is told from the one before it by the identity of its parsed
 * object, which liveness the client derives from stream activity shares.
 * Returns `previous` when nothing moved.
 */
export function nextLiveProviderChildren(
  previous: LiveProviderChildren | undefined,
  input: LiveProviderChildrenInput,
): LiveProviderChildren {
  const { processId } = input;
  const record = reportedRecord(input);
  const stream = input.streamConnected ? processId : null;
  const sameSummaries =
    previous !== undefined &&
    normalizedJsonEqual(previous.summaries, input.children);
  if (
    sameSummaries &&
    previous.processId === processId &&
    previous.stream === stream &&
    previous.record === record
  )
    return previous;
  const summaries = sameSummaries ? previous.summaries : input.children;
  const summariesProcessId = sameSummaries
    ? previous.summariesProcessId
    : processId;
  const stale =
    stream === null ||
    (previous?.record === record && previous?.stream !== stream)
      ? record
      : previous?.stale;
  const current = record === stale ? undefined : record;
  const last = current ?? (sameSummaries ? previous.last : undefined);
  const next = current
    ? withProviderChildStatuses(summaries, current)
    : withoutRecord(
        summaries,
        last,
        processId === null || processId !== summariesProcessId,
      );
  return {
    shown:
      previous && normalizedJsonEqual(previous.shown, next)
        ? previous.shown
        : next,
    summaries,
    summariesProcessId,
    processId,
    stream,
    record,
    stale,
    last,
  };
}

interface DatedProviderChildren {
  providerChildren?: ProviderChildSessionSummary[];
  providerChildrenObservedAt?: number;
}

/**
 * A session's children from whichever source was read last; a list that is
 * empty counts, an absent one does not. Provider work refreshes the session's
 * row but not the process list, and a session outside every loaded list has
 * only its process.
 */
export function newestProviderChildren(
  session: DatedProviderChildren | undefined,
  process: Pick<DatedProviderChildren, "providerChildren"> | undefined,
  processObservedAt: number | undefined,
): ProviderChildSessionSummary[] | undefined {
  if (!process?.providerChildren) return session?.providerChildren;
  return session?.providerChildren &&
    (session.providerChildrenObservedAt ?? 0) > (processObservedAt ?? 0)
    ? session.providerChildren
    : process.providerChildren;
}

/**
 * A listed process's children after its phase moved. The event is not a
 * reason to read the process list again, but it can show that a child the
 * list calls running no longer is: once the turn is over, provider work is
 * all that can hold one. During a turn the event names no children, and a cut
 * list may omit one, so neither is taken as an end.
 */
export function providerChildrenAfterPhase(
  children: ProviderChildSessionSummary[],
  phase: SessionProviderPhase | null,
): ProviderChildSessionSummary[] {
  if (phase && (phase.phase !== "background" || !phase.work || phase.workCount))
    return children;
  const held = new Set(phase?.work?.map(({ id }) => id));
  const ended = ({ id, status }: ProviderChildSessionSummary) =>
    status === "running" && !held.has(id);
  if (!children.some(ended)) return children;
  return children.map((child) => {
    if (!ended(child)) return child;
    const { status: _status, ...summary } = child;
    return summary;
  });
}
