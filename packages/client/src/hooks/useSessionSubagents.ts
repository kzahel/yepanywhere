import type {
  AgentActivity,
  ProjectBossMember,
  ProviderChildSessionSummary,
  ProviderName,
  SessionLivenessSnapshot,
  SessionProviderPhase,
  SessionRelationshipPage,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  activityBus,
  type SessionProviderPhaseEvent,
} from "../lib/activityBus";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";
import { normalizedJsonEqual } from "../lib/clientSummaryEquality";
import { useCreatedSessionRecords } from "../lib/clientSummaryStore";
import { providerChildSessionHref } from "../lib/providerChildSessions";
import {
  type ChildProcessId,
  type LiveProviderChildren,
  type LiveProviderChildrenInput,
  newestProviderChildren,
  nextLiveProviderChildren,
} from "../lib/liveProviderChildren";
import {
  type ProviderChildTurn,
  providerChildTurn,
} from "../lib/providerChildStatus";
import { receivedAt } from "../lib/receivedAt";
import {
  type SessionSubagent,
  type CreatedSessionStatus,
  groupSessionSubagents,
} from "../lib/sessionSubagentGroups";
import { useActingPrincipal } from "./useActingPrincipal";
import { type ProcessInfo, useSelectedProcesses } from "./useProcesses";
import {
  useKnownChildTurn,
  useProviderChildStatuses,
} from "./useProviderChildStatuses";
import {
  useCanReadSessionRelationships,
  useSessionRelationships,
} from "./useSessionRelationships";

export interface SessionSubagentsOptions {
  projectId: string;
  sessionId: string;
  basePath: string;
  providerChildrenFromSession?: ProviderChildSessionSummary[];
  processState: AgentActivity | null | undefined;
  processId: ChildProcessId;
  /** For a boss session, its current roster. */
  underBoss?: {
    members: readonly ProjectBossMember[];
  };
  /** Outside a boss session, group created sessions apart from native ones. */
  separateCreated?: boolean;
  /** The session stream is open. */
  streamConnected: boolean;
  sessionLiveness: SessionLivenessSnapshot | null | undefined;
}

