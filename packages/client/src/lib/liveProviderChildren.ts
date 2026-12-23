import type {
  ProviderChildSessionSummary,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import { isReportedLiveness } from "./providerChildStatus";

/** What the open session's live process says about its children, if any. */
export function liveProviderChildEvidence(
  liveness: SessionLivenessSnapshot | null | undefined,
  ownsProcess: boolean,
): ProviderChildEvidence | undefined {
  return ownsProcess &&
    isReportedLiveness(liveness) &&
    liveness.processAlive !== false &&
    liveness.state !== "terminated"
    ? (liveness.providerRetention ?? {})
    : undefined;
}

/**
 * The open session's children under its live evidence. Before the stream
 * reports, the summaries' own status stands: the same process supplied it.
 * Once that process has `ended`, a summary read earlier can still say
 * `running`, which its process can no longer vouch for.
 */
export function liveProviderChildren(
  children: ProviderChildSessionSummary[],
  evidence: ProviderChildEvidence | undefined,
  ended: boolean,
): ProviderChildSessionSummary[] {
  if (evidence) return withProviderChildStatuses(children, evidence);
  if (!ended || !children.some(({ status }) => status === "running"))
    return children;
  return children.map((child) => {
    if (child.status !== "running") return child;
    const { status: _status, ...summary } = child;
    return summary;
  });
}

interface RowProviderChildren {
  providerChildren?: ProviderChildSessionSummary[];
  providerChildrenObservedAt?: number;
}

/**
 * A listed session's children from whichever source was read last. Provider
 * work refreshes the row but not the process list, and a session outside
 * every loaded list has only its process.
 */
export function newestProviderChildren(
  row: RowProviderChildren | undefined,
  process: Pick<RowProviderChildren, "providerChildren"> | undefined,
  processObservedAt: number | undefined,
): ProviderChildSessionSummary[] | undefined {
  if (!process?.providerChildren?.length) return row?.providerChildren;
  return row?.providerChildren?.length &&
    (row.providerChildrenObservedAt ?? 0) > (processObservedAt ?? 0)
    ? row.providerChildren
    : process.providerChildren;
}
