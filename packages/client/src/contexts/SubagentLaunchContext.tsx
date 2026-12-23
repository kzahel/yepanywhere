import type { ProviderChildEvidence } from "@yep-anywhere/shared/provider-child-status";
import { withProviderChildStatuses } from "@yep-anywhere/shared/provider-child-status";
import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  type LaunchedChild,
  type SubagentLaunches,
  describeLaunchedChildren,
  findLaunchedChild,
} from "../lib/subagentLaunch";

const NO_LAUNCHES: SubagentLaunches = {
  children: [],
  childIdByCall: new Map(),
};
const NO_CHILDREN: ProviderChildSessionSummary[] = [];
const MAX_TIMEOUT_MS = 2_147_483_647;

const SubagentLaunchContext = createContext<SubagentLaunches>(NO_LAUNCHES);

/**
 * Tells launch rows which child each call started and what it is doing. The
 * liveness record behind `evidence` is replaced every 500 ms while a reply
 * streams, so the value changes only when a row could show something else.
 */
export function SubagentLaunchProvider({
  providerChildren = NO_CHILDREN,
  childIdByCall,
  evidence,
  owned,
  inTurn,
  children,
}: {
  providerChildren?: ProviderChildSessionSummary[];
  childIdByCall: ReadonlyMap<string, string>;
  /** The provider record of the process that runs this session, if any. */
  evidence?: ProviderChildEvidence;
  /** Whether a live process owned by this server runs the session. */
  owned: boolean;
  inTurn: boolean;
  children: ReactNode;
}) {
  const [lastExpiry, setLastExpiry] = useState(0);
  const { described, nextExpiry } = useMemo(() => {
    const current = owned
      ? withProviderChildStatuses(providerChildren, evidence)
      : // Without its process a child cannot still be running.
        providerChildren.map((child) =>
          child.status === "running" ? { ...child, status: undefined } : child,
        );
    const result = describeLaunchedChildren(current, {
      inTurn,
      now: Math.max(lastExpiry, Date.now()),
    });
    return {
      described: JSON.stringify(result.children),
      nextExpiry: result.nextExpiry,
    };
  }, [providerChildren, evidence, owned, inTurn, lastExpiry]);

  useEffect(() => {
    if (nextExpiry === undefined || nextExpiry <= lastExpiry) return;
    const timer = setTimeout(
      () => setLastExpiry(Date.now()),
      Math.min(Math.max(1, nextExpiry - Date.now()), MAX_TIMEOUT_MS),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry, lastExpiry]);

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

/** The child that a launch or follow-up call refers to, when it is known. */
export function useLaunchedChild(
  launch: Parameters<typeof findLaunchedChild>[1],
): LaunchedChild | undefined {
  return findLaunchedChild(useContext(SubagentLaunchContext), launch);
}
