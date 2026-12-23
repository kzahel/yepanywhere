import type {
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import { normalizedJsonEqual } from "./clientSummaryEquality";
import { isReportedLiveness } from "./providerChildStatus";

export interface LiveProviderChildrenInput {
  children: ProviderChildSessionSummary[];
  /** When the response that carried `children` was received. */
  receivedAt: number;
  liveness: SessionLivenessSnapshot | null | undefined;
  /** The process this server runs for the session; null without one. */
  processId: string | null;
}

export interface LiveProviderChildren {
  /** The children to show. Equal results keep their identity. */
  shown: ProviderChildSessionSummary[];
  summaries: ProviderChildSessionSummary[];
  receivedAt: number;
  /** The process that ran when `summaries` were received. */
  summariesProcessId: string | null;
  processId: string | null;
  record: ProviderChildEvidence | undefined;
  /** The process `record` arrived under; null once that process is gone. */
  recordProcessId: string | null;
}

/** What a live process reported about its children, if anything. */
function reportedRecord(
  liveness: SessionLivenessSnapshot | null | undefined,
): ProviderChildEvidence | undefined {
  return isReportedLiveness(liveness) &&
    liveness.processAlive !== false &&
    liveness.state !== "terminated"
    ? liveness.providerRetention
    : undefined;
}

/** `running` cannot outlive the process it was read under. */
function withoutRunning(
  children: ProviderChildSessionSummary[],
): ProviderChildSessionSummary[] {
  return children.map((child) => {
    if (child.status !== "running") return child;
    const { status: _status, ...summary } = child;
    return summary;
  });
}

/**
 * The open session's children under its live process's record, which is the
 * authority for as long as that process runs. A broken stream does not change
 * that: until it reports again, the last record is still the best evidence. A
 * new process, or none, ends the record for good, and the summaries stand.
 *
 * A record is told from the one before it by the identity of its parsed
 * object, which liveness the client derives from stream activity shares.
 * Returns `previous` when nothing moved.
 */
export function nextLiveProviderChildren(
  previous: LiveProviderChildren | undefined,
  input: LiveProviderChildrenInput,
): LiveProviderChildren {
  const { processId, receivedAt } = input;
  const record = reportedRecord(input.liveness);
  const sameSummaries =
    previous !== undefined &&
    previous.receivedAt === receivedAt &&
    normalizedJsonEqual(previous.summaries, input.children);
  if (
    sameSummaries &&
    previous.processId === processId &&
    previous.record === record
  )
    return previous;
  const summaries = sameSummaries ? previous.summaries : input.children;
  const summariesProcessId = sameSummaries
    ? previous.summariesProcessId
    : processId;
  const recordProcessId =
    previous?.record === record && previous?.recordProcessId !== processId
      ? null
      : processId;
  const next =
    record && recordProcessId !== null
      ? withProviderChildStatuses(summaries, record)
      : processId === null || processId !== summariesProcessId
        ? withoutRunning(summaries)
        : summaries;
  return {
    shown:
      previous && normalizedJsonEqual(previous.shown, next)
        ? previous.shown
        : next,
    summaries,
    receivedAt,
    summariesProcessId,
    processId,
    record,
    recordProcessId,
  };
}

/** The record that `shown` rests on, while its process runs. */
export function currentRecord({
  record,
  recordProcessId,
}: LiveProviderChildren): ProviderChildEvidence | undefined {
  return recordProcessId === null ? undefined : record;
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
 * list calls running no longer is: a `background` phase with an uncut list
 * names all the work it holds. No other phase names the children, and the
 * absence of one does not say that they ended.
 */
export function providerChildrenAfterPhase(
  children: ProviderChildSessionSummary[],
  phase: SessionProviderPhase | null,
): ProviderChildSessionSummary[] {
  if (phase?.phase !== "background" || !phase.work || phase.workCount)
    return children;
  const held = new Set(phase.work.map(({ id }) => id));
  const ended = ({ id, status }: ProviderChildSessionSummary) =>
    status === "running" && !held.has(id);
  return children.some(ended)
    ? children.map((child) =>
        ended(child) ? withoutRunning([child])[0]! : child,
      )
    : children;
}
