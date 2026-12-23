import type {
  AgentStatus,
  ProviderChildSessionSummary,
} from "@yep-anywhere/shared";
import {
  type ProviderChildEvidence,
  providerChildStatus,
  withProviderChildStatuses,
} from "@yep-anywhere/shared/provider-child-status";
import type { ProviderRetentionSnapshot } from "../sdk/types.js";

/** The live-process state a child's status reads, and nothing else. */
export interface ProviderChildStatusProcess {
  readonly state: { readonly type: string };
  readonly isProcessAlive?: boolean;
  getProviderRetentionSnapshot?(): ProviderRetentionSnapshot;
}

/** Unverified activity counts as current this long, as in the client. */
const RECENT_ACTIVITY_MS = 3 * 60 * 1000;
/** How long a child's last transcript records can trail its reported end. */
const TRANSCRIPT_FLUSH_MS = 5_000;

function liveEvidence(
  process: ProviderChildStatusProcess | null | undefined,
): ProviderChildEvidence | undefined {
  // A stopped provider's last record still lists the work that died with it.
  return process &&
    process.state.type !== "terminated" &&
    process.isProcessAlive !== false
    ? process.getProviderRetentionSnapshot?.()
    : undefined;
}

/**
 * Overlay the owning process's live record on accepted child summaries. It
 * reads memory only: no transcript, native acquisition or SQL.
 */
export function overlayProviderChildStatuses(
  children: ProviderChildSessionSummary[],
  process: ProviderChildStatusProcess | null | undefined,
): ProviderChildSessionSummary[] {
  return children.length
    ? withProviderChildStatuses(children, liveEvidence(process))
    : children;
}

function lastRecordMs(messages: readonly { timestamp?: unknown }[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const timestamp = messages[index]?.timestamp;
    if (typeof timestamp === "string") return Date.parse(timestamp);
  }
  return Number.NaN;
}

/**
 * The child page's status. The live record outranks what the transcript
 * suggests, so a child that died mid-turn does not read as running, and the
 * page stops reloading once it settles.
 */
export function providerChildPageStatus(
  child: {
    id: string;
    spawnDepth?: number;
    /** Inferred by the provider's reader from the transcript. */
    transcriptStatus: AgentStatus;
    messages: readonly { timestamp?: unknown }[];
  },
  owner: {
    process: ProviderChildStatusProcess | null | undefined;
    isExternal: boolean;
  },
  nowMs = Date.now(),
): AgentStatus {
  const { transcriptStatus } = child;
  const unfinished =
    transcriptStatus === "running" || transcriptStatus === "pending";
  if (!owner.process) {
    if (transcriptStatus !== "running" || owner.isExternal)
      return transcriptStatus;
    return nowMs - lastRecordMs(child.messages) < RECENT_ACTIVITY_MS
      ? "running"
      : "interrupted";
  }
  const evidence = liveEvidence(owner.process);
  if (!evidence) return transcriptStatus;
  const live = providerChildStatus(child, evidence);
  if (live.status === "running") return "running";
  if (!live.status && !live.settled) return transcriptStatus;
  if (!unfinished) return live.status ?? transcriptStatus;
  // The provider can report the end before the child's last records reach
  // disk. Keep the page following until that write arrives.
  const endedAt = evidence.subagents?.find(({ id }) => id === child.id)?.at;
  if (endedAt && nowMs - Date.parse(endedAt) < TRANSCRIPT_FLUSH_MS)
    return transcriptStatus;
  return live.status ?? "interrupted";
}
