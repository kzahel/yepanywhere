import { type ReactNode, useLayoutEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  peekHostScopeReturnState,
  takeHostScopeReturnState,
} from "../lib/hostScopeNavigation";
import { relayRouteHostState } from "../lib/relayRouteHost";

/**
 * Gives a host-scoped page the state its host switch carried when the switch
 * detoured through that host's sign-in (docs/tactical/203, Slice 3): the
 * login returns by URL alone, so the page waits one commit while the state
 * joins its history entry, then opens as if the switch had gone directly.
 * Nothing waits unless such a switch happened in this tab.
 */
export function HostScopeReturnState({
  hostId,
  children,
}: {
  /** The saved host the route is connected to. */
  hostId: string | null;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const waiting = hostId
    ? peekHostScopeReturnState(hostId, location.pathname)
    : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per waiting state; its entry is read at that moment.
  useLayoutEffect(() => {
    if (!hostId || waiting === null) return;
    const carried = takeHostScopeReturnState(hostId, location.pathname);
    const current =
      location.state && typeof location.state === "object"
        ? location.state
        : {};
    void navigate(
      {
        pathname: location.pathname,
        search: location.search,
        hash: location.hash,
      },
      {
        replace: true,
        state: { ...current, ...carried, ...relayRouteHostState(hostId) },
      },
    );
  }, [hostId, waiting]);

  return waiting === null ? children : null;
}
