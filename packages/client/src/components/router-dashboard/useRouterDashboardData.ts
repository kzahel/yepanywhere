import { useCallback, useEffect, useRef, useState } from "react";
import {
  SERVER_CAPABILITIES,
  serverHasCapability,
  type AgentAuthRouterOverview,
  type AgentAuthRouterRecovery,
} from "@yep-anywhere/shared";
import type {
  AgentAuthRouterDashboardActivity,
  AgentAuthRouterDashboardCost,
  AgentAuthRouterDashboardLive,
  AgentAuthRouterDashboardRange,
  AgentAuthRouterDashboardRequest,
  AgentAuthRouterDashboardSession,
  AgentAuthRouterDashboardSnapshot,
} from "@yep-anywhere/shared/agent-auth-router";
import { api } from "../../api/client";
import {
  fetchRouterDashboard,
  isRevokedRouterError,
  streamRouterDashboard,
} from "../../api/routerDashboard";
import { useActingPrincipal } from "../../hooks/useActingPrincipal";
import { useVersion } from "../../hooks/useVersion";

export type DashboardRange = Extract<
  AgentAuthRouterDashboardRange,
  "1h" | "24h" | "30d"
>;

const MAX_REQUESTS = 50;
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const REFRESH_ALL_CONCURRENCY = 3;

function readDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible";
}

function mergeRequest(
  list: AgentAuthRouterDashboardRequest[],
  incoming: AgentAuthRouterDashboardRequest,
): AgentAuthRouterDashboardRequest[] {
  const existingIndex = list.findIndex((item) => item.id === incoming.id);
  if (existingIndex === -1) {
    return [incoming, ...list].slice(0, MAX_REQUESTS);
  }
  const next = [...list];
  next[existingIndex] = incoming;
  return next;
}

export interface RouterDashboardState {
  ready: boolean;
  isLimitedUser: boolean;
  supportsRouter: boolean;
  supportsMulti: boolean;
  supportsPools: boolean;
  supportsDashboard: boolean;
  routers: AgentAuthRouterRecovery[];
  routersLoading: boolean;
  routersError: string;
  selectedRouterId: string | null;
  selectRouter: (id: string) => void;
  activeRouter: AgentAuthRouterRecovery | null;
  range: DashboardRange;
  setRange: (range: DashboardRange) => void;
  telemetryActive: boolean;
  streamConnected: boolean;
  streamRevoked: boolean;
  grantAll: boolean;
  showFableQuota: boolean;
  limitResetsEnabled: boolean;
  overview: AgentAuthRouterOverview | null;
  live: AgentAuthRouterDashboardLive | null;
  requests: AgentAuthRouterDashboardRequest[];
  sessions: AgentAuthRouterDashboardSession[];
  activity: AgentAuthRouterDashboardActivity | null;
  cost: AgentAuthRouterDashboardCost | null;
  dataLoading: boolean;
  dataError: string;
  refreshingAccounts: ReadonlySet<string>;
  refreshAccount: (accountId: string) => Promise<void>;
  refreshAllAccounts: (accountIds: readonly string[]) => Promise<void>;
  reloadRouters: () => Promise<void>;
}