function sessionHref(basePath: string, projectId: string, sessionId: string) {
  return `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

interface CreatedSessionRelationship {
  projectId: string;
  provider?: ProviderName;
  title?: string;
  rosterTitle?: string;
  hasTitleOverride?: boolean;
  updatedAt?: string;
}

function relationshipChildren(
  page: SessionRelationshipPage | null,
  sessionId: string,
) {
  const children = new Map<string, CreatedSessionRelationship>();
  for (const { type, source, target, evidence } of page?.relationships ?? []) {
    if (
      type !== "created_session" ||
      source.kind !== "session" ||
      source.sessionId !== sessionId ||
      target.kind !== "session" ||
      target.sessionId === sessionId ||
      target.serverId !== source.serverId
    )
      continue;

    const proof = evidence.reduce<(typeof evidence)[number] | undefined>(
      (latest, entry) =>
        entry.trust === "local-authenticated" &&
        (!latest || entry.observedAt > latest.observedAt)
          ? entry
          : latest,
      undefined,
    );
    if (!proof) continue;
    children.set(target.sessionId, {
      projectId: target.projectId,
      provider: target.provider,
      title: proof.title,
      updatedAt: proof.sourceTimestamp ?? proof.observedAt,
    });
  }
  return children;
}

function timestamp(value: string | undefined): number {
  return (value && Date.parse(value)) || 0;
}

interface LivePhaseEntry {
  phase: SessionProviderPhase | null;
  observedAt: number;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();
const NO_CHILDREN: ProviderChildSessionSummary[] = [];

function createdSubagent(
  id: string,
  record: SessionCollectionRecord | undefined,
  process: ProcessInfo | undefined,
  processObservedAt: number | undefined,
  livePhase: LivePhaseEntry | undefined,
  relationship: CreatedSessionRelationship | undefined,
  basePath: string,
  underBoss: boolean,
  member: ProjectBossMember | undefined,
): SessionSubagent | undefined {
  const projectId =
    member?.sessionProjectId ??
    record?.projectId ??
    process?.projectId ??
    relationship?.projectId;
  if (!projectId) return undefined;

  // The activity stream can report a transition before the process query settles.
  const useRecordState =
    (record?.lifecycleObservedAt ?? 0) > (processObservedAt ?? 0);
  const owned =
    useRecordState && record?.ownership
      ? record.ownership.owner === "self"
      : Boolean(process);
  const activity = useRecordState
    ? (record?.activity ?? process?.state)
    : process?.state;
  const pendingInputType =
    owned && !member?.done
      ? activity === "waiting-input"
        ? (record?.pendingInputType ?? "tool-approval")
        : useRecordState
          ? record?.pendingInputType
          : undefined
      : undefined;
  const liveness = process?.liveness;
  const retention = liveness?.providerRetention;
  const useLivePhase =
    livePhase !== undefined && livePhase.observedAt >= (processObservedAt ?? 0);
  // A missing process may have been reaped while idle. Only the roster
  // knows if this worker was explicitly ended, even across a stale process list.
  let status: CreatedSessionStatus = underBoss ? "idle" : "finished";
  if (member?.done) {
    status = "done";
  } else if (owned && activity !== "terminated") {
    if (pendingInputType) {
      status = "waiting-input";
    } else if (useLivePhase && livePhase.phase) {
      status =
        livePhase.phase.phase === "waiting"
          ? "waiting"
          : livePhase.phase.phase === "background"
            ? "background"
            : "generating";
    } else if (
      liveness?.state === "idle" &&
      retention?.retained &&
      (!useRecordState || activity === "in-turn")
    ) {
      status = "background";
    } else if (activity === "in-turn") {
      status = retention?.foregroundWaits?.length ? "waiting" : "generating";
    }
  }

  // Reattaching idle workers resets both process clocks. Neither a restart
  // nor discovering a creator relationship is conversation activity.
  // The roster uses provider content time. Raw liveness also ticks on
  // configuration and command updates while a worker sits idle.
  const activityTimes = underBoss
    ? [record?.updatedAt, member?.updatedAt]
    : [
        record?.updatedAt,
        liveness?.lastStateChangeAt ?? undefined,
        liveness?.lastProviderMessageAt ?? undefined,
        process?.startedAt,
      ];
  const updatedAt = activityTimes.reduce<string | undefined>(
    (latest, candidate) =>
      timestamp(candidate) > timestamp(latest) ? candidate : latest,
    underBoss ? undefined : relationship?.updatedAt,
  );
  return {
    kind: "created_session",
    projectId,
    bossProjectId: member?.projectId,
    id,
    href: sessionHref(basePath, projectId, id),
    title:
      record?.customTitle ||
      (relationship?.hasTitleOverride && relationship.rosterTitle) ||
      record?.title ||
      relationship?.rosterTitle ||
      process?.sessionTitle ||
      relationship?.title,
    provider: process?.provider ?? record?.provider ?? relationship?.provider,
    model: process?.model ?? record?.model,
    updatedAt,
    pendingInputType,
    bossPending: member?.pending,
    status,
    unread: record?.hasUnread === true,
  };
}

/** The session's native children under what its live process reports. */
export function useLiveProviderChildren(
  input: LiveProviderChildrenInput,
): LiveProviderChildren {
  const [state, setState] = useState(() =>
    nextLiveProviderChildren(undefined, input),
  );
  const next = nextLiveProviderChildren(state, input);
  if (next !== state) setState(next);
  return next;
}

/**
 * Rows for the native children. The session read says who owns the process
 * but not whether it is in a turn. Until the stream does, a child that nobody
 * reports on could be running or finished, so it has no row yet; the others
 * do not wait for it.
 */
function useNativeSubagents(
  children: readonly ProviderChildSessionSummary[],
  listedTurn: ProviderChildTurn | undefined,
  options: SessionSubagentsOptions,
): SessionSubagent[] {
  const { basePath, projectId, sessionId, processState, sessionLiveness } =
    options;
  const [turnReported, setTurnReported] = useState(false);
  const turnKnown =
    turnReported ||
    options.streamConnected ||
    Boolean(sessionLiveness) ||
    processState !== "idle";
  if (turnKnown && !turnReported) setTurnReported(true);
  const turn = useKnownChildTurn(options.processId, {
    // An older server's stream may not date the turn; its process list may.
    startedAt: listedTurn?.startedAt,
    ...providerChildTurn(processState, sessionLiveness),
  });
  const statuses = useProviderChildStatuses(children, turn);
  const heldBack = Boolean(options.processId) && !turnKnown;
  return useMemo<SessionSubagent[]>(
    () =>
      children.flatMap((child) =>
        heldBack && !child.status && !child.settled
          ? []
          : {
              kind: "provider_child",
              id: child.id,
              href: providerChildSessionHref(
                basePath,
                projectId,
                sessionId,
                child.id,
              ),
              title: child.title || child.agentType,
              agentType: child.agentType,
              updatedAt: child.updatedAt,
              status: statuses.get(child.id) ?? "finished",
            },
      ),
    [basePath, children, heldBack, projectId, sessionId, statuses],
  );
}

export function useSessionSubagents(options: SessionSubagentsOptions) {
  const { projectId, sessionId, basePath, providerChildrenFromSession } =
    options;
  const { principal } = useActingPrincipal();
  const isLimited = principal.username !== null;
  const canReadRelationships = useCanReadSessionRelationships();
  const { page } = useSessionRelationships(projectId, sessionId, undefined, {
    enabled: canReadRelationships,
    creatorDirection: "outgoing",
  });
  const { underBoss } = options;
  const createdApart = Boolean(underBoss || options.separateCreated);
  const relationships = useMemo(() => {
    const children: Map<string, CreatedSessionRelationship> = isLimited
      ? new Map()
      : relationshipChildren(page, sessionId);
    for (const member of underBoss?.members ?? []) {
      const created = children.get(member.sessionId);
      const projectId = member.sessionProjectId ?? created?.projectId;
      if (projectId)
        children.set(member.sessionId, {
          ...created,
          projectId,
          rosterTitle: member.title,
          hasTitleOverride: member.hasTitleOverride,
        });
    }
    return children;
  }, [underBoss, isLimited, page, sessionId]);
  const relationshipIds = useMemo(
    () => new Set<string>(relationships.keys()),
    [relationships],
  );
  const records = useCreatedSessionRecords(
    isLimited ? "" : sessionId,
    isLimited ? EMPTY_IDS : relationshipIds,
  );
  const members = useMemo(
    () =>
      new Map(underBoss?.members.map((member) => [member.sessionId, member])),
    [underBoss],
  );
  const children = useMemo(() => {
    if (isLimited) {
      return {
        recordsById: new Map<string, SessionCollectionRecord>(),
        ids: EMPTY_IDS,
      };
    }
    const recordsById = new Map(records.map((record) => [record.id, record]));
    // Creator records outlive roster membership, including after archive.
    const ids = underBoss
      ? new Set(members.keys())
      : new Set([...recordsById.keys(), ...relationshipIds]);
    return { recordsById, ids };
  }, [isLimited, records, relationshipIds, underBoss, members]);

  // Follow provider-phase transitions only for this session's created children,
  // avoiding a full /processes refetch and sidebar snapshot churn.
  const [livePhaseById, setLivePhaseById] = useState<
    ReadonlyMap<string, LivePhaseEntry>
  >(() => new Map());
  useEffect(() => {
    if (children.ids.size === 0) return;
    return activityBus.on(
      "session-provider-phase-changed",
      (event: SessionProviderPhaseEvent) => {
        if (!children.ids.has(event.sessionId)) return;
        const observedAt = Date.parse(event.timestamp) || Date.now();
        setLivePhaseById((previous) => {
          const existing = previous.get(event.sessionId);
          if (
            existing &&
            existing.phase?.phase === event.providerPhase?.phase
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.set(event.sessionId, {
            phase: event.providerPhase,
            observedAt,
          });
          return next;
        });
      },
    );
  }, [children.ids]);

  const select = useCallback(
    (
      processes: ReadonlyMap<string, ProcessInfo>,
      observedAt: number | undefined,
      listReceivedAt: number | undefined,
    ) => {
      const listed = processes.get(sessionId);
      const detailReceivedAt =
        providerChildrenFromSession && receivedAt(providerChildrenFromSession);
      const native = newestProviderChildren(
        {
          providerChildren: providerChildrenFromSession,
          providerChildrenObservedAt: detailReceivedAt,
        },
        listed,
        listReceivedAt,
      );
      const created: SessionSubagent[] = [];
      for (const id of children.ids) {
        const row = createdSubagent(
          id,
          children.recordsById.get(id),
          processes.get(id),
          observedAt,
          livePhaseById.get(id),
          relationships.get(id),
          basePath,
          Boolean(underBoss),
          members.get(id),
        );
        if (row) created.push(row);
      }
      return {
        created,
        listedTurn: providerChildTurn(listed?.state, listed?.liveness),
        native: {
          children: native ?? NO_CHILDREN,
          receivedAt:
            (native === providerChildrenFromSession
              ? detailReceivedAt
              : listReceivedAt) ?? 0,
        },
      };
    },
    [
      children,
      livePhaseById,
      relationships,
      members,
      underBoss,
      basePath,
      sessionId,
      providerChildrenFromSession,
    ],
  );
  const { created, listedTurn, native } = useSelectedProcesses(
    select,
    normalizedJsonEqual,
  );
  const { shown: nativeChildren } = useLiveProviderChildren({
    ...native,
    liveness: options.sessionLiveness,
    processId: options.processId,
  });
  const nativeRows = useNativeSubagents(nativeChildren, listedTurn, options);
  return useMemo(() => {
    const running = new Set(
      nativeRows.flatMap(({ id, status }) =>
        status === "running" ? [id] : [],
      ),
    );
    return {
      groups: groupSessionSubagents(
        createdApart ? created : [...created, ...nativeRows],
      ),
      // Native children have their own outcomes and are never boss members.
      nativeGroups:
        createdApart && nativeRows.length
          ? groupSessionSubagents(nativeRows)
          : undefined,
      /** The native children with a row that says they are running. */
      runningChildren: nativeChildren.filter(({ id }) => running.has(id)),
    };
  }, [created, createdApart, nativeChildren, nativeRows]);
}
