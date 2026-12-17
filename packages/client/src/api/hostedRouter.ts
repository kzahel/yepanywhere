import type {
  AgentAuthRouterConnectionsResponse,
  AgentAuthRouterOverview,
  AgentAuthRouterPoolInput,
  AgentAuthRouterRecoveryList,
  AgentAuthRouterSelectionList,
  AgentAuthRouterStatus,
} from "@yep-anywhere/shared";
import { fetchJSON } from "./sourceApiFetch";

export const hostedRouterApi = {
  connect: (url: string, name: string) =>
    fetchJSON<AgentAuthRouterStatus>("/agent-auth-router/hosted/connect", {
      method: "POST",
      body: JSON.stringify({ url, name }),
    }),
  pairing: () =>
    fetchJSON<AgentAuthRouterStatus>("/agent-auth-router/hosted/pairing"),
  cancel: () =>
    fetchJSON<AgentAuthRouterStatus>("/agent-auth-router/hosted/cancel", {
      method: "POST",
      body: "{}",
    }),
};

const CONNECTIONS = "/agent-auth-router/connections";
const connection = (id: string) => `${CONNECTIONS}/${encodeURIComponent(id)}`;

function post<T>(path: string, body = {}) {
  return fetchJSON<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export const agentAuthRouterConnectionApi = {
  routerConnections: () =>
    fetchJSON<AgentAuthRouterConnectionsResponse>(CONNECTIONS),
  routerConnectionsRecovery: () =>
    fetchJSON<AgentAuthRouterRecoveryList>(`${CONNECTIONS}/recovery`),
  routerConnectionsSelection: (provider: string) =>
    post<AgentAuthRouterSelectionList>(`${CONNECTIONS}/selection`, {
      provider,
    }),
  routerConnectLocal: (body: {
    socketPath?: string;
    label?: string;
    connectionId?: string;
  }) => post<AgentAuthRouterStatus>(`${CONNECTIONS}/local`, body),
  routerConnectHosted: (body: { url: string; name?: string; label?: string }) =>
    post<AgentAuthRouterStatus>(`${CONNECTIONS}/hosted`, body),
  routerUpdateConnection: (
    id: string,
    body: { label?: string | null; isDefault?: true },
  ) =>
    fetchJSON<AgentAuthRouterStatus>(connection(id), {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  routerDisconnectConnection: (id: string) =>
    post<AgentAuthRouterStatus>(`${connection(id)}/disconnect`),
  routerCancelConnectionPairing: (id: string) =>
    post<AgentAuthRouterStatus>(`${connection(id)}/cancel`),
  routerConnectionPairing: (id: string) =>
    fetchJSON<AgentAuthRouterStatus>(`${connection(id)}/pairing`),
  routerRetryConnectionCancellations: (id: string) =>
    post<AgentAuthRouterStatus>(`${connection(id)}/retry-cancellations`),
  routerConnectionOverview: (
    id: string,
    body: { poolId?: string; model?: string; policy?: string } = {},
  ) => post<AgentAuthRouterOverview>(`${connection(id)}/overview`, body),
  routerConnectionRefreshOverview: (
    id: string,
    body: {
      accountId: string;
      poolId?: string;
      model?: string;
    },
  ) =>
    post<AgentAuthRouterOverview>(`${connection(id)}/overview/refresh`, body),
  routerConnectionSavePool: (id: string, body: AgentAuthRouterPoolInput) =>
    post(`${connection(id)}/pools/save`, body),
  routerConnectionRemovePool: (
    id: string,
    body: { id: string; revision: number },
  ) => post(`${connection(id)}/pools/remove`, body),
};
