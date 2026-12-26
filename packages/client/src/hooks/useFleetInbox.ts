import {
  type FleetHostSummary,
  type FleetInboxResponse,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import {
  getFleetInbox,
  isFleetRefused,
  subscribeFleetEvents,
} from "../api/fleetInbox";
import { useOptionalAuth } from "../contexts/AuthContext";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { isRemoteClient } from "../lib/connection";
import { useActingPrincipal } from "./useActingPrincipal";
import { useVersion } from "./useVersion";

/**
 * - `off`: no request.
 * - `probe`: one snapshot read, to learn whether any server is paired.
 * - `live`: follow the event stream.
 */
type FleetInboxMode = "off" | "probe" | "live";

export interface FleetInboxState {
  snapshot: FleetInboxResponse | null;
  /** No snapshot yet and one is on its way. */
  loading: boolean;
  /** A failure while live. The last snapshot stays on screen. */
  error: Error | null;
  /**
   * The server refused the fleet routes or does not serve them: this browser
   * is not its authenticated owner. Nothing is retried.
   */
  unavailable: boolean;
}

/** What one server's feed has shown so far. */
interface Feed {
  sourceKey: string;
  snapshot: FleetInboxResponse | null;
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

  useEffect(() => {
    if (mode === "off") return;
    const abort = new AbortController();
    const { signal } = abort;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = INITIAL_RETRY_MS;
    let revision = -1;
    let reading = false;
    let rereadWanted = false;

    const patch = (change: (feed: Feed) => Partial<Feed>) => {
      if (signal.aborted) return;
      setFeed((current) => {
        const base =
          current.sourceKey === sourceKey ? current : emptyFeed(sourceKey);
        return { ...base, ...change(base) };
      });
    };
    const accept = (snapshot: FleetInboxResponse) => {
      revision = snapshot.revision;
      patch(() => ({ snapshot, error: null, settled: true }));
    };
    patch(() => ({ error: null, settled: false }));
    /** Neither the stream nor a read is tried again. */
    const refuse = () => {
      patch(() => ({ unavailable: true, settled: true }));
      clearTimeout(retryTimer);
      abort.abort();
    };

    /** One snapshot read at a time; updates during it cost one more read. */
    const read = async (): Promise<void> => {
      if (reading) {
        rereadWanted = true;
        return;
      }
      reading = true;
      try {
        do {
          rereadWanted = false;
          const next = await getFleetInbox(signal);
          if (signal.aborted) return;
          accept(next);
        } while (rereadWanted);
      } catch (failure) {
        if (isFleetRefused(failure)) refuse();
        // A probe that fails leaves the Local Inbox as it was.
        else
          patch(() => ({
            settled: true,
            ...(mode === "live" ? { error: asError(failure) } : {}),
          }));
      } finally {
        reading = false;
      }
    };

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

  return {
    snapshot: feed.snapshot,
    loading: mode !== "off" && !feed.snapshot && !feed.settled,
    error: feed.error,
    unavailable: feed.unavailable,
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
