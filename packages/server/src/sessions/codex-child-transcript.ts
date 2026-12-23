import type { AgentStatus, CodexSessionEntry } from "@yep-anywhere/shared";
import { getProjectIdentityKey } from "../projects/paths.js";
import { getCodexRolloutFileIdentity } from "../utils/codexRolloutFiles.js";
import type { Message } from "../supervisor/types.js";
import { resolveCodexRolloutLineage } from "./codex-rollout-lineage.js";
import type { CodexSessionFile } from "./codex-shared-scan-cache.js";

/** Bounds a corrupt or cyclic parent chain. */
const MAX_CHILD_DEPTH = 32;

/**
 * The rollout of `childId` when it is a descendant of `parentId`, else null.
 * One native root holds every project's threads, so an id alone proves
 * nothing about whose child it is.
 *
 * The child must have run in the parent's project first of all: where the
 * parent started, or where one of its own turns ran, since a session moved to
 * another project spawns children there. Turns a fork inherited say nothing
 * about where the fork itself has run. Then native parent headers prove
 * descent. A forked thread's copied history names children whose header still
 * names the original parent, and older headers name none; those count when the
 * parent's own history launched the child. No `parentId` means no check.
 */
export async function findCodexChildFile(
  childId: string,
  parentId: string | undefined,
  source: {
    find: (id: string) => Promise<CodexSessionFile | null>;
    rolloutPath: (rolloutId: string) => Promise<string | null>;
    /** What the parent's page shows, including what a fork inherited. */
    history: (parent: CodexSessionFile) => Promise<CodexSessionEntry[]>;
    launches: (history: CodexSessionEntry[]) => readonly { agentId: string }[];
  },
): Promise<CodexSessionFile | null> {
  const child = await source.find(childId);
  if (!child || parentId === undefined) return child;
  const parent = await source.find(parentId);
  if (!parent) return null;

  const childProject = getProjectIdentityKey(child.cwd);
  if (getProjectIdentityKey(parent.cwd) !== childProject) {
    const history = await source.history(parent);
    const start = await ownHistoryStart(parent, history, source.rolloutPath);
    const ranThere = history.some(
      (entry) =>
        entry.type === "turn_context" &&
        (entry.ordinal ?? 0) >= start &&
        typeof entry.payload.cwd === "string" &&
        getProjectIdentityKey(entry.payload.cwd) === childProject,
    );
    if (!ranThere) return null;
  }

  let ancestor: CodexSessionFile | null = child;
  for (let depth = 0; ancestor && depth < MAX_CHILD_DEPTH; depth++) {
    const next: string | null | undefined = ancestor.parentThreadId;
    if (next === parentId) return child;
    ancestor = next ? await source.find(next) : null;
  }

  if (!child.isSubagent) return null;
  const launched = source.launches(await source.history(parent));
  return launched.some(({ agentId }) => agentId === childId) ? child : null;
}

/**
 * The ordinal where a thread's own records begin in the history its page
 * shows. An older fork copies its source's records without marking where they
 * end, so none of them can be told to be its own.
 */
async function ownHistoryStart(
  thread: CodexSessionFile,
  history: readonly CodexSessionEntry[],
  resolveRolloutPath: (rolloutId: string) => Promise<string | null>,
): Promise<number> {
  const header = history[0];
  if (header?.type !== "session_meta") return Number.POSITIVE_INFINITY;
  if (header.payload.history_base) {
    const { segments } = await resolveCodexRolloutLineage({
      requestedSessionId: thread.id,
      leafFilePath: thread.filePath,
      resolveRolloutPath,
    });
    let start = Number.POSITIVE_INFINITY;
    // A reverted thread continues an earlier rollout of its own.
    for (const segment of segments.reverse()) {
      const owner =
        getCodexRolloutFileIdentity(segment.filePath)?.threadId ??
        segment.rolloutId;
      if (owner !== thread.id) break;
      start = segment.startOrdinal;
    }
    return start;
  }
  if (header.payload.forked_from_id === undefined) return 0;
  return (
    header.payload.subagent_history_start_ordinal ?? Number.POSITIVE_INFINITY
  );
}

/** A child's page as `getAgentSession` returns it. */
export function codexChildAgentSession(
  child: CodexSessionFile,
  entries: readonly CodexSessionEntry[],
  messages: readonly Message[],
) {
  return {
    messages: messages.map((message) => ({ ...message, isSubagent: true })),
    status: codexChildTranscriptStatus(entries),
    statusFromTranscript: true as const,
    agentType: child.agentRole,
    description: codexChildName(child),
    spawnDepth: child.spawnDepth,
  };
}

/** The child facts its own native rollout header records. */
export interface CodexChildHeader {
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
}

/**
 * The task name the parent chose (the last segment of `agent_path`), else
 * Codex's random nickname, else the role.
 */
export function codexChildName(child: CodexChildHeader): string | undefined {
  const task = child.agentPath?.split("/").filter(Boolean).at(-1);
  return task || child.agentNickname || child.agentRole || undefined;
}

/**
 * A child's rollout without the parent history a fork copies in front of it.
 * The child's own header, read with the records, names the ordinal of its
 * first own record. That header stays. Without it, or without ordinals to
 * find the place by, everything stays.
 */
export function ownCodexChildEntries(
  entries: CodexSessionEntry[],
  childId: string,
): CodexSessionEntry[] {
  const header = entries[0];
  if (header?.type !== "session_meta" || header.payload.id !== childId)
    return entries;
  const start = header.payload.subagent_history_start_ordinal;
  if (
    typeof start !== "number" ||
    entries.some(
      ({ ordinal }, index) =>
        ordinal === undefined ||
        (index > 0 && ordinal <= entries[index - 1]!.ordinal!),
    )
  )
    return entries;
  return entries.filter(
    (entry, index) => index === 0 || entry.ordinal! >= start,
  );
}

/** How the child's latest turn stands. */
export function codexChildTranscriptStatus(
  entries: readonly CodexSessionEntry[],
): AgentStatus {
  let status: AgentStatus = "pending";
  for (const entry of entries) {
    if (entry.type === "event_msg") {
      const { payload } = entry;
      if (payload.type === "task_started") status = "running";
      else if (payload.type === "task_complete")
        status = payload.error ? "failed" : "completed";
      else if (payload.type === "turn_aborted")
        status = payload.error ? "failed" : "interrupted";
    } else if (
      status === "pending" &&
      entry.type === "response_item" &&
      entry.payload.type === "message" &&
      entry.payload.role === "assistant"
    ) {
      // Old rollouts carry no turn events.
      status = "completed";
    }
  }
  return status;
}
