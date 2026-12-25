import {
  PUBLIC_SHARE_MAX_SUBAGENTS,
  PUBLIC_SHARE_MAX_WORKERS,
  PUBLIC_SHARE_ROOT_MEMBER_KEY,
  type PublicShareDelegation,
  type PublicShareDelegationMember,
  type PublicShareMemberState,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import { decodeProjectId, getProjectName } from "../projects/paths.js";
import type { VerifiedSubagent } from "../sessions/verified-subagents.js";
import type { PublicShareRecord } from "../services/PublicShareService.js";
import {
  pinnedShareMembers,
  publicShareMemberView,
  subagentMemberKey,
  workerMemberKey,
  type PublicShareFrozenMember,
  type PublicShareLiveSubagent,
  type PublicShareSelection,
  type PublicShareWorker,
} from "../services/public-share-members.js";
import type { PublicShareGrant } from "../services/PublicShareStore.js";
import type {
  PublicSharePublicRoutesDeps,
  PublicShareRoutesDeps,
} from "./public-share-access.js";

function subagentState({
  status,
  settled,
}: VerifiedSubagent): PublicShareMemberState {
  if (status === "running") return "working";
  return status || settled ? "stopped" : "unknown";
}

export function liveSubagentMembers(
  grant: Pick<PublicShareGrant, "source">,
  subagents: readonly VerifiedSubagent[],
  parentKey: string = PUBLIC_SHARE_ROOT_MEMBER_KEY,
): Array<PublicShareLiveSubagent & { state: PublicShareMemberState }> {
  const keyOf = (nativeId: string) => subagentMemberKey(grant.source, nativeId);
  return subagents.map((subagent) => {
    const key = keyOf(subagent.id);
    const { launchedBy } = subagent;
    return {
      key,
      kind: "subagent",
      ...(launchedBy === undefined
        ? {}
        : {
            parentKey: launchedBy === null ? parentKey : keyOf(launchedBy),
          }),
      title: subagent.title ?? subagent.agentType ?? "Subagent",
      ...(subagent.toolUseId ? { toolUseId: subagent.toolUseId } : {}),
      source: { ...grant.source, sessionId: key },
      nativeId: subagent.id,
      parent: grant.source,
      state: subagentState(subagent),
    };
  });
}

export type LiveSubagentMember = ReturnType<typeof liveSubagentMembers>[number];

function isLiveSubagent(
  member: PublicShareWorker | LiveSubagentMember | PublicShareFrozenMember,
): member is LiveSubagentMember {
  return "nativeId" in member;
}

/** The transcripts one viewer may open through a share, besides its own. */
export interface PublicShareMembers {
  /** The share as that member's viewer sees it; null for any other key. */
  open(key: string): PublicShareRecord | null | undefined;
  /** Undefined for a share that opens one session. */
  describe(currentKey: string): PublicShareDelegation | undefined;
}

function describedMember(
  member: PublicShareWorker | LiveSubagentMember | PublicShareFrozenMember,
  state: PublicShareMemberState | undefined,
): PublicShareDelegationMember {
  const worker = !("kind" in member) || member.kind === "worker";
  const parentKey =
    "parentKey" in member
      ? member.parentKey
      : worker
        ? PUBLIC_SHARE_ROOT_MEMBER_KEY
        : undefined;
  return {
    key: member.key,
    ...(parentKey ? { parentKey } : {}),
    kind: worker ? "worker" : "subagent",
    title: member.title,
    ...(member.source.projectName
      ? { projectName: member.source.projectName }
      : {}),
    ...(state ? { state } : {}),
    ...("toolUseId" in member && member.toolUseId
      ? { toolUseId: member.toolUseId }
      : {}),
    ...("revisionId" in member
      ? {
          capturedAt: member.capturedAt,
          linkedFileMode: member.linkedFileMode,
        }
      : {}),
  };
}

/**
 * Reads what a viewer may open now. Frozen shares answer from their pinned
 * list. Live ones answer from the owner's fixed workers and the subagents the
 * provider's records currently prove, so nothing a transcript says can add one.
 */
export async function readPublicShareMembers(
  deps: PublicSharePublicRoutesDeps,
  grant: PublicShareGrant,
  viewerId: string | undefined,
): Promise<PublicShareMembers> {
  const pinned = pinnedShareMembers(grant, viewerId);
  const { selection } = grant;
  const workers = pinned ? [] : (selection?.workers ?? []);
  const subagents: LiveSubagentMember[] = [];
  let known = true;
  if (!pinned && selection?.includeSubagents) {
    for (const parent of [
      { key: PUBLIC_SHARE_ROOT_MEMBER_KEY, source: grant.source },
      ...workers,
    ]) {
      const remaining = PUBLIC_SHARE_MAX_SUBAGENTS - subagents.length;
      if (!remaining) break;
      const listed = await deps.loadSubagents?.(
        parent.source.projectId,
        parent.source.sessionId,
      );
      if (!listed?.known) known = false;
      if (listed)
        subagents.push(
          ...liveSubagentMembers(
            parent,
            listed.subagents.slice(0, remaining),
            parent.key,
          ),
        );
    }
  }
  const members = pinned ?? [...workers, ...subagents];
  return {
    open(key) {
      if (key === PUBLIC_SHARE_ROOT_MEMBER_KEY) return grant;
      const member = members.find((candidate) => candidate.key === key);
      if (member) return publicShareMemberView(grant, viewerId, member);
      return !known && key.startsWith("s-") ? undefined : null;
    },
    describe(currentKey) {
      if (!selection) return undefined;
      const snapshot = pinned
        ? deps.publicShareService.getPublicMetadata(grant, viewerId)
        : undefined;
      const sessionState = (sessionId: string) =>
        pinned ? undefined : (deps.getSessionState?.(sessionId) ?? "unknown");
      const rootState = sessionState(grant.source.sessionId);
      return {
        currentKey,
        members: [
          {
            key: PUBLIC_SHARE_ROOT_MEMBER_KEY,
            kind: "root",
            title: grant.title ?? "",
            ...(grant.source.projectName
              ? { projectName: grant.source.projectName }
              : {}),
            ...(rootState ? { state: rootState } : {}),
            ...(snapshot?.capturedAt
              ? {
                  capturedAt: snapshot.capturedAt,
                  linkedFileMode: snapshot.linkedFileMode,
                }
              : {}),
          },
          ...members.map((member) =>
            describedMember(
              member,
              isLiveSubagent(member)
                ? member.state
                : sessionState(member.source.sessionId),
            ),
          ),
        ],
      };
    },
  };
}

export function pendingShareMember(c: Context) {
  return c.json(
    { error: "Subagent list temporarily unavailable", retryable: true },
    503,
  );
}

/** Null means absent. Undefined means the provider cannot yet confirm membership. */
export async function openPublicShareMember(
  deps: PublicSharePublicRoutesDeps,
  grant: PublicShareRecord,
  viewerId: string | undefined,
  key: string | undefined,
): Promise<PublicShareRecord | null | undefined> {
  if (key === undefined || key === PUBLIC_SHARE_ROOT_MEMBER_KEY) return grant;
  return (await readPublicShareMembers(deps, grant, viewerId)).open(key);
}

export class PublicShareSelectionError extends Error {}

/** Whether this server can share more than one session. */
export function supportsPublicShareDelegation(
  deps: PublicSharePublicRoutesDeps,
): boolean {
  return Boolean(deps.loadSubagents && deps.loadSubagentMessages);
}

/**
 * The owner's choice, with each worker checked against the roster of the boss
 * being shared and pinned as it is now. A later roster change does not alter it.
 */
export async function resolvePublicShareSelection(
  deps: PublicShareRoutesDeps,
  bossSessionId: string,
  request: { includeSubagents?: boolean; workerSessionIds?: string[] },
): Promise<PublicShareSelection | undefined> {
  const workerIds = [...new Set(request.workerSessionIds)];
  if (!request.includeSubagents && workerIds.length === 0) return undefined;
  if (!supportsPublicShareDelegation(deps))
    throw new PublicShareSelectionError(
      "This server cannot share delegated work",
    );
  if (workerIds.length > PUBLIC_SHARE_MAX_WORKERS)
    throw new PublicShareSelectionError(
      `A share can open at most ${PUBLIC_SHARE_MAX_WORKERS} workers`,
    );
  const workers: PublicShareWorker[] = [];
  if (workerIds.length > 0) {
    const roster = await deps.loadBossRoster?.();
    const boss = roster?.bosses.find(
      ({ sessionId }) => sessionId === bossSessionId,
    );
    for (const sessionId of workerIds) {
      const entry =
        boss &&
        roster?.members.find(
          (member) =>
            member.sessionId === sessionId &&
            member.projectId === boss.projectId,
        );
      if (!entry?.sessionProjectId)
        throw new PublicShareSelectionError(
          "Every selected worker must be a session under this boss",
        );
      const source = { projectId: entry.sessionProjectId, sessionId };
      // The roster names the project but a child transcript also needs
      // the provider. Resolve it once when granting access.
      const provider = request.includeSubagents
        ? (
            await (deps.loadSessionSummary ?? deps.loadSession)(
              source.projectId,
              sessionId,
            )
          )?.provider
        : undefined;
      if (request.includeSubagents && !provider)
        throw new PublicShareSelectionError(
          "Cannot identify a selected worker's provider",
        );
      workers.push({
        key: workerMemberKey(source),
        title: entry.title ?? "Session",
        source: {
          ...source,
          ...(provider ? { provider } : {}),
          projectName: (deps.projectDisplayName ?? getProjectName)(
            decodeProjectId(source.projectId),
          ),
        },
      });
    }
  }
  return {
    ...(request.includeSubagents ? { includeSubagents: true } : {}),
    ...(workers.length > 0 ? { workers } : {}),
  };
}
