import type {
  AgentActivity,
  ProviderChildSessionSummary,
  PublicShareDelegationMember,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import { type ReactNode, createContext, useContext, useMemo } from "react";
import {
  useKnownChildTurn,
  useProviderChildStatuses,
} from "../hooks/useProviderChildStatuses";
import { useLiveProviderChildren } from "../hooks/useSessionSubagents";
import { childProcessId, currentRecord } from "../lib/liveProviderChildren";
import { notifiedChildOutcomes } from "../lib/notifiedChildOutcomes";
import { providerChildTurn } from "../lib/providerChildStatus";
import { receivedAt } from "../lib/receivedAt";
import {
  type LaunchedChild,
  type SubagentLaunches,
  childrenWithSavedOutcomes,
  findLaunchedChild,
} from "../lib/subagentLaunch";
import type { Message, SessionStatus } from "../types";

const NO_LAUNCHES: SubagentLaunches = {
  children: [],
  childIdByCall: new Map(),
};
const NO_CHILDREN: ProviderChildSessionSummary[] = [];

const SubagentLaunchContext = createContext<SubagentLaunches>(NO_LAUNCHES);

/**
 * Tells launch rows which child each call started and what it is doing, by the
 * rule of every other surface. Liveness repeats every 500 ms while a reply
 * streams, so the value changes only when a row could show something else.
 */
export function SubagentLaunchProvider({
  providerChildren = NO_CHILDREN,
  transcript: { messages, childIdByCall },
  ownership,
  streamConnected,
  processState,
  sessionLiveness,
  children,
}: {
  providerChildren?: ProviderChildSessionSummary[];
  transcript: {
    /** Read for the outcomes that the parent was told. */
    messages: readonly Message[];
    /** Launch call to child id, from child frames and lookups. */
    childIdByCall: ReadonlyMap<string, string>;
  };
  ownership: SessionStatus;
  /** The session stream is open, so that process can report. */
  streamConnected: boolean;
  processState: AgentActivity | null | undefined;
  sessionLiveness: SessionLivenessSnapshot | null | undefined;
  children: ReactNode;
}) {
  const processId = childProcessId(ownership);
  const live = useLiveProviderChildren({
    children: providerChildren,
    receivedAt: receivedAt(providerChildren) ?? 0,
    liveness: sessionLiveness,
    processId,
  });
  const { shown } = live;
  const record = currentRecord(live);
  const known = useMemo(
    () =>
      childrenWithSavedOutcomes(shown, record, notifiedChildOutcomes(messages)),
    [shown, record, messages],
  );
  const turn = useKnownChildTurn(
    processId,
    providerChildTurn(processState, sessionLiveness),
  );
  const statuses = useProviderChildStatuses(known, turn);
  // The session read names the owner but not its turn. Until the stream does,
  // a child that nobody reports on could be running or finished, and its row
  // says only that it was launched.
  const turnUnknown =
    Boolean(processId) &&
    !streamConnected &&
    !sessionLiveness &&
    processState === "idle";
  const described = JSON.stringify(
    known.map(
      ({
        id,
        title,
        agentType,
        toolUseId,
        status,
        settled,
        saved,
      }): LaunchedChild => ({
        id,
        title,
        agentType,
        toolUseId,
        status:
          turnUnknown && !status && !settled ? undefined : statuses.get(id),
        reported: status ?? (settled && "settled"),
        saved,
      }),
    ),
  );
  const value = useMemo<SubagentLaunches>(
    () => ({
      children: JSON.parse(described) as LaunchedChild[],
      childIdByCall,
    }),
    [described, childIdByCall],
  );
  return (
    <SubagentLaunchContext.Provider value={value}>
      {children}
    </SubagentLaunchContext.Provider>
  );
}

/**
 * The same for a share viewer, who has the server's list of included children
 * and no process to watch. A child that stopped says only that it finished.
 */
export function SharedSubagentLaunchProvider({
  members,
  parentKey,
  children,
}: {
  members: readonly PublicShareDelegationMember[];
  /** The member whose transcript holds the launch calls. */
  parentKey: string;
  children: ReactNode;
}) {
  const value = useMemo<SubagentLaunches>(
    () => ({
      children: members
        .filter(
          (member) =>
            member.kind === "subagent" &&
            (!member.parentKey || member.parentKey === parentKey),
        )
        .map(({ key, title, toolUseId, state }) => ({
          id: key,
          title,
          toolUseId,
          status: state === "working" ? "running" : undefined,
          reported:
            state === "working"
              ? "running"
              : state === "stopped"
                ? "settled"
                : undefined,
        })),
      childIdByCall: NO_LAUNCHES.childIdByCall,
    }),
    [members, parentKey],
  );
  return (
    <SubagentLaunchContext.Provider value={value}>
      {children}
    </SubagentLaunchContext.Provider>
  );
}

/** The session's children, for a row that names several of them. */
export function useSubagentLaunches(): SubagentLaunches {
  return useContext(SubagentLaunchContext);
}

/** The child that a launch or follow-up call refers to, when it is known. */
export function useLaunchedChild(
  launch: Parameters<typeof findLaunchedChild>[1],
): LaunchedChild | undefined {
  return findLaunchedChild(useSubagentLaunches(), launch);
}
