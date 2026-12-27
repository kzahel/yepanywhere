import {
  type FleetHostSummary,
  type FleetInboxResponse,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getFleetInbox,
  isFleetRefused,
  subscribeFleetEvents,
} from "../api/fleetInbox";
import { useOptionalAuth } from "../contexts/AuthContext";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { isRemoteClient } from "../lib/connection";
import { keepFleetRowOrder } from "../lib/fleetInboxHierarchy";
import { useActingPrincipal } from "./useActingPrincipal";
import { useVersion } from "./useVersion";

/**
 * - `off`: no request.
 * - `probe`: one snapshot read, to learn whether any server is paired.
 * - `live`: follow the event stream.
 */
type FleetInboxMode = "off" | "probe" | "live";

export interface FleetInboxState {
  /** Live updates keep each tier's rows in the order they were shown. */
  snapshot: FleetInboxResponse | null;
  /** Changes when `snapshot` takes the server's row order instead. */
  orderVersion: number;
  /** No snapshot yet and one is on its way. */
  loading: boolean;
  /** A failure while live. The last snapshot stays on screen. */
  error: Error | null;
  /**
   * The server refused the fleet routes or does not serve them: this browser
   * is not its authenticated owner. Nothing is retried.
   */
  unavailable: boolean;
  /**
   * Read the snapshot now and take the server's row order, most recent first.
   * Settles once the read has answered or failed; a failure is in `error`.
   */
  refresh: () => Promise<void>;
  refreshing: boolean;
}

/** What one server's feed has shown so far. */
interface Feed {
  sourceKey: string;
  snapshot: FleetInboxResponse | null;
  orderVersion: number;
  error: Error | null;
  unavailable: boolean;
  /** The current attempt has answered or failed. */
  settled: boolean;
}

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 30000;

const emptyFeed = (sourceKey: string): Feed => ({
  sourceKey,
  snapshot: null,
  orderVersion: 0,
  error: null,
  unavailable: false,
  settled: false,
});

function replaceHost(
  snapshot: FleetInboxResponse | null,
  host: FleetHostSummary,
): FleetInboxResponse | null {
  if (!snapshot) return snapshot;
  const at = snapshot.hosts.findIndex(
    ({ serverId }) => serverId === host.serverId,
  );
  // A host this snapshot does not list arrives with the reread that follows.
  if (at === -1) return snapshot;
  const hosts = [...snapshot.hosts];
  hosts[at] = host;
  return { ...snapshot, hosts };
}

const asError = (failure: unknown) =>
  failure instanceof Error ? failure : new Error(String(failure));

/**
 * The hub's Fleet Inbox for the server being viewed. While `live`, the stream
 * owns one abort controller and at most one reconnect timer, both released
 * when the mode changes, the source changes or the caller unmounts.
 */
