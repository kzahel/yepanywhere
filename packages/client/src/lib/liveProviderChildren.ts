import type {
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
  SessionProviderPhase,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  type ProviderSubagentState,
  normalizeProviderSubagentStates,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import type { SessionStatus } from "../types";
import { normalizedJsonEqual } from "./clientSummaryEquality";
import { isReportedLiveness } from "./providerChildStatus";

export interface LiveProviderChildrenInput {
  children: ProviderChildSessionSummary[];
  /** When the response that carried `children` was received. */
  receivedAt: number;
  liveness: SessionLivenessSnapshot | null | undefined;
  processId: ChildProcessId;
}

/**
 * The process this server runs for the session, null without one. Undefined
 * while the server cannot say: it is restarting or does not answer.
 */
export type ChildProcessId = string | null | undefined;

export function childProcessId(status: SessionStatus): ChildProcessId {
  if (status.owner === "self") return status.processId;
  return status.owner === "none" && status.unconfirmed ? undefined : null;
}

/** The one error that answers for the session: the server has none such. */
export function isMissingSession(error: unknown): boolean {
  return (error as { status?: unknown } | undefined)?.status === 404;
}

/**
 * The ownership after asking about a process whose stream failed, and getting
 * an error. Any other than a missing session says nothing about the process.
 */
export function ownershipAfterFailedRead(error: unknown): SessionStatus {
  return isMissingSession(error)
    ? { owner: "none" }
    : { owner: "none", unconfirmed: true };
}

export interface LiveProviderChildren {
  /** The children to show. Equal results keep their identity. */
  shown: ProviderChildSessionSummary[];
  summaries: ProviderChildSessionSummary[];
  receivedAt: number;
  /**
   * The process that ran when `summaries` were received. Undefined for those
   * received while that was unknown, which are the next known one's.
   */
  summariesProcessId: ChildProcessId;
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
 * that: until it reports again, the last record is still the best evidence.
 * Nor does a server that restarts or does not answer. A new process, or none,
 * ends the record for good, and the summaries stand.
 *
 * A record is told from the one before it by the identity of its parsed
 * object, which liveness the client derives from stream activity shares.
 * Returns `previous` when nothing moved.
 */
export function nextLiveProviderChildren(
  previous: LiveProviderChildren | undefined,
  input: LiveProviderChildrenInput,
): LiveProviderChildren {
  const { receivedAt } = input;
  const unknown = input.processId === undefined;
  const processId = unknown
    ? (previous?.processId ?? null)
    : (input.processId as string | null);
  const record =
    reportedRecord(input.liveness) ?? (unknown ? previous?.record : undefined);
  const sameSummaries =
    previous !== undefined &&
    previous.receivedAt === receivedAt &&
    normalizedJsonEqual(previous.summaries, input.children);
  if (
    sameSummaries &&
    previous.processId === processId &&
    previous.record === record &&
    (unknown || previous.summariesProcessId !== undefined)
  )
    return previous;
  const summaries = sameSummaries ? previous.summaries : input.children;
  const readUnder = sameSummaries ? previous.summariesProcessId : undefined;
  const summariesProcessId =
    readUnder === undefined && !unknown ? processId : readUnder;
  const recordProcessId =
    previous?.record === record && previous?.recordProcessId !== processId
      ? null
      : processId;
  const next =
    record && recordProcessId !== null
      ? withProviderChildStatuses(summaries, record)
      : processId === null ||
          (summariesProcessId !== undefined && processId !== summariesProcessId)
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

/** All that a session's live process reported about its children at once. */
export interface ChildReport {
  states: ProviderSubagentState[];
  /** When the event that carried it arrived. */
  at: number;
}

/** An event's child states; undefined unless every one is readable. */
export function childReport(
  states: unknown,
  at: number,
): ChildReport | undefined {
  const valid = normalizeProviderSubagentStates(states);
  return valid && valid.length === (states as unknown[]).length
    ? { states: valid, at }
    : undefined;
}

/** What a list read now would say; an older report changes nothing in it. */
export function withChildReport(
  children: ProviderChildSessionSummary[],
  readAt: number,
  report: ChildReport | undefined,
): ProviderChildSessionSummary[] {
  return report && report.at >= readAt
    ? withProviderChildStatuses(children, { subagents: report.states })
    : children;
}

/**
 * A session's children from whichever source was read last; a list that is
 * empty counts, an absent one does not. Provider work refreshes the session's
 * row but not the process list, and a session outside every loaded list has
 * only its process. The process list already includes its `childReport`; a row
 * that is no longer loaded can be older than that.
 */
export function newestProviderChildren(
  session: DatedProviderChildren | undefined,
  process:
    | (Pick<DatedProviderChildren, "providerChildren"> & {
        childReport?: ChildReport;
      })
    | undefined,
  processObservedAt: number | undefined,
): ProviderChildSessionSummary[] | undefined {
  if (!process?.providerChildren) return session?.providerChildren;
  const readAt = session?.providerChildrenObservedAt ?? 0;
  return session?.providerChildren && readAt > (processObservedAt ?? 0)
    ? withChildReport(session.providerChildren, readAt, process.childReport)
    : process.providerChildren;
}

/**
 * A listed process's children after its phase moved, by an older server's
 * event that carries no child states. It is not a reason to read the process
 * list again, but it can show that a child the list calls running no longer
 * is: a `background` phase with an uncut list names all the work it holds. No
 * other phase names the children, and the absence of one does not say that
 * they ended.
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
