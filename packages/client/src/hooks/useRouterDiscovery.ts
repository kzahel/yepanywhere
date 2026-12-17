import {
  SERVER_CAPABILITIES,
  serverHasCapability,
  type AgentAuthRouterOverview,
  type AgentAuthRouterSelectionEntry,
  type AgentAuthRouterSelectionList,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useI18n } from "../i18n";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import { useVersion } from "./useVersion";

const EMPTY = {
  data: null,
  routers: [],
  defaultRouterId: null,
  failedRouters: [],
  busy: false,
  error: false,
  loaded: false,
} satisfies DiscoveryState;

interface DiscoveryState extends AgentAuthRouterSelectionList {
  data: AgentAuthRouterOverview | null;
  failedRouters: AgentAuthRouterSelectionEntry[];
  busy: boolean;
  error: boolean;
  loaded: boolean;
}

const pending = new Map<string, Promise<AgentAuthRouterSelectionList>>();

export function useRouterDiscovery(provider: string | null, enabled: boolean) {
  const source = useClientSummarySourceKey();
  const { t } = useI18n();
  const { version } = useVersion();
  const supportsMulti = serverHasCapability(
    version,
    SERVER_CAPABILITIES.agentAuthRouterMulti.name,
  );
  const legacyLabel = t("routerLocalLabel");
  const key = `${source}:${provider}:${supportsMulti}:${enabled}`;
  const [state, setState] = useState<DiscoveryState & { key: string }>({
    ...EMPTY,
    key,
  });
  const generation = useRef(0);
  const activeKey = useRef<string | null>(null);
  const needsFreshRead = useRef(false);
  const reload = useCallback(
    async (connectionChanged = false) => {
      if (
        !enabled ||
        activeKey.current !== key ||
        (provider !== "claude" &&
          provider !== "codex" &&
          provider !== "antigravity")
      )
        return;
      const id = ++generation.current;
      setState((old) => ({
        ...(old.key === key ? old : EMPTY),
        key,
        busy: true,
      }));
      let job = pending.get(key);
      needsFreshRead.current ||= connectionChanged;
      if (needsFreshRead.current && job) {
        await job.catch(() => {});
        if (id !== generation.current) return;
        job = pending.get(key);
      }
      needsFreshRead.current = false;
      if (!job) {
        job = (
          supportsMulti
            ? api.routerConnectionsSelection(provider)
            : api.routerSelection(provider).then(
                (overview): AgentAuthRouterSelectionList => ({
                  defaultRouterId: null,
                  routers: overview
                    ? [
                        {
                          routerId: "",
                          connectionId: "",
                          label: legacyLabel,
                          kind: "local",
                          isDefault: true,
                          overview,
                        },
                      ]
                    : [],
                }),
              )
        ).finally(() => pending.delete(key));
        pending.set(key, job);
      }
      try {
        const result = await job;
        if (id !== generation.current) return;
        const { routers } = result;
        const failedRouters = routers.filter((router) => router.error);
        const data =
          routers.find(
            (router) => router.isDefault && !router.error && router.overview,
          )?.overview ??
          routers.find((router) => !router.error && router.overview)
            ?.overview ??
          null;
        setState({
          ...result,
          key,
          routers,
          data,
          failedRouters,
          busy: false,
          error:
            failedRouters.length > 0 &&
            failedRouters.length === routers.length &&
            !data,
          loaded: true,
        });
      } catch {
        if (id === generation.current)
          setState((old) => ({
            ...old,
            key,
            busy: false,
            error: true,
            loaded: true,
          }));
      }
    },
    [enabled, provider, key, supportsMulti, legacyLabel],
  );
  useEffect(() => {
    activeKey.current = key;
    void reload();
    const visible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const connectionChanged = () => void reload(true);
    window.addEventListener("focus", visible);
    window.addEventListener("pageshow", visible);
    window.addEventListener("online", visible);
    window.addEventListener("router-connection-changed", connectionChanged);
    document.addEventListener("visibilitychange", visible);
    return () => {
      activeKey.current = null;
      needsFreshRead.current = false;
      generation.current++;
      window.removeEventListener("focus", visible);
      window.removeEventListener("pageshow", visible);
      window.removeEventListener("online", visible);
      window.removeEventListener(
        "router-connection-changed",
        connectionChanged,
      );
      document.removeEventListener("visibilitychange", visible);
    };
  }, [key, reload]);
  return {
    ...(enabled && state.key === key ? state : EMPTY),
    supportsMulti,
    reload,
  };
}