export function useFleetInbox(mode: FleetInboxMode): FleetInboxState {
  const sourceKey = useClientSummarySourceKey();
  const [stored, setFeed] = useState(() => emptyFeed(sourceKey));
  // Another server's rows never stand in for this one's.
  const feed = stored.sourceKey === sourceKey ? stored : emptyFeed(sourceKey);
  const refreshRef = useRef(async () => {});
  const [pendingRefreshes, setPendingRefreshes] = useState(0);
  // Never reused, so another server's order cannot pass for this one's.
  const orderVersionRef = useRef(0);

  useEffect(() => {
    if (mode === "off") return;
    const abort = new AbortController();
    const { signal } = abort;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = INITIAL_RETRY_MS;
    let revision = -1;
    let reading = false;
    let rereadWanted = false;
    /** This visit has shown a live snapshot, whose row order updates keep. */
    let ordered = false;
    /** Refreshes the read in flight answers, and those waiting for the next. */
    let answering: Array<() => void> = [];
    let waiting: Array<() => void> = [];
    const settleAnswered = () => {
      for (const settle of answering) settle();
      answering = [];
    };
    signal.addEventListener(
      "abort",
      () => {
        settleAnswered();
        for (const settle of waiting) settle();
        waiting = [];
      },
      { once: true },
    );

    const patch = (change: (feed: Feed) => Partial<Feed>) => {
      if (signal.aborted) return;
      setFeed((current) => {
        const base =
          current.sourceKey === sourceKey ? current : emptyFeed(sourceKey);
        return { ...base, ...change(base) };
      });
    };
    const accept = (next: FleetInboxResponse, serverOrder = false) => {
      revision = next.revision;
      const settled = { error: null, settled: true };
      if (serverOrder || !ordered) {
        ordered = mode === "live";
        const orderVersion = ++orderVersionRef.current;
        patch(() => ({ snapshot: next, orderVersion, ...settled }));
      } else
        patch(({ snapshot: shown }) => ({
          snapshot: shown ? keepFleetRowOrder(shown, next) : next,
          ...settled,
        }));
    };
    patch(() => ({ error: null, settled: false }));
    /** Neither the stream nor a read is tried again. */
    const refuse = () => {
      patch(() => ({ unavailable: true, settled: true }));
      clearTimeout(retryTimer);
      abort.abort();
    };

    /**
     * One snapshot read at a time. Updates during it cost one more read, and
     * so does a refresh, even when the read before it fails.
     */
    const read = async (): Promise<void> => {
      if (reading) {
        rereadWanted = true;
        return;
      }
      reading = true;
      do {
        rereadWanted = false;
        answering = waiting;
        waiting = [];
        try {
          const next = await getFleetInbox(signal);
          if (signal.aborted) return;
          accept(next, answering.length > 0);
        } catch (failure) {
          if (signal.aborted) return;
          if (isFleetRefused(failure)) return refuse();
          rereadWanted = waiting.length > 0;
          // A probe that fails leaves the Local Inbox as it was.
          if (!rereadWanted)
            patch(() => ({
              settled: true,
              ...(mode === "live" ? { error: asError(failure) } : {}),
            }));
        }
        settleAnswered();
      } while (rereadWanted);
      reading = false;
    };
    refreshRef.current = () =>
      new Promise<void>((settle) => {
        if (signal.aborted) return settle();
        waiting.push(settle);
        void read();
      });

    if (mode === "probe") {
      void read();
      return () => abort.abort();
    }

    const reconnectLater = () => {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void follow();
      }, retryDelayMs);
      retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
    };

    const follow = async (): Promise<void> => {
      try {
        const exit = await subscribeFleetEvents(
          {
            onSnapshot: (next) => {
              if (signal.aborted) return;
              retryDelayMs = INITIAL_RETRY_MS;
              accept(next);
            },
            onHostStatus: (host) =>
              patch(({ snapshot }) => ({
                snapshot: replaceHost(snapshot, host),
              })),
            onUpdated: (next) => {
              if (signal.aborted || next <= revision) return;
              void read();
            },
          },
          signal,
        );
        if (signal.aborted || exit.kind === "aborted") return;
        if (exit.kind === "closed") reconnectLater();
        else refuse();
      } catch {
        if (signal.aborted) return;
        // The stream is down; a plain read still shows the fleet meanwhile,
        // and reports the failure if it cannot.
        void read();
        reconnectLater();
      }
    };

    void follow();
    return () => {
      abort.abort();
      clearTimeout(retryTimer);
    };
  }, [mode, sourceKey]);

  const refresh = useCallback(async () => {
    setPendingRefreshes((count) => count + 1);
    await refreshRef.current();
    setPendingRefreshes((count) => count - 1);
  }, []);

  return {
    snapshot: feed.snapshot,
    orderVersion: feed.orderVersion,
    loading: mode !== "off" && !feed.snapshot && !feed.settled,
    error: feed.error,
    unavailable: feed.unavailable,
    refresh,
    refreshing: pendingRefreshes > 0,
  };
}

/**
 * Whether the Inbox offers its Fleet scope, and whether it is showing it.
 *
 * The scope is offered when the server advertises `fleet-inbox`, the viewer
 * is its owner, and either a server is paired or the route asked for Fleet.
 * Until then the Local Inbox is all there is: a server without the
 * capability is asked nothing, and one that refuses shows no error.
 */
export function useFleetInboxScope(requested: boolean): {
  fleet: FleetInboxState;
  offered: boolean;
  active: boolean;
} {
  const { version } = useVersion();
  const { principal, resolved } = useActingPrincipal();
  const auth = useOptionalAuth();
  // `/api/fleet/*` requires an authenticated owner binding (SRP remote session,
  // desktop token/session, or owner password cookie). Skip probing an open
  // unauthenticated server so ordinary localhost loads never trigger a 403.
  const ownerAuthenticated =
    isRemoteClient() ||
    (auth !== null &&
      !auth.isLoading &&
      auth.isAuthenticated &&
      (auth.hasDesktopToken || (auth.authEnabled && !auth.authDisabledByEnv)));
  const supported =
    serverHasCapability(version, SERVER_CAPABILITIES.fleetInbox.name) &&
    resolved &&
    principal.username === null &&
    ownerAuthenticated;
  const fleet = useFleetInbox(
    !supported ? "off" : requested ? "live" : "probe",
  );
  const offered =
    supported &&
    !fleet.unavailable &&
    (requested || (fleet.snapshot?.hosts.length ?? 0) > 1);
  return { fleet, offered, active: offered && requested };
}