export function useRouterDashboardData(): RouterDashboardState {
  const { version, loading: versionLoading } = useVersion();
  const { principal, resolved: principalResolved } = useActingPrincipal();
  const isLimitedUser = principal.username !== null;
  const ready = principalResolved && (!versionLoading || version !== null);

  const supportsRouter = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouter.name,
  );
  const supportsMulti = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterMulti.name,
  );
  const supportsPools = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterPools.name,
  );
  const supportsRecovery = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterRecovery.name,
  );
  const supportsDashboard = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterDashboard.name,
  );

  const [routers, setRouters] = useState<AgentAuthRouterRecovery[]>([]);
  const [routersLoading, setRoutersLoading] = useState(false);
  const [routersError, setRoutersError] = useState("");
  const [selectedRouterId, setSelectedRouterId] = useState<string | null>(null);
  const [range, setRange] = useState<DashboardRange>("1h");
  const [visible, setVisible] = useState(readDocumentVisible);

  const [telemetryActive, setTelemetryActive] = useState(false);
  const [streamConnected, setStreamConnected] = useState(false);
  const [streamRevoked, setStreamRevoked] = useState(false);
  const [grantAll, setGrantAll] = useState(false);
  const [showFableQuota, setShowFableQuota] = useState(true);
  const [limitResetsEnabled, setLimitResetsEnabled] = useState(true);
  const [overview, setOverview] = useState<AgentAuthRouterOverview | null>(
    null,
  );
  const [live, setLive] = useState<AgentAuthRouterDashboardLive | null>(null);
  const [requests, setRequests] = useState<AgentAuthRouterDashboardRequest[]>(
    [],
  );
  const [sessions, setSessions] = useState<AgentAuthRouterDashboardSession[]>(
    [],
  );
  const [activity, setActivity] =
    useState<AgentAuthRouterDashboardActivity | null>(null);
  const [cost, setCost] = useState<AgentAuthRouterDashboardCost | null>(null);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState("");
  const [refreshingAccounts, setRefreshingAccounts] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const unsupportedRoutersRef = useRef<Set<string>>(new Set());
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => setVisible(readDocumentVisible());
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const routersRequestId = useRef(0);
  const reloadRouters = useCallback(async () => {
    if (!ready || isLimitedUser || !supportsRouter) {
      setRouters([]);
      setSelectedRouterId(null);
      setRoutersLoading(false);
      setRoutersError("");
      return;
    }
    const reqId = ++routersRequestId.current;
    setRoutersLoading(true);
    setRoutersError("");
    try {
      let list: AgentAuthRouterRecovery[] = [];
      let defaultRouterId: string | null = null;
      if (supportsMulti) {
        const result = await api.routerConnectionsRecovery();
        if (reqId !== routersRequestId.current) return;
        list = result.routers.filter((r) => r.state !== "disconnected");
        defaultRouterId = result.defaultRouterId;
      } else if (supportsRecovery) {
        const result = await api.routerRecovery();
        if (reqId !== routersRequestId.current) return;
        if (result.state !== "disconnected") {
          list = [
            {
              ...result,
              id: result.id ?? result.routerId ?? "default",
              label: result.label ?? result.host ?? "Local router",
              isDefault: true,
            },
          ];
          defaultRouterId = result.routerId;
        }
      } else {
        const result = await api.routerStatus();
        if (reqId !== routersRequestId.current) return;
        if (result.state !== "disconnected") {
          list = [
            {
              ...result,
              id: result.id ?? result.routerId ?? "default",
              label: result.label ?? result.host ?? "Local router",
              isDefault: true,
              checkedAt: new Date().toISOString(),
              reachable: result.state === "connected",
              pendingCancellations: 0,
              accounts: [],
            },
          ];
          defaultRouterId = result.routerId;
        }
      }
      setRouters(list);
      setSelectedRouterId((current) => {
        if (current && list.some((r) => (r.id ?? r.routerId) === current)) {
          return current;
        }
        const preferred =
          list.find((r) => r.isDefault) ??
          list.find((r) => r.routerId && r.routerId === defaultRouterId) ??
          list.find((r) => r.state === "connected") ??
          list[0];
        return preferred ? (preferred.id ?? preferred.routerId ?? null) : null;
      });
    } catch (failure) {
      if (reqId !== routersRequestId.current) return;
      setRoutersError(
        failure instanceof Error ? failure.message : "Failed to load routers",
      );
    } finally {
      if (reqId === routersRequestId.current) setRoutersLoading(false);
    }
  }, [ready, isLimitedUser, supportsRouter, supportsMulti, supportsRecovery]);

  useEffect(() => {
    void reloadRouters();
    const onChanged = () => void reloadRouters();
    window.addEventListener("router-connection-changed", onChanged);
    return () => {
      routersRequestId.current++;
      window.removeEventListener("router-connection-changed", onChanged);
    };
  }, [reloadRouters]);

  const activeRouter =
    routers.find((r) => (r.id ?? r.routerId) === selectedRouterId) ?? null;
  const activeConnectionId = activeRouter?.id ?? null;
  const activeConnected = activeRouter?.state === "connected";

  const activeConnectionIdRef = useRef<string | null>(activeConnectionId);
  const routerGenerationRef = useRef(0);
  if (activeConnectionIdRef.current !== activeConnectionId) {
    activeConnectionIdRef.current = activeConnectionId;
    routerGenerationRef.current += 1;
  }

  const resetTelemetryState = useCallback(() => {
    setTelemetryActive(false);
    setStreamConnected(false);
    setStreamRevoked(false);
    setGrantAll(false);
    setShowFableQuota(true);
    setLimitResetsEnabled(true);
    setLive(null);
    setRequests([]);
    setSessions([]);
    setActivity(null);
    setCost(null);
  }, []);

  const applySnapshot = useCallback(
    (snapshot: AgentAuthRouterDashboardSnapshot, isStream: boolean) => {
      setTelemetryActive(true);
      setStreamConnected(isStream);
      setStreamRevoked(false);
      setGrantAll(snapshot.grantAll);
      setShowFableQuota(snapshot.showFableQuota);
      setLimitResetsEnabled(snapshot.limitResetsEnabled);
      setOverview(snapshot.overview);
      setLive(snapshot.live);
      setRequests(snapshot.requests.slice(0, MAX_REQUESTS));
      setSessions(snapshot.sessions);
      setActivity(snapshot.activity);
      setCost(snapshot.cost);
      setDataLoading(false);
      setDataError("");
    },
    [],
  );

  // Clear stale data and in-flight refresh badges when switching router tabs.
  useEffect(() => {
    void activeConnectionId;
    setOverview(null);
    setDataError("");
    setRefreshingAccounts(new Set());
    resetTelemetryState();
  }, [activeConnectionId, resetTelemetryState]);

  // Fallback overview loader (when server lacks agent-auth-router-dashboard
  // or upstream AAR does not support dashboard-telemetry-v1).
  const loadFallbackOverview = useCallback(
    async (connectionId: string | null, signal: AbortSignal) => {
      setDataLoading(true);
      setDataError("");
      try {
        if (supportsMulti && connectionId) {
          const result = await api.routerConnectionOverview(connectionId, {});
          if (signal.aborted) return;
          setOverview(result);
        } else if (supportsPools) {
          const result = await api.routerOverview({});
          if (signal.aborted) return;
          setOverview(result);
        } else {
          const result = await api.routerAccounts();
          if (signal.aborted) return;
          setOverview({
            observedAt: new Date().toISOString(),
            quotaFreshSeconds: 120,
            pools: [],
            accounts: result.accounts.map((account) => ({
              ...account,
              freshness: "unknown" as const,
              models: [],
              catalogAt: null,
              attemptedAt: null,
              error: null,
              quota: null,
              windows: [],
            })),
          });
        }
      } catch (failure) {
        if (signal.aborted) return;
        if (isRevokedRouterError(failure)) {
          setStreamRevoked(true);
          setDataError("");
          return;
        }
        setDataError(
          failure instanceof Error
            ? failure.message
            : "Failed to load router overview",
        );
      } finally {
        if (!signal.aborted) setDataLoading(false);
      }
    },
    [supportsMulti, supportsPools],
  );

  // Main data/stream lifecycle effect:
  // - Never calls /dashboard or /dashboard/stream when server lacks capability.
  // - Opens SSE ONLY while mounted AND document.visibilityState === "visible".
  // - Immediately aborts on unmount, tab switch, range change, or hidden tab.
  useEffect(() => {
    if (!ready || isLimitedUser || !supportsRouter || !activeConnected) {
      setStreamConnected(false);
      setDataLoading(false);
      return;
    }

    const abortController = new AbortController();
    const { signal } = abortController;

    if (!supportsDashboard || !activeConnectionId) {
      resetTelemetryState();
      void loadFallbackOverview(activeConnectionId, signal);
      return () => {
        abortController.abort();
      };
    }

    if (unsupportedRoutersRef.current.has(activeConnectionId)) {
      resetTelemetryState();
      void loadFallbackOverview(activeConnectionId, signal);
      return () => {
        abortController.abort();
      };
    }

    if (!visible) {
      setStreamConnected(false);
      return () => {
        abortController.abort();
      };
    }

    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = INITIAL_RETRY_MS;
    let active = true;

    const connectStream = async () => {
      if (!active || signal.aborted) return;
      setDataLoading((prev) => prev || overviewRef.current === null);
      try {
        const exit = await streamRouterDashboard(
          activeConnectionId,
          range,
          {
            onSnapshot: (snapshot) => {
              if (!active || signal.aborted) return;
              retryDelayMs = INITIAL_RETRY_MS;
              applySnapshot(snapshot, true);
            },
            onLive: (nextLive) => {
              if (!active || signal.aborted) return;
              setLive(nextLive);
            },
            onRequest: (nextRequest) => {
              if (!active || signal.aborted) return;
              setRequests((current) => mergeRequest(current, nextRequest));
            },
            onOverview: (nextOverview) => {
              if (!active || signal.aborted) return;
              setOverview(nextOverview);
            },
            onRevoked: () => {
              if (!active || signal.aborted) return;
              setStreamConnected(false);
              setStreamRevoked(true);
            },
          },
          signal,
        );
        if (!active || signal.aborted) return;
        setStreamConnected(false);
        if (exit.kind === "unsupported") {
          unsupportedRoutersRef.current.add(activeConnectionId);
          resetTelemetryState();
          const fallback = await fetchRouterDashboard(
            activeConnectionId,
            range,
            signal,
          );
          if (!active || signal.aborted) return;
          if (fallback.telemetrySupported) {
            applySnapshot(fallback, false);
          } else {
            setOverview(fallback.overview);
            setDataLoading(false);
            setDataError("");
          }
          return;
        }
        if (exit.kind === "revoked" || exit.kind === "aborted") {
          setDataLoading(false);
          return;
        }
        // Stream closed cleanly; schedule bounded reconnect while visible.
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void connectStream();
        }, retryDelayMs);
        retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
      } catch (failure) {
        if (!active || signal.aborted) return;
        setStreamConnected(false);
        setDataLoading(false);
        if (isRevokedRouterError(failure)) {
          setStreamRevoked(true);
          setDataError("");
          return;
        }
        setDataError(
          failure instanceof Error
            ? failure.message
            : "Router dashboard stream disconnected",
        );
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void connectStream();
        }, retryDelayMs);
        retryDelayMs = Math.min(MAX_RETRY_MS, retryDelayMs * 2);
      }
    };

    void connectStream();

    return () => {
      active = false;
      clearTimeout(retryTimer);
      abortController.abort();
      setStreamConnected(false);
    };
  }, [
    ready,
    isLimitedUser,
    supportsRouter,
    supportsDashboard,
    activeConnected,
    activeConnectionId,
    range,
    visible,
    applySnapshot,
    loadFallbackOverview,
    resetTelemetryState,
  ]);

  const refreshAccount = useCallback(
    async (accountId: string) => {
      if (!activeConnected) return;
      const targetConnectionId = activeConnectionIdRef.current;
      const generation = routerGenerationRef.current;
      const isStillCurrent = () =>
        mountedRef.current &&
        routerGenerationRef.current === generation &&
        activeConnectionIdRef.current === targetConnectionId;

      setRefreshingAccounts((current) => {
        const next = new Set(current);
        next.add(accountId);
        return next;
      });
      try {
        const updated =
          supportsMulti && targetConnectionId
            ? await api.routerConnectionRefreshOverview(targetConnectionId, {
                accountId,
              })
            : await api.routerRefreshOverview({ accountId });
        if (isStillCurrent()) {
          setOverview(updated);
          setDataError("");
        }
      } catch (failure) {
        if (isStillCurrent()) {
          setDataError(
            failure instanceof Error
              ? failure.message
              : "Failed to refresh account usage",
          );
        }
      } finally {
        if (isStillCurrent()) {
          setRefreshingAccounts((current) => {
            if (!current.has(accountId)) return current;
            const next = new Set(current);
            next.delete(accountId);
            return next;
          });
        }
      }
    },
    [activeConnected, supportsMulti],
  );

  const refreshAllAccounts = useCallback(
    async (accountIds: readonly string[]) => {
      if (!activeConnected || accountIds.length === 0) return;
      const targetConnectionId = activeConnectionIdRef.current;
      const generation = routerGenerationRef.current;
      const isStillCurrent = () =>
        mountedRef.current &&
        routerGenerationRef.current === generation &&
        activeConnectionIdRef.current === targetConnectionId;
      const queue = [...accountIds];
      const worker = async () => {
        while (queue.length > 0 && isStillCurrent()) {
          const nextId = queue.shift();
          if (nextId) await refreshAccount(nextId);
        }
      };
      const workers = Array.from(
        { length: Math.min(REFRESH_ALL_CONCURRENCY, queue.length) },
        () => worker(),
      );
      await Promise.all(workers);
    },
    [activeConnected, refreshAccount],
  );

  return {
    ready,
    isLimitedUser,
    supportsRouter,
    supportsMulti,
    supportsPools,
    supportsDashboard,
    routers,
    routersLoading,
    routersError,
    selectedRouterId,
    selectRouter: setSelectedRouterId,
    activeRouter,
    range,
    setRange,
    telemetryActive,
    streamConnected,
    streamRevoked,
    grantAll,
    showFableQuota,
    limitResetsEnabled,
    overview,
    live,
    requests,
    sessions,
    activity,
    cost,
    dataLoading,
    dataError,
    refreshingAccounts,
    refreshAccount,
    refreshAllAccounts,
    reloadRouters,
  };
}
