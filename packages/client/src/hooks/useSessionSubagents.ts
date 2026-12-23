import type {
  AgentActivity,
  PendingInputType,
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
import {
  firstDefinedProviderChildren,
  providerChildSessionHref,
} from "../lib/providerChildSessions";
import {
  liveProviderChildEvidence,
  liveProviderChildren,
} from "../lib/liveProviderChildren";
import {
  type ProviderChildDisplayStatus,
  providerChildTurn,
} from "../lib/providerChildStatus";
import { groupSessionSubagents } from "../lib/sessionSubagentGroups";
import { useActingPrincipal } from "./useActingPrincipal";
import { type ProcessInfo, useSelectedProcesses } from "./useProcesses";
import { useProviderChildStatuses } from "./useProviderChildStatuses";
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
  /** This server owns the session's live provider process. */
  ownsProcess: boolean;
  sessionLiveness: SessionLivenessSnapshot | null | undefined;
}

type CreatedSessionStatus =
  | "generating"
  | "waiting"
  | "waiting-input"
  | "background"
  | "finished";

interface SubagentDetails {
  id: string;
  href: string;
  title?: string;
  updatedAt?: string;
}

export type SessionSubagent = SubagentDetails &
  (
    | {
        kind: "created_session";
        status: CreatedSessionStatus;
        provider?: ProviderName;
        model?: string;
        pendingInputType?: PendingInputType;
        unread: boolean;
      }
    | {
        kind: "provider_child";
        status: ProviderChildDisplayStatus;
        agentType?: string;
        pendingInputType?: undefined;
        unread?: undefined;
      }
  );

function sessionHref(basePath: string, projectId: string, sessionId: string) {
  return `${basePath.replace(/\/$/, "")}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}`;
}

interface CreatedSessionRelationship {
  projectId: string;
  provider: ProviderName;
  title?: string;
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

function createdSubagent(
  id: string,
  record: SessionCollectionRecord | undefined,
  process: ProcessInfo | undefined,
  processObservedAt: number | undefined,
  livePhase: LivePhaseEntry | undefined,
  relationship: CreatedSessionRelationship | undefined,
  basePath: string,
): SessionSubagent | undefined {
  const projectId =
    record?.projectId ?? process?.projectId ?? relationship?.projectId;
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
  const pendingInputType = owned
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
  let status: CreatedSessionStatus = "finished";
  if (owned) {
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

  const updatedAt = [
    record?.updatedAt,
    liveness?.lastStateChangeAt ?? undefined,
    liveness?.lastProviderMessageAt ?? undefined,
    process?.startedAt,
  ].reduce<string | undefined>(
    (latest, candidate) =>
      timestamp(candidate) > timestamp(latest) ? candidate : latest,
    relationship?.updatedAt,
  );
  return {
    kind: "created_session",
    id,
    href: sessionHref(basePath, projectId, id),
    title:
      record?.customTitle ||
      record?.title ||
      process?.sessionTitle ||
      relationship?.title,
    provider: process?.provider ?? record?.provider ?? relationship?.provider,
    model: process?.model ?? record?.model,
    updatedAt,
    pendingInputType,
    status,
    unread: record?.hasUnread === true,
  };
}

/** The session's native children under what its live process reports. */
function useLiveProviderChildren(
  children: ProviderChildSessionSummary[],
  { ownsProcess, sessionLiveness }: SessionSubagentsOptions,
): ProviderChildSessionSummary[] {
  const evidence = liveProviderChildEvidence(sessionLiveness, ownsProcess);
  const [hadEvidence, setHadEvidence] = useState(false);
  if (evidence && !hadEvidence) setHadEvidence(true);
  const current = liveProviderChildren(
    children,
    evidence,
    hadEvidence && !evidence,
  );
  // Liveness repeats every few seconds; equal children keep their identity.
  const [stable, setStable] = useState(current);
  if (stable === current || normalizedJsonEqual(stable, current)) return stable;
  setStable(current);
  return current;
}

/**
 * Rows for the native children, and whether the rail must wait to name them.
 * The session read says who owns the process but not whether it is in a turn,
 * so until the stream or the process list does, a recently active child that
 * nothing reports on could be running or finished.
 */
function useNativeSubagents(
  children: readonly ProviderChildSessionSummary[],
  listedActivity: AgentActivity | undefined,
  options: SessionSubagentsOptions,
): { rows: SessionSubagent[]; undecided: boolean } {
  const { basePath, projectId, sessionId, processState, sessionLiveness } =
    options;
  const activity =
    options.ownsProcess && !sessionLiveness && processState === "idle"
      ? listedActivity
      : processState;
  const turnKnown = activity !== undefined;
  const statuses = useProviderChildStatuses(
    children,
    turnKnown ? providerChildTurn(activity, sessionLiveness) : { inTurn: true },
  );
  const undecided =
    !turnKnown &&
    children.some(
      ({ id, status }) => !status && statuses.get(id) === "running",
    );
  const rows = useMemo<SessionSubagent[]>(
    () =>
      children.map((child) => ({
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
      })),
    [basePath, children, projectId, sessionId, statuses],
  );
  return { rows, undecided };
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
  const relationships = useMemo(
    () => (isLimited ? new Map() : relationshipChildren(page, sessionId)),
    [isLimited, page, sessionId],
  );
  const relationshipIds = useMemo(
    () => new Set<string>(relationships.keys()),
    [relationships],
  );
  const records = useCreatedSessionRecords(
    isLimited ? "" : sessionId,
    isLimited ? EMPTY_IDS : relationshipIds,
  );
  const children = useMemo(() => {
    if (isLimited) {
      return {
        recordsById: new Map<string, SessionCollectionRecord>(),
        ids: EMPTY_IDS,
      };
    }
    const recordsById = new Map(records.map((record) => [record.id, record]));
    const ids = new Set([...recordsById.keys(), ...relationshipIds]);
    return { recordsById, ids };
  }, [isLimited, records, relationshipIds]);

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
    ) => {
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
        );
        if (row) created.push(row);
      }
      return {
        created,
        // Undefined until the process list has loaded.
        listedActivity:
          observedAt === undefined
            ? undefined
            : (processes.get(sessionId)?.state ?? ("idle" as const)),
        native: firstDefinedProviderChildren(
          processes.get(sessionId)?.providerChildren,
          providerChildrenFromSession,
        ),
      };
    },
    [
      children,
      livePhaseById,
      relationships,
      basePath,
      sessionId,
      providerChildrenFromSession,
    ],
  );
  const { created, listedActivity, native } = useSelectedProcesses(
    select,
    normalizedJsonEqual,
  );
  const nativeChildren = useLiveProviderChildren(native, options);
  const { rows: nativeRows, undecided } = useNativeSubagents(
    nativeChildren,
    listedActivity,
    options,
  );
  return useMemo(
    () => ({
      groups: groupSessionSubagents(
        undecided ? [] : [...created, ...nativeRows],
      ),
      nativeChildren,
    }),
    [created, nativeChildren, nativeRows, undecided],
  );
}
